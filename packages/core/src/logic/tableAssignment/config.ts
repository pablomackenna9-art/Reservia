/** Centralized so nobody hardcodes a scoring weight inside a component. */
/** Con poca demanda una reserva lleva como máximo esta cantidad de sillas de más: se juntan más mesas, que es más cómodo (6 personas = 3 mesas de 2). */
export const MAX_EXTRA_CHAIRS_PER_RESERVATION = 1;
/** Desde esta demanda (fracción de los asientos ya reservados a esa hora) se ahorran mesas: menos mesas juntas y más sillas extra. */
export const BUSY_DEMAND = 0.5;

/** Sillas extra que se permiten en total para una reserva, según la demanda a esa hora (0 a 1). Con demanda alta, hasta una por mesa. */
export function maxExtraChairsFor(demand: number | undefined): number {
  return (demand ?? 0) >= BUSY_DEMAND ? 99 : MAX_EXTRA_CHAIRS_PER_RESERVATION;
}

export const TABLE_ASSIGNMENT_WEIGHTS = {
  baseScore: 50,
  exactCapacityBonus: 25,
  perUnusedSeatPenalty: 6,
  zonePreferredBonus: 15,
  futureConflictPenalty: 35,
  combinationPenalty: 18,
  /** Cada silla extra molesta más cuando sobran mesas (demanda baja) que cuando hay que ahorrarlas (demanda alta). */
  chairPenaltyCalm: 8,
  chairPenaltyBusy: 2,
  /** Cada mesa que se junta pesa más cuanto más demanda hay. */
  perTableUsedPenaltyBusy: 14,
  singleWithChairPenalty: 30,
  nearBonusMax: 8,
} as const;
