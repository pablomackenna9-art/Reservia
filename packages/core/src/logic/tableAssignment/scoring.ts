import { NEAR_TABLE_GAP } from "../tableGroups";
import { BUSY_DEMAND, TABLE_ASSIGNMENT_WEIGHTS } from "./config";
import type { DayReservationForLookahead, ReservationForScoring, ScorableTable } from "./types";

/**
 * Is there a LATER reservation today, needing more seats than this one, that
 * only a table shaped like this candidate could serve? If so, seating today's
 * smaller party here now would strand that bigger party tonight — the "don't
 * burn the 6-top on a 4-top when a 4-top is free" rule from the spec.
 */
function hasFutureConflict(
  candidate: ScorableTable,
  reservation: ReservationForScoring,
  laterReservations: DayReservationForLookahead[],
): boolean {
  const startsAt = new Date(reservation.startsAt).getTime();
  return laterReservations.some((later) => {
    if (later.tableId && candidate.tableIds.includes(later.tableId)) return false;
    if (new Date(later.startsAt).getTime() <= startsAt) return false;
    if (later.partySize <= reservation.partySize) return false;
    return later.partySize >= candidate.capacityMin && later.partySize <= candidate.capacityMax;
  });
}

export function scoreTableForReservation(
  candidate: ScorableTable,
  reservation: ReservationForScoring,
  laterReservations: DayReservationForLookahead[],
): { score: number; reasons: string[] } {
  const w = TABLE_ASSIGNMENT_WEIGHTS;
  let score = w.baseScore;
  const reasons: string[] = [];

  const extraChairs = candidate.extraChairs ?? 0;
  const unusedSeats = candidate.capacityMax + extraChairs - reservation.partySize;
  if (extraChairs > 0) {
    const demand = Math.max(0, Math.min(1, reservation.demand ?? 0));
    score -= extraChairs * (w.chairPenaltyCalm + (w.chairPenaltyBusy - w.chairPenaltyCalm) * demand);
    reasons.push(extraChairs === 1 ? "Lleva 1 silla extra" : `Lleva ${extraChairs} sillas extra`);
  }
  if (unusedSeats === 0) {
    score += w.exactCapacityBonus;
    reasons.push("Capacidad exacta");
  } else {
    score -= unusedSeats * w.perUnusedSeatPenalty;
    if (unusedSeats <= 2) reasons.push("Buen aprovechamiento de capacidad");
  }

  if (reservation.preferredZoneId && candidate.zoneId === reservation.preferredZoneId) {
    score += w.zonePreferredBonus;
    reasons.push("Zona solicitada");
  }

  if (hasFutureConflict(candidate, reservation, laterReservations)) {
    score -= w.futureConflictPenalty;
    reasons.push("Podría hacer falta para una reserva más grande esta noche");
  } else {
    reasons.push("Sin conflicto con reservas posteriores");
  }

  if (candidate.groupId) {
    reasons.push("Mesa armada con mesas pegadas");
  } else if (candidate.isCombination) {
    score -= w.combinationPenalty;
    if (candidate.needsJoin) {
      const demand = Math.max(0, Math.min(1, reservation.demand ?? 0));
      score -= candidate.tableIds.length * w.perTableUsedPenaltyBusy * demand;
      if (demand >= BUSY_DEMAND) reasons.push(`Hay mucha demanda: junta ${candidate.tableIds.length === 1 ? "1 mesa" : `${candidate.tableIds.length} mesas`} y ahorra el resto`);
    }
    if (candidate.needsJoin && candidate.nearGap != null) {
      const close = Math.max(0, 1 - candidate.nearGap / NEAR_TABLE_GAP);
      score += close * w.nearBonusMax;
      reasons.push(candidate.nearGap <= 8 ? "Ya quedan pegadas en el plano" : "Quedan cerca en el plano: se juntan");
    } else {
      reasons.push("Combinación de mesas");
    }
  } else if (extraChairs > 0) {
    score -= w.singleWithChairPenalty;
    reasons.push("Una sola mesa, con silla extra");
  } else {
    reasons.push("Una sola mesa");
  }

  return { score: Math.max(0, Math.min(100, Math.round(score))), reasons };
}
