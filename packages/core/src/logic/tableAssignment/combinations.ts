import type { Table } from "../../types/floorplan";
import { MAX_EXTRA_CHAIRS_PER_RESERVATION } from "./config";
import type { CombinableUnit, NearLink, ScorableTable } from "./types";

/**
 * Pairs of joinable tables in the same zone whose combined capacity could
 * seat the party. Callers must pass tables already filtered to active,
 * unblocked, joinable, and free for the requested window — this only
 * combines candidates, it doesn't check availability itself.
 *
 * v1 supports 2-table combinations only, per the product spec — a real
 * adjacency/geometry model (which tables can physically sit next to which)
 * doesn't exist yet, so "joinable in the same zone" is the whole rule.
 */
export function buildTablePairCombinations(
  joinableTables: Table[],
  partySize: number,
): Omit<ScorableTable, "isCombination">[] {
  const combos: Omit<ScorableTable, "isCombination">[] = [];

  for (let i = 0; i < joinableTables.length; i++) {
    for (let j = i + 1; j < joinableTables.length; j++) {
      const a = joinableTables[i]!;
      const b = joinableTables[j]!;
      if (a.zoneId !== b.zoneId) continue;

      const capacityMax = a.capacityMax + b.capacityMax;
      if (partySize > capacityMax) continue;

      combos.push({
        tableIds: [a.id, b.id],
        tableNames: [a.name, b.name],
        zoneId: a.zoneId,
        capacityMin: a.capacityMin + b.capacityMin,
        capacityMax,
      });
    }
  }

  return combos;
}

export const MAX_UNION_TABLES = 4;

/**
 * Uniones de 3 o 4 mesas (misma zona, todas "unibles") para un grupo grande que ni una mesa sola ni un
 * par pueden recibir -- ej. 9 personas con mesas libres de 2 + 4 + 4. Solo devuelve uniones MÍNIMAS
 * (si se saca la mesa más chica, el grupo ya no cabe), para no ofrecer mesas de sobra. Las más
 * compactas primero: menos mesas y menos asientos sobrantes.
 */
export function buildTableUnionCombinations(
  joinableTables: Table[],
  partySize: number,
  maxTables: number = MAX_UNION_TABLES,
): Omit<ScorableTable, "isCombination">[] {
  const byZone = new Map<string, Table[]>();
  for (const t of joinableTables) byZone.set(t.zoneId, [...(byZone.get(t.zoneId) ?? []), t]);

  const found: (Omit<ScorableTable, "isCombination"> & { excess: number })[] = [];

  for (const [zoneId, zoneTables] of byZone) {
    // Se limita el universo por zona para que la búsqueda siga siendo instantánea.
    const pool = [...zoneTables].sort((a, b) => b.capacityMax - a.capacityMax).slice(0, 14);

    function walk(start: number, chosen: Table[], capacity: number) {
      if (chosen.length >= 3 && capacity >= partySize) {
        const smallest = Math.min(...chosen.map((t) => t.capacityMax));
        if (capacity - smallest < partySize) {
          found.push({
            tableIds: chosen.map((t) => t.id),
            tableNames: chosen.map((t) => t.name),
            zoneId,
            capacityMin: chosen.reduce((s, t) => s + t.capacityMin, 0),
            capacityMax: capacity,
            excess: capacity - partySize,
          });
        }
        return; // agregar más mesas a una unión que ya alcanza no es mínimo
      }
      if (chosen.length >= maxTables) return;
      for (let i = start; i < pool.length; i++) {
        walk(i + 1, [...chosen, pool[i]!], capacity + pool[i]!.capacityMax);
      }
    }
    walk(0, [], 0);
  }

  return found
    .sort((a, b) => a.tableIds.length - b.tableIds.length || a.excess - b.excess)
    .slice(0, 6)
    .map(({ excess: _excess, ...combo }) => combo);
}

export interface ProximityCombo extends Omit<ScorableTable, "isCombination"> {
  unitIds: string[];
  extraChairs: number;
  /** Promedio del espacio entre cada pieza y la más cercana del conjunto. */
  nearGap: number;
}

export const MAX_PROXIMITY_UNITS = 6;

/**
 * Conjuntos de piezas libres (mesas sueltas o conjuntos ya pegados) que QUEDAN CERCA unas de otras en el plano, de
 * la misma zona, que alcanzan para el grupo -- con sillas extra si hace falta y hay. Solo conjuntos MÍNIMOS: si se
 * puede sacar una pieza sin romper la cadena y todavía caben, no se ofrece (no se juntan mesas de más).
 * `extraChairsAvailable` = sillas de repuesto disponibles; se puede agregar como máximo una por mesa.
 * Con `allowChairs` en false solo se arman conjuntos que caben sin sillas extra.
 */
export function buildProximityCombinations(
  units: CombinableUnit[],
  links: NearLink[],
  partySize: number,
  extraChairsAvailable: number,
  allowChairs: boolean,
  maxUnits: number = MAX_PROXIMITY_UNITS,
  maxChairsTotal: number = MAX_EXTRA_CHAIRS_PER_RESERVATION,
): ProximityCombo[] {
  const byId = new Map(units.map((u) => [u.id, u]));
  const gapOf = new Map<string, number>();
  const neighbors = new Map<string, Set<string>>();
  const key2 = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (const l of links) {
    if (!byId.has(l.a) || !byId.has(l.b) || byId.get(l.a)!.zoneId !== byId.get(l.b)!.zoneId) continue;
    gapOf.set(key2(l.a, l.b), l.gap);
    neighbors.set(l.a, (neighbors.get(l.a) ?? new Set()).add(l.b));
    neighbors.set(l.b, (neighbors.get(l.b) ?? new Set()).add(l.a));
  }

  const tablesIn = (set: string[]) => set.reduce((s, id) => s + byId.get(id)!.tableIds.length, 0);
  const capacityOf = (set: string[]) => set.reduce((s, id) => s + byId.get(id)!.capacityMax, 0);
  const reach = (set: string[]) => capacityOf(set) + (allowChairs ? Math.min(extraChairsAvailable, tablesIn(set), maxChairsTotal) : 0);
  const sufficient = (set: string[]) => reach(set) >= partySize;

  const connected = (set: string[]): boolean => {
    if (set.length <= 1) return true;
    const inSet = new Set(set);
    const seen = new Set<string>([set[0]!]);
    const stack = [set[0]!];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const n of neighbors.get(cur) ?? []) {
        if (inSet.has(n) && !seen.has(n)) {
          seen.add(n);
          stack.push(n);
        }
      }
    }
    return seen.size === set.length;
  };
  const minimal = (set: string[]) => set.every((id) => {
    const rest = set.filter((x) => x !== id);
    return !(sufficient(rest) && connected(rest));
  });

  const found: ProximityCombo[] = [];
  const seenSets = new Set<string>();
  let visits = 0;

  for (const start of units) {
    const stack: string[][] = [[start.id]];
    while (stack.length && visits < 30_000) {
      const set = stack.pop()!;
      visits++;
      if (sufficient(set)) {
        if (set.length >= 2 && minimal(set)) {
          const members = set.map((id) => byId.get(id)!);
          const capacityMax = capacityOf(set);
          const gaps = set.map((id) => Math.min(...set.filter((o) => o !== id).map((o) => gapOf.get(key2(id, o)) ?? Infinity)));
          const finite = gaps.filter((g) => Number.isFinite(g));
          found.push({
            unitIds: set,
            tableIds: members.flatMap((m) => m.tableIds),
            tableNames: members.map((m) => m.label),
            zoneId: members[0]!.zoneId,
            capacityMin: members.reduce((s, m) => s + m.capacityMin, 0),
            capacityMax,
            extraChairs: Math.max(0, partySize - capacityMax),
            nearGap: finite.length ? finite.reduce((s, g) => s + g, 0) / finite.length : NEAR_FALLBACK,
          });
        }
        continue; // agregar más piezas a un conjunto que ya alcanza no es mínimo
      }
      if (set.length >= maxUnits) continue;
      const frontier = new Set<string>();
      for (const id of set) for (const n of neighbors.get(id) ?? []) if (!set.includes(n)) frontier.add(n);
      for (const n of frontier) {
        const next = [...set, n].sort();
        const k = next.join("|");
        if (seenSets.has(k)) continue;
        seenSets.add(k);
        stack.push(next);
      }
    }
  }

  // Los mismos conjuntos pueden haberse armado desde distintas piezas de partida: se quedan una sola vez.
  const unique = new Map<string, ProximityCombo>();
  for (const c of found) unique.set([...c.unitIds].sort().join("|"), c);
  return [...unique.values()].sort((a, b) => a.unitIds.length - b.unitIds.length || a.extraChairs - b.extraChairs || a.nearGap - b.nearGap);
}

const NEAR_FALLBACK = 40;
