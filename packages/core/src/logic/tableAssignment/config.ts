/** Centralized so nobody hardcodes a scoring weight inside a component. */
/** Una reserva lleva como máximo esta cantidad de sillas de más: más allá se juntan más mesas (6 personas = 3 mesas de 2, no 2 mesas con 2 sillas). */
export const MAX_EXTRA_CHAIRS_PER_RESERVATION = 1;

export const TABLE_ASSIGNMENT_WEIGHTS = {
  baseScore: 50,
  exactCapacityBonus: 25,
  perUnusedSeatPenalty: 6,
  zonePreferredBonus: 15,
  futureConflictPenalty: 35,
  combinationPenalty: 18,
  perExtraChairPenalty: 4,
  singleWithChairPenalty: 30,
  nearBonusMax: 8,
} as const;
