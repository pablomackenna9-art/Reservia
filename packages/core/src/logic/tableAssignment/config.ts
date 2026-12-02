/** Centralized so nobody hardcodes a scoring weight inside a component. */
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
