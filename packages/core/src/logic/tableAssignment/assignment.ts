import type { Table } from "../../types/floorplan";
import { buildProximityCombinations, buildTablePairCombinations, buildTableUnionCombinations } from "./combinations";
import { maxExtraChairsFor } from "./config";
import { scoreTableForReservation } from "./scoring";
import type { CombinableUnit, DayReservationForLookahead, NearLink, PreJoinedGroup, ReservationForScoring, TableCandidate } from "./types";

const MAX_CANDIDATES = 8;

export interface BuildTableCandidatesInput {
  reservation: ReservationForScoring;
  /** Active, unblocked, capacity-fits, and free-for-the-window single tables (e.g. from list_available_tables). */
  availableSingleTables: Table[];
  /** Active, unblocked, joinable tables free for the window, regardless of individual capacity — used to build 2-table combos. Pass [] to skip combos. */
  availableJoinableTables: Table[];
  /** Other reservations the same day (excluding the one being scored), for look-ahead scoring. */
  laterReservations: DayReservationForLookahead[];
  /**
   * Mesas pegadas en el plano que están libres a esa hora: cada conjunto cuenta como UNA mesa del tamaño total
   * (sus mesas NO deben venir además en las listas de arriba).
   */
  availableGroups?: PreJoinedGroup[];
  /**
   * Para recomendar JUNTAR mesas según el plano: todas las piezas libres a esa hora (mesas sueltas o conjuntos ya
   * pegados, de cualquier tamaño) y cuáles quedan cerca unas de otras. Si vienen, reemplazan a las combinaciones
   * "cualquier par de la misma zona".
   */
  combinableUnits?: CombinableUnit[];
  nearLinks?: NearLink[];
  /** Sillas de repuesto que quedan libres a esa hora (se pueden agregar a las mesas si no alcanzan). */
  extraChairsAvailable?: number;
}

/**
 * The engine's single entry point: turns "what's physically available" into
 * a ranked, explained shortlist. Pure and synchronous on purpose — all I/O
 * (fetching tables, checking availability, loading the day's reservations)
 * happens in the caller (packages/api-client), so this stays trivially
 * testable and reusable from anywhere (web today, a future mobile app).
 */
export function buildTableCandidates(input: BuildTableCandidatesInput): TableCandidate[] {
  const { reservation, availableSingleTables, availableJoinableTables, laterReservations, availableGroups = [], combinableUnits, nearLinks = [], extraChairsAvailable = 0 } = input;
  const chairCap = maxExtraChairsFor(reservation.demand);
  const zoneRequired = reservation.zonePreference === "required" && reservation.preferredZoneId;

  const candidates: TableCandidate[] = [];

  for (const table of availableSingleTables) {
    if (!table.active || table.blocked) continue;
    if (zoneRequired && table.zoneId !== reservation.preferredZoneId) continue;
    const base = {
      tableIds: [table.id],
      tableNames: [table.name],
      zoneId: table.zoneId,
      capacityMin: table.capacityMin,
      capacityMax: table.capacityMax,
      isCombination: false as const,
    };
    const { score, reasons } = scoreTableForReservation(base, reservation, laterReservations);
    candidates.push({ ...base, score, reasons });
  }

  for (const group of availableGroups) {
    if (zoneRequired && group.zoneId !== reservation.preferredZoneId) continue;
    const maxExtra = Math.min(group.maxExtraChairs ?? 0, extraChairsAvailable, chairCap);
    if (reservation.partySize > group.capacityMax + maxExtra || reservation.partySize < group.capacityMin) continue;
    const base = {
      tableIds: group.tableIds,
      tableNames: [group.label],
      zoneId: group.zoneId,
      capacityMin: group.capacityMin,
      capacityMax: group.capacityMax,
      isCombination: true as const,
      groupId: group.id,
      extraChairs: Math.max(0, reservation.partySize - group.capacityMax),
    };
    const { score, reasons } = scoreTableForReservation(base, reservation, laterReservations);
    candidates.push({ ...base, score, reasons });
  }

  // Juntar mesas que quedan cerca en el plano (sin sillas de más primero; con sillas si no hay otra forma).
  if (combinableUnits) {
    const units = combinableUnits.filter((u) => !zoneRequired || u.zoneId === reservation.preferredZoneId);
    const push = (combo: ReturnType<typeof buildProximityCombinations>[number]) => {
      const base = {
        tableIds: combo.tableIds,
        tableNames: combo.tableNames,
        zoneId: combo.zoneId,
        capacityMin: combo.capacityMin,
        capacityMax: combo.capacityMax,
        isCombination: true as const,
        extraChairs: combo.extraChairs,
        needsJoin: combo.unitIds.length > 1,
        nearGap: combo.nearGap,
      };
      const { score, reasons } = scoreTableForReservation(base, reservation, laterReservations);
      candidates.push({ ...base, score, reasons });
    };
    for (const combo of buildProximityCombinations(units, nearLinks, reservation.partySize, 0, false)) push(combo);
    if (extraChairsAvailable > 0) {
      const seen = new Set(candidates.map((c) => [...c.tableIds].sort().join("|")));
      for (const combo of buildProximityCombinations(units, nearLinks, reservation.partySize, extraChairsAvailable, true, undefined, chairCap)) {
        if (!seen.has([...combo.tableIds].sort().join("|"))) push(combo);
      }
    }
    // Una mesa sola con una silla extra: solo si no hay otra forma de sentarlos.
    if (candidates.length === 0 && extraChairsAvailable > 0) {
      for (const u of units) {
        const extra = reservation.partySize - u.capacityMax;
        if (extra < 1 || extra > Math.min(extraChairsAvailable, u.tableIds.length, chairCap)) continue;
        const base = {
          tableIds: u.tableIds,
          tableNames: [u.label],
          zoneId: u.zoneId,
          capacityMin: u.capacityMin,
          capacityMax: u.capacityMax,
          isCombination: false as const,
          extraChairs: extra,
        };
        const { score, reasons } = scoreTableForReservation(base, reservation, laterReservations);
        candidates.push({ ...base, score, reasons });
      }
    }
    return candidates.sort((a, b) => b.score - a.score).slice(0, MAX_CANDIDATES);
  }

  const eligibleJoinableTables = availableJoinableTables.filter((t) => t.active && !t.blocked && t.joinable);
  for (const combo of buildTablePairCombinations(eligibleJoinableTables, reservation.partySize)) {
    if (zoneRequired && combo.zoneId !== reservation.preferredZoneId) continue;
    const base = { ...combo, isCombination: true as const };
    const { score, reasons } = scoreTableForReservation(base, reservation, laterReservations);
    candidates.push({ ...base, score, reasons });
  }

  // Ni una mesa ni un par alcanzan: se ofrece UNIR 3 o 4 mesas libres (ej. 2 + 4 + 4 para 9 personas).
  if (candidates.length === 0) {
    for (const combo of buildTableUnionCombinations(eligibleJoinableTables, reservation.partySize)) {
      if (zoneRequired && combo.zoneId !== reservation.preferredZoneId) continue;
      const base = { ...combo, isCombination: true as const };
      const { score, reasons } = scoreTableForReservation(base, reservation, laterReservations);
      candidates.push({ ...base, score, reasons });
    }
  }

  return candidates.sort((a, b) => b.score - a.score).slice(0, MAX_CANDIDATES);
}
