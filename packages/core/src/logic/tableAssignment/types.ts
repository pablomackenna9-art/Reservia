export type ZonePreferenceMode = "preferred" | "required";

export interface ReservationForScoring {
  partySize: number;
  startsAt: string;
  endsAt: string;
  preferredZoneId?: string | null;
  zonePreference?: ZonePreferenceMode;
  /** Qué tan lleno está el local a esa hora: asientos ya reservados / asientos totales (0 a 1). Con mucha demanda se ahorran mesas. */
  demand?: number;
}

/** A slim view of another same-day reservation, used only for look-ahead scoring. */
export interface DayReservationForLookahead {
  tableId: string | null;
  partySize: number;
  startsAt: string;
}

export interface ScorableTable {
  tableIds: string[];
  tableNames: string[];
  zoneId: string;
  capacityMin: number;
  capacityMax: number;
  isCombination: boolean;
  /** Id del conjunto de mesas pegadas en el plano (ya forman UNA mesa): no se penaliza como una combinación. */
  groupId?: string | null;
  /** Sillas que hay que agregar para que quepan todos (la mesa no alcanza sola). */
  extraChairs?: number;
  /** Mesas sueltas que habría que juntar (cerca en el plano) para esta reserva; false = ya son una mesa. */
  needsJoin?: boolean;
  /** Qué tan cerca quedan las mesas a juntar (promedio del espacio entre ellas, en unidades del plano). */
  nearGap?: number;
}

/** Mesas pegadas en el plano que funcionan como una sola mesa del tamaño total (ej. 7-A + 7-B = mesa 7 de 8). */
export interface PreJoinedGroup {
  id: string;
  tableIds: string[];
  label: string;
  zoneId: string;
  capacityMin: number;
  capacityMax: number;
  /** Sillas de más que se le pueden agregar a este conjunto (por si llegan más personas que asientos). */
  maxExtraChairs?: number;
}

/** Una mesa suelta, o un conjunto ya pegado, libre a esa hora: una pieza que se puede juntar con otras cercanas. */
export interface CombinableUnit {
  id: string;
  tableIds: string[];
  label: string;
  zoneId: string;
  capacityMin: number;
  capacityMax: number;
}

/** Dos piezas (por su id) que quedan cerca en el plano; `gap` = espacio entre ellas. */
export interface NearLink {
  a: string;
  b: string;
  gap: number;
}

export interface TableCandidate extends ScorableTable {
  score: number;
  reasons: string[];
}
