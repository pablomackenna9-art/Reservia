import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildTableCandidates,
  buildTableGroups,
  groupAcceptsParty,
  maxExtraChairsFor,
  NEAR_TABLE_GAP,
  tableGap,
  type CombinableUnit,
  type DayReservationForLookahead,
  type NearLink,
  type PreJoinedGroup,
  type Reservation,
  type ReservationStatus,
  type Table,
  type TableAssignmentMode,
  type TableAssignmentSource,
  type TableCandidate,
  type ZonePreferenceMode,
} from "@reservia/core";
import { mapCustomer } from "./customers";
import { mapTable } from "./tables";
import { listZones } from "./zones";
import { joinTables } from "./tableGroups";
import { ensureOpenCheck, listConsumptionItems } from "./consumption";

export interface ReservationWithDetails extends Reservation {
  customerName: string;
  customerPhone: string | null;
  customerEmail: string | null;
  tableName: string | null;
}

function mapReservationWithDetails(row: Record<string, unknown>): ReservationWithDetails {
  const customer = mapCustomer(row.customers as Record<string, unknown>);
  const table = row.tables as { name: string } | null;
  return {
    ...mapReservation(row),
    customerName: [customer.firstName, customer.lastName].filter(Boolean).join(" "),
    customerPhone: customer.phone,
    customerEmail: customer.email,
    tableName: table?.name ?? null,
  };
}

export async function listReservationsForDate(
  supabase: SupabaseClient,
  restaurantId: string,
  date: string, // "YYYY-MM-DD", interpreted as the caller's local day
): Promise<ReservationWithDetails[]> {
  return listReservationsInRange(supabase, restaurantId, date, date);
}

export async function listReservationsInRange(
  supabase: SupabaseClient,
  restaurantId: string,
  startDate: string, // "YYYY-MM-DD", inclusive, caller's local day
  endDate: string, // "YYYY-MM-DD", inclusive, caller's local day
): Promise<ReservationWithDetails[]> {
  // Converted through Date so "local day" means the same thing here as it
  // does when a reservation is created — both go through `new Date(naive
  // string)`, which the JS engine parses in the browser's local timezone.
  // Sending "date + T00:00:00" straight to Postgres would instead be read
  // as a UTC boundary, silently hiding same-day reservations whenever the
  // browser isn't in UTC. (Real restaurant-timezone awareness — using
  // restaurants.timezone instead of the browser's — is still a gap here.)
  const startOfRange = new Date(`${startDate}T00:00:00`).toISOString();
  const endOfRange = new Date(`${endDate}T23:59:59.999`).toISOString();

  const { data, error } = await supabase
    .from("reservations")
    .select("*, customers(*), tables!reservations_table_id_fkey(name), reservation_tables(table_id, tables(name))")
    .eq("restaurant_id", restaurantId)
    .gte("starts_at", startOfRange)
    .lte("starts_at", endOfRange)
    .order("starts_at", { ascending: true });

  if (error) throw error;
  return (data ?? []).map(mapReservationWithDetails);
}

/**
 * Reservations the owner still needs to act on: pending public-portal
 * requests awaiting a yes/no, and already-accepted reservations that don't
 * have a table yet. Powers the notifications bell — restaurant-wide, not
 * scoped to "today", since a request can be for next week.
 */
export async function listReservationsNeedingAttention(
  supabase: SupabaseClient,
  restaurantId: string,
): Promise<{ pendingApproval: ReservationWithDetails[]; unassignedTable: ReservationWithDetails[] }> {
  const { data, error } = await supabase
    .from("reservations")
    .select("*, customers(*), tables!reservations_table_id_fkey(name), reservation_tables(table_id, tables(name))")
    .eq("restaurant_id", restaurantId)
    .in("status", ["pending", "confirmed", "arriving"])
    .order("starts_at", { ascending: true });

  if (error) throw error;
  const mapped = (data ?? []).map(mapReservationWithDetails);

  return {
    pendingApproval: mapped.filter((r) => r.status === "pending"),
    unassignedTable: mapped.filter((r) => r.status !== "pending" && r.tableId === null),
  };
}

export async function listAvailableTables(
  supabase: SupabaseClient,
  params: { restaurantId: string; partySize: number; startsAt: string; endsAt: string; zoneId?: string },
): Promise<Table[]> {
  const { data, error } = await supabase.rpc("list_available_tables", {
    p_restaurant_id: params.restaurantId,
    p_party_size: params.partySize,
    p_starts_at: params.startsAt,
    p_ends_at: params.endsAt,
    p_zone_id: params.zoneId ?? null,
  });

  if (error) throw error;
  return (data ?? []).map(mapTable);
}

export async function createReservation(
  supabase: SupabaseClient,
  input: {
    restaurantId: string;
    customerId: string;
    tableId: string | null;
    startsAt: string;
    endsAt: string;
    partySize: number;
    notes?: string;
    createdBy: string;
    status?: ReservationStatus;
    source?: Reservation["source"];
    tableAssignmentSource?: TableAssignmentSource;
  },
): Promise<Reservation> {
  const { data, error } = await supabase
    .from("reservations")
    .insert({
      restaurant_id: input.restaurantId,
      customer_id: input.customerId,
      table_id: input.tableId,
      starts_at: input.startsAt,
      ends_at: input.endsAt,
      party_size: input.partySize,
      status: input.status ?? "confirmed",
      source: input.source ?? "admin",
      notes: input.notes ?? null,
      created_by: input.createdBy,
      table_assignment_source: input.tableId ? (input.tableAssignmentSource ?? "manual") : null,
    })
    .select("*")
    .single();

  if (error) throw error;
  return mapReservation(data);
}

/**
 * Assigns a table via the `assign_reservation_table` RPC instead of a plain
 * update — it re-checks availability and takes a per-table advisory lock
 * server-side, so two hosts assigning the same table at the same instant
 * can't both "win". Same signature as before; every existing caller gets
 * the race protection for free.
 */
export async function updateReservationTable(
  supabase: SupabaseClient,
  reservationId: string,
  tableId: string,
  source: TableAssignmentSource = "manual",
): Promise<void> {
  const { error } = await supabase.rpc("assign_reservation_table", {
    p_reservation_id: reservationId,
    p_table_id: tableId,
    p_source: source,
  });
  if (error) throw error;
}

/**
 * Asigna a la reserva lo que eligió el staff o el motor: una mesa, o una UNIÓN de varias. Con varias,
 * la reserva recibe un número de unión (1, 2, 3... del día) y todas las mesas quedan ocupadas.
 * Devuelve ese número (null si fue una sola mesa).
 */
export async function assignCandidateToReservation(
  supabase: SupabaseClient,
  reservationId: string,
  candidate: Pick<TableCandidate, "tableIds"> & { extraChairs?: number },
  source: TableAssignmentSource,
): Promise<number | null> {
  await updateReservationTable(supabase, reservationId, candidate.tableIds[0]!, source);
  const { data, error } = await supabase.rpc("assign_reservation_tables", {
    p_reservation: reservationId,
    p_table_ids: candidate.tableIds,
  });
  if (error) throw error;
  // Sillas de más que lleva esta reserva (la migración 0040 puede no estar aplicada todavía: no frena la asignación).
  if (candidate.extraChairs !== undefined) {
    const { error: chairError } = await supabase.from("reservations").update({ extra_chairs: candidate.extraChairs }).eq("id", reservationId);
    if (chairError && !/extra_chairs/i.test(chairError.message ?? "")) throw chairError;
  }
  return (data as number | null) ?? null;
}

/** Sillas de repuesto que tiene el restaurante (sin la migración 0040 se asumen 4). */
export const DEFAULT_SPARE_CHAIRS = 4;

export async function getSpareChairs(supabase: SupabaseClient, restaurantId: string): Promise<number> {
  const { data, error } = await supabase.from("restaurants").select("spare_chairs").eq("id", restaurantId).maybeSingle();
  if (error || !data) return DEFAULT_SPARE_CHAIRS;
  const n = (data as { spare_chairs?: number | null }).spare_chairs;
  return typeof n === "number" ? n : DEFAULT_SPARE_CHAIRS;
}

export async function setSpareChairs(supabase: SupabaseClient, restaurantId: string, count: number): Promise<void> {
  const { error } = await supabase
    .from("restaurants")
    .update({ spare_chairs: Math.max(0, Math.min(50, Math.round(count))) })
    .eq("id", restaurantId);
  if (error) throw error;
}

/** Sillas de repuesto que ya llevan otras reservas que se cruzan con esa hora. */
async function chairsInUse(
  supabase: SupabaseClient,
  restaurantId: string,
  startsAt: string,
  endsAt: string,
  excludeReservationId?: string,
): Promise<number> {
  const { data, error } = await supabase
    .from("reservations")
    .select("id, extra_chairs")
    .eq("restaurant_id", restaurantId)
    .lt("starts_at", endsAt)
    .gt("ends_at", startsAt)
    .not("status", "in", "(cancelled,no_show,completed)");
  if (error) return 0; // sin la columna (migración 0040) no hay nada que descontar
  return (data ?? []).filter((r) => r.id !== excludeReservationId).reduce((sum, r) => sum + ((r.extra_chairs as number | null) ?? 0), 0);
}

export async function checkTableAvailability(
  supabase: SupabaseClient,
  tableId: string,
  startsAt: string,
  endsAt: string,
  excludeReservationId?: string,
): Promise<boolean> {
  const { data, error } = await supabase.rpc("check_table_availability", {
    p_table_id: tableId,
    p_starts_at: startsAt,
    p_ends_at: endsAt,
    p_exclude_reservation_id: excludeReservationId ?? null,
  });
  if (error) throw error;
  return Boolean(data);
}

/**
 * The Smart Table Engine's entry point for the UI: fetches everything the
 * pure `buildTableCandidates` needs (available single tables via the
 * existing `list_available_tables` RPC, joinable tables checked
 * individually for the same window, and the day's other reservations for
 * look-ahead scoring) and hands back a ranked, explained shortlist.
 */
export async function getSmartTableCandidates(
  supabase: SupabaseClient,
  params: {
    restaurantId: string;
    partySize: number;
    startsAt: string;
    endsAt: string;
    preferredZoneId?: string | null;
    zonePreference?: ZonePreferenceMode;
    excludeReservationId?: string;
  },
): Promise<TableCandidate[]> {
  const dayStart = new Date(params.startsAt);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(params.startsAt);
  dayEnd.setHours(23, 59, 59, 999);

  const [availableSingleTablesRaw, allTables, zones, dayReservations, spareChairs, chairsTaken] = await Promise.all([
    listAvailableTables(supabase, {
      restaurantId: params.restaurantId,
      partySize: params.partySize,
      startsAt: params.startsAt,
      endsAt: params.endsAt,
    }),
    listTablesForAssignment(supabase, params.restaurantId),
    listZones(supabase, params.restaurantId),
    supabase
      .from("reservations")
      .select("id, table_id, party_size, starts_at, ends_at, status")
      .eq("restaurant_id", params.restaurantId)
      .gte("starts_at", dayStart.toISOString())
      .lte("starts_at", dayEnd.toISOString())
      .not("status", "in", "(cancelled,no_show)")
      .then(({ data, error }) => {
        if (error) throw error;
        return data ?? [];
      }),
    getSpareChairs(supabase, params.restaurantId),
    chairsInUse(supabase, params.restaurantId, params.startsAt, params.endsAt, params.excludeReservationId),
  ]);
  const extraChairsAvailable = Math.max(0, spareChairs - chairsTaken);

  // Demanda a esa hora: asientos ya reservados que se cruzan con la reserva / asientos totales del local.
  const startMs = new Date(params.startsAt).getTime();
  const endMs = new Date(params.endsAt).getTime();
  const bookedSeats = dayReservations
    .filter((r) => r.id !== params.excludeReservationId && new Date(r.starts_at as string).getTime() < endMs && new Date((r.ends_at as string) ?? r.starts_at).getTime() > startMs)
    .reduce((sum, r) => sum + (r.party_size as number), 0);
  // Quienes esperan en la lista de espera (hoy) también piden mesa: cuentan como demanda.
  const waitingSeats = await waitlistSeatsForDay(supabase, params.restaurantId, startMs);
  const totalSeats = allTables.filter((t) => t.active && !t.blocked).reduce((sum, t) => sum + t.capacityMax, 0);
  const demand = totalSeats > 0 ? Math.min(1, (bookedSeats + waitingSeats) / totalSeats) : 0;

  // Mesas pegadas en el plano = UNA mesa del tamaño total: sus mesas sueltas no se ofrecen por separado.
  const { groups } = buildTableGroups(allTables, zones);
  const joined = groups.filter((g) => g.members.length >= 2);
  const joinedIds = new Set(joined.flatMap((g) => g.members.map((m) => m.id)));
  const availableSingleTables = availableSingleTablesRaw.filter((t) => !joinedIds.has(t.id));

  const zoneRequired = Boolean(params.preferredZoneId && params.zonePreference === "required");
  const inScope = (zoneId: string) => !zoneRequired || zoneId === params.preferredZoneId;

  // Qué mesas sueltas y qué conjuntos están libres a esa hora (de cualquier tamaño): son las piezas que se pueden juntar.
  const knownFree = new Set(availableSingleTablesRaw.map((t) => t.id));
  const needCheck = allTables.filter((t) => t.active && !t.blocked && inScope(t.zoneId) && (joinedIds.has(t.id) || !knownFree.has(t.id)));
  const checked = await Promise.all(
    needCheck.map((t) => checkTableAvailability(supabase, t.id, params.startsAt, params.endsAt, params.excludeReservationId)),
  );
  const freeIds = new Set([...knownFree, ...needCheck.filter((_, i) => checked[i]).map((t) => t.id)]);

  const unitSingles = allTables.filter((t) => t.active && !t.blocked && inScope(t.zoneId) && !joinedIds.has(t.id) && freeIds.has(t.id));
  const freeGroups = joined.filter((g) => inScope(g.zoneId) && g.members.every((m) => m.active && !m.blocked && freeIds.has(m.id)));

  const combinableUnits: CombinableUnit[] = [
    ...unitSingles.map((t) => ({ id: t.id, tableIds: [t.id], label: t.name, zoneId: t.zoneId, capacityMin: t.capacityMin, capacityMax: t.capacityMax })),
    ...freeGroups.map((g) => ({
      id: g.id,
      tableIds: g.members.map((m) => m.id),
      label: g.label,
      zoneId: g.zoneId,
      capacityMin: Math.max(1, Math.min(...g.members.map((m) => m.capacityMin))),
      capacityMax: g.capacity,
    })),
  ];

  // Qué piezas quedan cerca unas de otras en el plano.
  const zoneById = new Map(zones.map((z) => [z.id, z]));
  const membersOf = new Map<string, Table[]>([
    ...unitSingles.map((t) => [t.id, [t]] as [string, Table[]]),
    ...freeGroups.map((g) => [g.id, g.members] as [string, Table[]]),
  ]);
  const nearLinks: NearLink[] = [];
  for (let i = 0; i < combinableUnits.length; i++) {
    for (let j = i + 1; j < combinableUnits.length; j++) {
      const a = combinableUnits[i]!;
      const b = combinableUnits[j]!;
      const zone = zoneById.get(a.zoneId);
      if (!zone || a.zoneId !== b.zoneId) continue;
      let gap = Infinity;
      for (const ta of membersOf.get(a.id)!) for (const tb of membersOf.get(b.id)!) gap = Math.min(gap, tableGap(ta, tb, zone));
      if (gap <= NEAR_TABLE_GAP) nearLinks.push({ a: a.id, b: b.id, gap });
    }
  }

  const availableGroups: PreJoinedGroup[] = freeGroups
    .filter((g) => groupAcceptsParty(g, params.partySize, Math.min(extraChairsAvailable, g.members.length, maxExtraChairsFor(demand))))
    .map((g) => ({
      id: g.id,
      tableIds: g.members.map((m) => m.id),
      label: g.label,
      zoneId: g.zoneId,
      capacityMin: Math.max(1, Math.min(...g.members.map((m) => m.capacityMin))),
      capacityMax: g.capacity,
      maxExtraChairs: g.members.length,
    }));
  const availableJoinableTables: Table[] = [];

  const laterReservations: DayReservationForLookahead[] = dayReservations
    .filter((r) => r.id !== params.excludeReservationId)
    .map((r) => ({
      tableId: r.table_id as string | null,
      partySize: r.party_size as number,
      startsAt: r.starts_at as string,
    }));

  return buildTableCandidates({
    reservation: {
      partySize: params.partySize,
      startsAt: params.startsAt,
      endsAt: params.endsAt,
      preferredZoneId: params.preferredZoneId ?? null,
      zonePreference: params.zonePreference,
      demand,
    },
    availableSingleTables,
    availableJoinableTables,
    laterReservations,
    availableGroups,
    combinableUnits,
    nearLinks,
    extraChairsAvailable,
  });
}

/**
 * Personas esperando en la lista de espera. Esperan una mesa AHORA, así que solo pesan para una reserva que
 * empieza dentro de las próximas 2 horas (no para la de las 9 de la noche si es mediodía).
 */
async function waitlistSeatsForDay(supabase: SupabaseClient, restaurantId: string, startMs: number): Promise<number> {
  const soon = startMs - Date.now() <= 2 * 3_600_000 && startMs >= Date.now() - 3_600_000;
  if (!soon) return 0;
  const { data, error } = await supabase
    .from("waitlist_entries")
    .select("party_size")
    .eq("restaurant_id", restaurantId)
    .in("status", ["waiting", "notified"]);
  if (error) return 0;
  return (data ?? []).reduce((sum, r) => sum + ((r.party_size as number) ?? 0), 0);
}

async function listTablesForAssignment(supabase: SupabaseClient, restaurantId: string): Promise<Table[]> {
  const { data, error } = await supabase.from("tables").select("*").eq("restaurant_id", restaurantId).eq("active", true);
  if (error) throw error;
  return (data ?? []).map(mapTable);
}

export async function updateReservationNotes(
  supabase: SupabaseClient,
  id: string,
  internalNotes: string,
): Promise<void> {
  const { error } = await supabase.from("reservations").update({ internal_notes: internalNotes }).eq("id", id);
  if (error) throw error;
}

export async function updateReservationStatus(
  supabase: SupabaseClient,
  id: string,
  status: ReservationStatus,
  totalAmount?: number,
): Promise<void> {
  const patch: Record<string, unknown> = { status };
  if (totalAmount !== undefined) patch.total_amount = totalAmount;
  const { error } = await supabase.from("reservations").update(patch).eq("id", id);
  if (error) throw error;
}

export interface ConsumptionItemInput {
  name: string;
  quantity: number;
  unitPrice: number;
}

/**
 * Cierra una reserva con lo que realmente consumió esa mesa. `items` es la
 * lista final completa -- si ya había una cuenta abierta (el staff fue
 * cargando consumo mientras la mesa estaba sentada, ver `./consumption`),
 * reemplaza sus ítems por esta lista en vez de sumarse a ellos, porque el
 * modal que llama a esto ya viene precargado con lo que había más lo que se
 * haya editado. Reutiliza esa misma cuenta -- misma infraestructura que
 * MockPOS -- para que el consumo total y los productos favoritos del
 * cliente sigan creciendo con cada visita real. `total_amount` en la
 * reserva queda igual a la suma, así "promedio de compra" (que lee de ahí)
 * nunca se desincroniza de "consumo total" (que lee de los ítems).
 */
export async function completeReservationWithConsumption(
  supabase: SupabaseClient,
  reservation: Pick<ReservationWithDetails, "id" | "restaurantId" | "customerId" | "tableId" | "partySize" | "startsAt">,
  items: ConsumptionItemInput[],
): Promise<void> {
  const check = await ensureOpenCheck(supabase, reservation);

  let total: number;
  if (items.length === 0) {
    // Sin ítems nuevos se cierra con lo que ya tenía la cuenta (cargado a mano o llegado desde el POS) -- nunca se descarta.
    const existing = await listConsumptionItems(supabase, check.id);
    total = existing.length > 0 ? existing.reduce((sum, item) => sum + item.total, 0) : check.total;
  } else {
    const { error: deleteError } = await supabase.from("pos_check_items").delete().eq("check_id", check.id);
    if (deleteError) throw deleteError;

    const { error: itemsError } = await supabase.from("pos_check_items").insert(
      items.map((item) => ({
        restaurant_id: reservation.restaurantId,
        check_id: check.id,
        name: item.name,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        total: item.quantity * item.unitPrice,
      })),
    );
    if (itemsError) throw itemsError;

    total = items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
  }

  const now = new Date().toISOString();
  const { error: checkError } = await supabase
    .from("pos_checks")
    .update({ subtotal: total, total, paid_amount: total, status: "closed", closed_at: now })
    .eq("id", check.id);
  if (checkError) throw checkError;

  const { data: checkRow, error: visitLookupError } = await supabase
    .from("pos_checks")
    .select("visit_id")
    .eq("id", check.id)
    .single();
  if (visitLookupError) throw visitLookupError;
  const { error: visitError } = await supabase
    .from("visits")
    .update({ status: "closed", ended_at: now })
    .eq("id", checkRow.visit_id);
  if (visitError) throw visitError;

  await updateReservationStatus(supabase, reservation.id, "completed", total);
}

/**
 * Acepta una solicitud dejándola ya con la mesa que el staff vio y eligió (o la recomendada), en vez de
 * aceptar a ciegas y asignar después. Si el candidato es una combinación, une las mesas.
 */
export async function acceptReservationWithTable(
  supabase: SupabaseClient,
  reservation: Pick<ReservationWithDetails, "id" | "restaurantId">,
  chosen: TableCandidate | null,
  wasRecommended: boolean,
): Promise<void> {
  await updateReservationStatus(supabase, reservation.id, "confirmed");
  if (!chosen) return;
  await assignCandidateToReservation(supabase, reservation.id, chosen, wasRecommended ? "suggested" : "manual");
}

/**
 * Mesas que funcionan como UNA con la dada (pegadas a ella en el plano), con la dada primero.
 * Si no está pegada a nada devuelve solo [tableId].
 */
export async function tableGroupIds(supabase: SupabaseClient, restaurantId: string, tableId: string): Promise<string[]> {
  const [tables, zones] = await Promise.all([listTablesForAssignment(supabase, restaurantId), listZones(supabase, restaurantId)]);
  const group = buildTableGroups(tables, zones).byTable.get(tableId);
  if (!group || group.members.length < 2) return [tableId];
  return [tableId, ...group.members.map((m) => m.id).filter((id) => id !== tableId)];
}

/** Asigna la reserva a una mesa; si esa mesa está pegada a otras en el plano, se usa el conjunto completo (una sola mesa grande). */
export async function assignReservationToTableOrGroup(
  supabase: SupabaseClient,
  restaurantId: string,
  reservationId: string,
  tableId: string,
  source: TableAssignmentSource = "manual",
): Promise<void> {
  const ids = await tableGroupIds(supabase, restaurantId, tableId);
  if (ids.length > 1) await assignCandidateToReservation(supabase, reservationId, { tableIds: ids }, source);
  else await updateReservationTable(supabase, reservationId, tableId, source);
}

/** Libera una mesa de una reserva con mesas unidas (llegaron menos personas): la reserva sigue con las demás. */
export async function releaseTableFromReservation(
  supabase: SupabaseClient,
  reservation: Pick<Reservation, "id" | "tableId" | "extraTableIds">,
  tableId: string,
): Promise<void> {
  const all = [reservation.tableId, ...(reservation.extraTableIds ?? [])].filter((id): id is string => Boolean(id));
  const remaining = all.filter((id) => id !== tableId);
  if (remaining.length === 0 || remaining.length === all.length) return;
  await assignCandidateToReservation(supabase, reservation.id, { tableIds: remaining }, "manual");
}

/**
 * Confirms a pending reservation and, when the restaurant's mode is
 * 'automatic', immediately assigns it the Smart Table Engine's top pick
 * (joining a second table too, if the recommendation was a combination) —
 * so an owner running in automatic mode never sees "sin mesa asignada" for
 * something the engine could already solve. In 'manual'/'suggest' mode this
 * is just a plain confirm; the host still picks the table by hand.
 */
export async function acceptReservation(
  supabase: SupabaseClient,
  reservation: Pick<ReservationWithDetails, "id" | "restaurantId" | "partySize" | "startsAt" | "endsAt" | "tableId">,
  tableAssignmentMode: TableAssignmentMode,
): Promise<void> {
  await updateReservationStatus(supabase, reservation.id, "confirmed");
  if (tableAssignmentMode !== "automatic" || reservation.tableId) return;

  const [candidate] = await getSmartTableCandidates(supabase, {
    restaurantId: reservation.restaurantId,
    partySize: reservation.partySize,
    startsAt: reservation.startsAt,
    endsAt: reservation.endsAt,
  });
  if (!candidate) return;

  await assignCandidateToReservation(supabase, reservation.id, candidate, "automatic");
}

export function mapReservation(row: Record<string, unknown>): Reservation {
  const extra = (row.reservation_tables as { table_id: string; tables: { name: string } | null }[] | undefined) ?? [];
  return {
    id: row.id as string,
    restaurantId: row.restaurant_id as string,
    customerId: row.customer_id as string,
    tableId: (row.table_id as string) ?? null,
    startsAt: row.starts_at as string,
    endsAt: row.ends_at as string,
    partySize: row.party_size as number,
    status: row.status as Reservation["status"],
    source: row.source as Reservation["source"],
    notes: (row.notes as string) ?? null,
    internalNotes: (row.internal_notes as string) ?? null,
    totalAmount: row.total_amount != null ? Number(row.total_amount) : null,
    createdAt: row.created_at as string,
    suggestedTableId: (row.suggested_table_id as string) ?? null,
    tableAssignmentSource: (row.table_assignment_source as TableAssignmentSource) ?? null,
    feedbackRating: (row.feedback_rating as number) ?? null,
    feedbackComment: (row.feedback_comment as string) ?? null,
    preferredZoneId: (row.preferred_zone_id as string) ?? null,
    confirmationToken: (row.confirmation_token as string) ?? null,
    customerResponse: (row.customer_response as "confirmed" | "declined") ?? null,
    customerRespondedAt: (row.customer_responded_at as string) ?? null,
    extraTableIds: extra.map((e) => e.table_id),
    extraTableNames: extra.map((e) => e.tables?.name ?? "?"),
    unionNumber: (row.union_number as number) ?? null,
    seatedAt: (row.seated_at as string) ?? null,
    extraChairs: (row.extra_chairs as number) ?? 0,
  };
}

/** Reservas que el cliente canceló él mismo desde su enlace ("no podré ir") y que todavía no han pasado -- el equipo puede ofrecer esa mesa a otra persona. */
export async function listReservationsDeclinedByCustomer(supabase: SupabaseClient, restaurantId: string): Promise<ReservationWithDetails[]> {
  const { data, error } = await supabase
    .from("reservations")
    .select("*, customers(*), tables!reservations_table_id_fkey(name), reservation_tables(table_id, tables(name))")
    .eq("restaurant_id", restaurantId)
    .eq("customer_response", "declined")
    .gte("ends_at", new Date().toISOString())
    .order("customer_responded_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  return (data ?? []).map(mapReservationWithDetails);
}

/** Reservas completadas recientes sin feedback cargado todavía -- para que el staff sepa a quién preguntarle. */
export async function listReservationsMissingFeedback(
  supabase: SupabaseClient,
  restaurantId: string,
  sinceDays = 14,
): Promise<ReservationWithDetails[]> {
  const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
  const { data, error } = await supabase
    .from("reservations")
    .select("*, customers(*), tables!reservations_table_id_fkey(name), reservation_tables(table_id, tables(name))")
    .eq("restaurant_id", restaurantId)
    .eq("status", "completed")
    .is("feedback_rating", null)
    .gte("ends_at", since)
    .order("ends_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  return (data ?? []).map(mapReservationWithDetails);
}

export async function submitReservationFeedback(
  supabase: SupabaseClient,
  reservationId: string,
  rating: number,
  comment?: string | null,
): Promise<void> {
  const { error } = await supabase
    .from("reservations")
    .update({ feedback_rating: rating, feedback_comment: comment?.trim() || null })
    .eq("id", reservationId);
  if (error) throw error;
}
