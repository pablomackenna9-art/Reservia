import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  acceptReservation,
  acceptReservationWithTable,
  addToWaitlist,
  getAveragePurchaseByCustomer,
  getCustomerConsumptionStats,
  getReservationRules,
  getSmartTableCandidates,
  joinTables,
  listCustomers,
  listReservationsDeclinedByCustomer,
  listReservationsForDate,
  listReservationsNeedingAttention,
  listTables,
  listZones,
  updateReservationNotes,
  updateReservationStatus,
  updateReservationTable,
  type CustomerConsumptionStats,
  type ReservationWithDetails,
} from "@reservia/api-client";
import {
  compareTableNames,
  estimateOccupancyAt,
  nearbyTableSchedule,
  reservationsActiveInWindow,
  type Customer,
  type ReservationRules,
  type TableAssignmentSource,
  type TableCandidate,
  type Zone,
} from "@reservia/core";
import { supabase } from "../../lib/supabase";
import { useRestaurant } from "../restaurants/RestaurantProvider";
import { ReservationDetailModal } from "../reservations/ReservationDetailModal";
import { TableDayTimeline } from "../reservations/TableDayTimeline";
import { NotifyCustomerModal } from "../reservations/NotifyCustomerModal";

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString("es-CL", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit" });
}

function formatCLP(amount: number): string {
  return amount.toLocaleString("es-CL", { style: "currency", currency: "CLP", maximumFractionDigits: 0 });
}

/** Sentados de verdad, o una reserva "confirmed"/"arriving" cuyo horario ya cubre este instante -- el staff no siempre alcanza a marcar la llegada al toque. */
function isOccupyingNow(r: ReservationWithDetails, now: Date): boolean {
  if (r.status === "seated") return true;
  if (!["confirmed", "arriving"].includes(r.status)) return false;
  const nowMs = now.getTime();
  return new Date(r.startsAt).getTime() <= nowMs && new Date(r.endsAt).getTime() > nowMs;
}

function dateToISO(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const NEARBY_SCHEDULE_HOURS = 3;

/** Agrupa las mesas recomendadas por ubicación (salón, terraza...), con la que pidió el cliente primero. */
function groupCandidatesByZone(candidates: TableCandidate[], zones: Zone[], preferredZoneId: string | null | undefined) {
  const order = new Map(zones.map((z, i) => [z.id, i]));
  const groups = new Map<string, TableCandidate[]>();
  for (const c of candidates) groups.set(c.zoneId, [...(groups.get(c.zoneId) ?? []), c]);
  return [...groups.entries()]
    .sort(([a], [b]) => (a === preferredZoneId ? -1 : b === preferredZoneId ? 1 : (order.get(a) ?? 99) - (order.get(b) ?? 99)))
    .map(([zoneId, list]) => ({ zoneId, zoneName: zones.find((z) => z.id === zoneId)?.name ?? "Otra ubicación", candidates: list }));
}

interface RequestInsight {
  topCandidate: TableCandidate | null;
  /** Todo lo que devolvió el motor de recomendación, no solo la primera -- para mostrar "las mesas libres para este grupo". */
  candidates: TableCandidate[];
  zoneName: string | null;
  occupiedPct: number;
  freeTables: number;
  totalTables: number;
  /** Quién más tiene mesa a esa misma hora, para revisar antes de aceptar. */
  reservationsAtThatHour: ReservationWithDetails[];
  /** Todas las reservas del día -- para armar el horario de una mesa puntual cuando el staff elige un candidato. */
  dayReservations: ReservationWithDetails[];
}

/** Cuánto se demoró en cargar cada solicitud -- las que caen en la misma fecha comparten el fetch de reservas/mesas de ese día. */
async function buildInsight(
  restaurantId: string,
  reservation: ReservationWithDetails,
  zones: Zone[],
  tablesCountByDate: Map<string, number>,
  reservationsByDate: Map<string, ReservationWithDetails[]>,
): Promise<RequestInsight> {
  const dateISO = dateToISO(new Date(reservation.startsAt));

  const [candidates] = await Promise.all([
    getSmartTableCandidates(supabase, {
      restaurantId,
      partySize: reservation.partySize,
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
      preferredZoneId: reservation.preferredZoneId ?? null,
      zonePreference: "preferred",
    }),
  ]);

  const dayReservations = reservationsByDate.get(dateISO) ?? [];
  const totalTables = tablesCountByDate.get(dateISO) ?? 0;
  const startsAt = new Date(reservation.startsAt);
  const endsAt = new Date(reservation.endsAt);
  const occ = estimateOccupancyAt(totalTables, dayReservations, startsAt, endsAt);
  const reservationsAtThatHour = reservationsActiveInWindow(dayReservations, startsAt, endsAt)
    .filter((r) => r.id !== reservation.id)
    .sort((a, b) => compareTableNames(a.tableName ?? "", b.tableName ?? ""));

  const top = candidates[0] ?? null;
  const zoneName = top ? zones.find((z) => z.id === top.zoneId)?.name ?? null : null;
  const sortedCandidates = [...candidates].sort((a, b) => compareTableNames(a.tableNames[0]!, b.tableNames[0]!));

  return {
    topCandidate: top,
    candidates: sortedCandidates,
    zoneName,
    occupiedPct: occ.pctOccupied,
    freeTables: occ.freeTables,
    totalTables: occ.totalTables,
    reservationsAtThatHour,
    dayReservations,
  };
}

export function NotificacionesPage() {
  const { current } = useRestaurant();
  const restaurantId = current?.restaurant.id;

  const [pendingApproval, setPendingApproval] = useState<ReservationWithDetails[]>([]);
  const [unassignedTable, setUnassignedTable] = useState<ReservationWithDetails[]>([]);
  const [rules, setRules] = useState<ReservationRules | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailReservation, setDetailReservation] = useState<ReservationWithDetails | null>(null);
  const [insights, setInsights] = useState<Map<string, RequestInsight>>(new Map());
  const [customersById, setCustomersById] = useState<Map<string, Customer>>(new Map());
  const [avgPurchase, setAvgPurchase] = useState<Map<string, number>>(new Map());
  const [consumption, setConsumption] = useState<Map<string, CustomerConsumptionStats>>(new Map());
  const [expandedRequestIds, setExpandedRequestIds] = useState<Set<string>>(new Set());
  const [selectedCandidateByRequest, setSelectedCandidateByRequest] = useState<Map<string, TableCandidate>>(new Map());
  const [zones, setZones] = useState<Zone[]>([]);
  const [declined, setDeclined] = useState<ReservationWithDetails[]>([]);
  const [notifyFor, setNotifyFor] = useState<ReservationWithDetails | null>(null);

  function toggleExpanded(id: string) {
    setExpandedRequestIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function reload() {
    if (!restaurantId) return;
    const [{ pendingApproval: p, unassignedTable: u }, rr, zonesList, customers, avg, cons, declinedList] = await Promise.all([
      listReservationsNeedingAttention(supabase, restaurantId),
      getReservationRules(supabase, restaurantId),
      listZones(supabase, restaurantId),
      listCustomers(supabase, restaurantId),
      getAveragePurchaseByCustomer(supabase, restaurantId),
      getCustomerConsumptionStats(supabase, restaurantId),
      listReservationsDeclinedByCustomer(supabase, restaurantId),
    ]);
    setZones(zonesList);
    setDeclined(declinedList);
    setPendingApproval(p);
    setUnassignedTable(u);
    setRules(rr);
    setCustomersById(new Map(customers.map((c) => [c.id, c])));
    setAvgPurchase(avg);
    setConsumption(cons);
    setLoading(false);

    // Solo hace falta recomendación de mesa + capacidad para lo pendiente de
    // aprobar -- lo que ya tiene mesa asignada (unassignedTable es al
    // revés, sin mesa) no la necesita del mismo modo.
    const relevant = p;
    if (relevant.length === 0) {
      setInsights(new Map());
      return;
    }

    const uniqueDates = [...new Set(relevant.map((r) => dateToISO(new Date(r.startsAt))))];
    const [tables, reservationsPerDate] = await Promise.all([
      listTables(supabase, restaurantId),
      Promise.all(uniqueDates.map((d) => listReservationsForDate(supabase, restaurantId, d))),
    ]);
    const tablesCountByDate = new Map(uniqueDates.map((d) => [d, tables.length]));
    const reservationsByDate = new Map(uniqueDates.map((d, i) => [d, reservationsPerDate[i]!]));

    const entries = await Promise.all(
      relevant.map(async (r) => [r.id, await buildInsight(restaurantId, r, zonesList, tablesCountByDate, reservationsByDate)] as const),
    );
    setInsights(new Map(entries));
  }

  useEffect(() => {
    setLoading(true);
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restaurantId]);

  /** Acepta con la mesa que el staff eligió (o la recomendada, si no tocó nada) -- no vuelve a pedirle candidatos al motor, ya los tenemos de buildInsight. */
  async function handleAccept(reservation: ReservationWithDetails) {
    const insight = insights.get(reservation.id);
    const chosen = selectedCandidateByRequest.get(reservation.id) ?? insight?.topCandidate ?? null;
    await acceptReservationWithTable(supabase, reservation, chosen, chosen === insight?.topCandidate);
    await reload();
    // Aceptada: se le ofrece avisar al cliente (WhatsApp con enlace para re-confirmar).
    setNotifyFor(reservation);
  }

  async function handleReject(id: string) {
    if (!confirm("¿Rechazar esta solicitud de reserva?")) return;
    await updateReservationStatus(supabase, id, "cancelled");
    await reload();
  }

  /** No hay mesa para ese horario -- en vez de rechazar sin más, la pasamos a lista de espera con la hora que quería guardada en las notas (waitlist_entries no tiene columna de horario propia). */
  async function handleSendToWaitlist(reservation: ReservationWithDetails) {
    if (!restaurantId) return;
    if (!confirm(`¿Anotar a ${reservation.customerName} en la lista de espera para ${formatWhen(reservation.startsAt)}?`)) return;
    await addToWaitlist(supabase, {
      restaurantId,
      customerId: reservation.customerId,
      partySize: reservation.partySize,
      notes: `Quería venir el ${formatWhen(reservation.startsAt)}`,
      source: "reservation",
    });
    await updateReservationStatus(supabase, reservation.id, "cancelled");
    await reload();
  }

  async function handleChangeStatus(id: string, status: Parameters<typeof updateReservationStatus>[2]) {
    const reservation = [...pendingApproval, ...unassignedTable].find((r) => r.id === id);
    if (status === "confirmed" && reservation?.status === "pending" && rules) {
      await acceptReservation(supabase, reservation, rules.tableAssignmentMode);
    } else {
      await updateReservationStatus(supabase, id, status);
    }
    await reload();
    setDetailReservation(null);
  }

  async function handleAssignTable(id: string, tableId: string, source?: TableAssignmentSource) {
    await updateReservationTable(supabase, id, tableId, source);
    await reload();
    setDetailReservation(null);
  }

  async function handleSaveNotes(id: string, notes: string) {
    await updateReservationNotes(supabase, id, notes);
    await reload();
  }

  if (loading) {
    return <div className="p-6 text-ink-muted text-sm">Cargando…</div>;
  }

  const now = new Date();

  return (
    <div className="p-3 sm:p-6">
      <header className="mb-4">
        <h1 className="font-serif text-4xl font-normal leading-tight">Notificaciones</h1>
        <p className="text-sm text-ink-muted mt-0.5">Lo que necesita tu decisión antes de que llegue el cliente.</p>
      </header>

      <section className="mb-6">
        <h2 className="text-sm font-semibold mb-2.5 flex items-center gap-2">
          Pendientes de aprobación
          {pendingApproval.length > 0 && (
            <span className="rounded-full bg-accent text-accent-ink text-[13px] px-2 py-0.5">{pendingApproval.length}</span>
          )}
        </h2>
        {pendingApproval.length === 0 ? (
          <div className="rounded-2xl bg-surface px-4 py-6 text-center">
            <p className="text-sm text-ink-faint">No hay solicitudes esperando respuesta.</p>
          </div>
        ) : (
          <div className="rounded-2xl bg-surface divide-y divide-line overflow-hidden">
            {pendingApproval.map((r) => {
              const insight = insights.get(r.id);
              const customer = customersById.get(r.customerId);
              const spend = avgPurchase.get(r.customerId) ?? consumption.get(r.customerId)?.totalSpent ?? null;
              const occupancyLevel =
                insight == null ? null : insight.occupiedPct >= 90 ? "occupied" : insight.occupiedPct >= 70 ? "arriving" : "available";
              const occupancyColorClass =
                occupancyLevel === "occupied"
                  ? "text-status-occupied"
                  : occupancyLevel === "arriving"
                    ? "text-status-arriving"
                    : "text-status-available";
              const occupancyVerdict =
                occupancyLevel === "occupied"
                  ? "muy ocupado a esa hora"
                  : occupancyLevel === "arriving"
                    ? "va a estar ajustado"
                    : "hay espacio de sobra";

              return (
                <div key={r.id} className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <button onClick={() => setDetailReservation(r)} className="flex-1 min-w-0 text-left">
                      <p className="text-sm font-medium truncate flex items-center gap-1.5">
                        {r.customerName}
                        {customer && customer.totalVisits >= 5 && (
                          <span className="text-[13px] rounded-full px-1.5 py-0.5 bg-accent/15 text-accent border border-accent/40 shrink-0">
                            Frecuente
                          </span>
                        )}
                        {customer && customer.noShowCount >= 2 && (
                          <span className="text-[13px] rounded-full px-1.5 py-0.5 text-status-occupied border border-status-occupied/40 shrink-0">
                            Riesgo no-show
                          </span>
                        )}
                      </p>
                      <p className="text-[13px] text-ink-faint">
                        {formatWhen(r.startsAt)} · {r.partySize} personas
                        {r.customerPhone ? ` · ${r.customerPhone}` : ""}
                      </p>
                      <p className="text-[13px] text-ink-faint truncate">
                        {r.customerEmail ?? "Sin correo"}
                        {" · "}Ubicación: <span className="text-ink">{zones.find((z) => z.id === r.preferredZoneId)?.name ?? "Me da lo mismo"}</span>
                      </p>
                    </button>
                    <button
                      onClick={() => handleAccept(r)}
                      className="rounded-[10px] bg-accent text-accent-ink px-2.5 py-1.5 text-[13px] font-semibold shrink-0"
                    >
                      Aceptar
                    </button>
                    <button
                      onClick={() => handleSendToWaitlist(r)}
                      className="rounded-lg bg-surface-2 border border-line px-2.5 py-1.5 text-[13px] text-accent hover:border-accent shrink-0"
                    >
                      Lista de espera
                    </button>
                    <button
                      onClick={() => handleReject(r.id)}
                      className="rounded-lg bg-surface-2 border border-line px-2.5 py-1.5 text-[13px] text-status-occupied hover:border-status-occupied shrink-0"
                    >
                      Rechazar
                    </button>
                  </div>

                  <div className="mt-2 pt-2 border-t border-line flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-ink-faint">
                    {insight?.topCandidate ? (
                      <span>
                        🎯 Recomendada: <span className="text-ink">Mesa {insight.topCandidate.tableNames.join("+")}</span>
                        {insight.zoneName ? ` (${insight.zoneName})` : ""}
                        {insight.topCandidate.reasons[0] ? ` — ${insight.topCandidate.reasons[0]}` : ""}
                      </span>
                    ) : (
                      <span>Sin mesa disponible para ese horario todavía</span>
                    )}
                    {insight && insight.totalTables > 0 && (
                      <span className={occupancyColorClass}>
                        {insight.occupiedPct}% ocupado a esa hora ({insight.freeTables} libres) — {occupancyVerdict}
                      </span>
                    )}
                    {spend != null && <span>💰 Gasta ~{formatCLP(spend)} en promedio</span>}
                    {customer?.blacklisted && <span className="text-status-occupied">🚫 Cliente bloqueado</span>}
                  </div>

                  {insight && (insight.reservationsAtThatHour.length > 0 || insight.candidates.length > 0) && (
                    <div className="mt-2 pt-2 border-t border-line">
                      <button
                        onClick={() => toggleExpanded(r.id)}
                        className="text-[13px] text-accent hover:underline"
                      >
                        {expandedRequestIds.has(r.id) ? "▾ Minimizar" : "▸ Ver reservas y mesas de esa hora"}
                      </button>

                      {expandedRequestIds.has(r.id) && (
                        <>
                        <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <p className="text-[13px] uppercase tracking-wide text-ink-faint mb-1">
                              Reservas a esa hora ({insight.reservationsAtThatHour.length})
                            </p>
                            {insight.reservationsAtThatHour.length === 0 ? (
                              <p className="text-[13px] text-ink-faint">Ninguna otra mesa ocupada a esa hora.</p>
                            ) : (
                              <ul className="flex flex-wrap gap-1">
                                {insight.reservationsAtThatHour.map((other) => (
                                  <li
                                    key={other.id}
                                    className="rounded-md bg-ground border border-line px-1.5 py-0.5 text-[13px]"
                                    title={`${other.customerName} · ${other.partySize}p`}
                                  >
                                    {other.tableName ? `Mesa ${other.tableName}` : "Sin mesa"} · {other.customerName}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                          <div>
                            <p className="text-[13px] uppercase tracking-wide text-ink-faint mb-1">
                              Mesas libres para {r.partySize}p ({insight.candidates.length}) — clic para elegir cuál asignar
                            </p>
                            {insight.candidates.length === 0 ? (
                              <p className="text-[13px] text-ink-faint">Ninguna mesa libre para ese grupo a esa hora.</p>
                            ) : (
                              <div className="space-y-2">
                                {groupCandidatesByZone(insight.candidates, zones, r.preferredZoneId).map((group) => (
                                  <div key={group.zoneId}>
                                    <p className="text-[13px] font-semibold text-ink-muted mb-1">
                                      {group.zoneName}
                                      {group.zoneId === r.preferredZoneId && <span className="font-normal text-accent"> · la que pidió el cliente</span>}
                                    </p>
                                    <ul className="flex flex-wrap gap-1">
                                      {group.candidates.map((c) => {
                                        const chosen = selectedCandidateByRequest.get(r.id) ?? insight.topCandidate;
                                        const isChosen = chosen?.tableIds.join("+") === c.tableIds.join("+");
                                        return (
                                          <li key={c.tableIds.join("+")}>
                                            <button
                                              onClick={() => setSelectedCandidateByRequest((prev) => new Map(prev).set(r.id, c))}
                                              title={c.reasons.join(" · ")}
                                              className={`rounded-md border px-1.5 py-0.5 text-[13px] ${
                                                isChosen ? "bg-accent/15 border-accent text-accent" : "bg-ground border-line hover:border-accent"
                                              }`}
                                            >
                                              {c.needsJoin ? "Juntar " : "Mesa "}
                                              {c.tableNames.join("+")} · {c.capacityMax}p
                                              {(c.extraChairs ?? 0) > 0 && ` + ${c.extraChairs} silla${c.extraChairs === 1 ? "" : "s"}`}
                                              {c.isCombination && (c.tableIds.length > 2 ? ` 🔗 unión de ${c.tableIds.length}` : " 🔗 combinada")}
                                            </button>
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>

                        {(() => {
                          const chosen = selectedCandidateByRequest.get(r.id) ?? insight.topCandidate;
                          if (!chosen) return null;
                          const schedule = nearbyTableSchedule(insight.dayReservations, chosen.tableIds, r.startsAt, {
                            excludeId: r.id,
                            windowHours: NEARBY_SCHEDULE_HOURS,
                            now,
                          });
                          const reqStart = new Date(r.startsAt);
                          const reqEnd = new Date(r.endsAt);
                          const tableLabel = `Mesa ${chosen.tableNames.join("+")}`;
                          const overlapping = schedule.filter((s) => new Date(s.startsAt) < reqEnd && new Date(s.endsAt) > reqStart);
                          const before = schedule.filter((s) => new Date(s.endsAt) <= reqStart);
                          const after = schedule.filter((s) => new Date(s.startsAt) >= reqEnd);
                          const nowOccupying = schedule.filter((s) => isOccupyingNow(s, now));
                          return (
                            <div className="mt-3 pt-2 border-t border-line">
                              <p className="text-[13px] uppercase tracking-wide text-ink-faint">
                                Línea de tiempo de {tableLabel} (±{NEARBY_SCHEDULE_HOURS} h de la hora pedida)
                              </p>
                              <TableDayTimeline
                                reservations={schedule.filter((s) => s.id !== r.id)}
                                now={now}
                                window={{
                                  start: new Date(reqStart.getTime() - NEARBY_SCHEDULE_HOURS * 3_600_000),
                                  end: new Date(reqEnd.getTime() + NEARBY_SCHEDULE_HOURS * 3_600_000),
                                }}
                                proposed={{
                                  startsAt: r.startsAt,
                                  endsAt: r.endsAt,
                                  label: `Esta solicitud · ${r.customerName} · ${r.partySize}p`,
                                }}
                                emptyText="Sin otras reservas cerca: mesa libre antes y después"
                              />
                              <ul className="mt-2 space-y-0.5 text-[13px]">
                                {overlapping.length > 0 && (
                                  <li className="text-status-occupied font-medium">
                                    ⚠ Se cruza con {overlapping.map((s) => `${s.customerName} (${formatTime(s.startsAt)})`).join(", ")}: elige otra mesa.
                                  </li>
                                )}
                                {nowOccupying.length > 0 && (
                                  <li className="text-status-occupied">
                                    Ocupada ahora por {nowOccupying.map((s) => `${s.customerName} (desde ${formatTime(s.startsAt)})`).join(", ")}.
                                  </li>
                                )}
                                <li className="text-ink-muted">
                                  Antes:{" "}
                                  {before.length === 0
                                    ? "nada"
                                    : before.map((s) => `${formatTime(s.startsAt)} ${s.customerName} (${s.partySize}p)`).join(" · ")}
                                </li>
                                <li className="text-ink-muted">
                                  Después:{" "}
                                  {after.length === 0
                                    ? "nada"
                                    : after.map((s) => `${formatTime(s.startsAt)} ${s.customerName} (${s.partySize}p)`).join(" · ")}
                                </li>
                              </ul>
                            </div>
                          );
                        })()}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2.5 flex items-center gap-2">
          Sin mesa asignada
          {unassignedTable.length > 0 && (
            <span className="rounded-full bg-status-arriving text-accent-ink text-[13px] px-2 py-0.5">
              {unassignedTable.length}
            </span>
          )}
        </h2>
        {unassignedTable.length === 0 ? (
          <div className="rounded-2xl bg-surface px-4 py-6 text-center">
            <p className="text-sm text-ink-faint">Todas las reservas aceptadas tienen mesa.</p>
          </div>
        ) : (
          <div className="rounded-2xl bg-surface divide-y divide-line overflow-hidden">
            {unassignedTable.map((r) => (
              <button
                key={r.id}
                onClick={() => setDetailReservation(r)}
                className="w-full px-4 py-3 flex items-center gap-3 text-left hover:bg-surface-2"
              >
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{r.customerName}</p>
                  <p className="text-[13px] text-ink-faint">
                    {formatWhen(r.startsAt)} · {r.partySize} personas
                  </p>
                </div>
                <span className="text-[13px] text-accent shrink-0">Asignar mesa →</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {declined.length > 0 && (
        <section className="mt-6">
          <h2 className="text-sm font-semibold mb-2.5 flex items-center gap-2">
            Clientes que avisaron que no vienen
            <span className="rounded-full bg-status-occupied text-white text-[13px] px-2 py-0.5">{declined.length}</span>
          </h2>
          <div className="rounded-2xl bg-surface divide-y divide-line overflow-hidden">
            {declined.map((r) => (
              <div key={r.id} className="px-4 py-3 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{r.customerName}</p>
                  <p className="text-[13px] text-ink-faint">
                    {formatWhen(r.startsAt)} · {r.partySize} personas
                    {r.tableName ? ` · Mesa ${r.tableName} liberada` : ""}
                  </p>
                </div>
                <Link to="/lista-de-espera" className="text-[13px] text-accent shrink-0">
                  Ofrecer a la lista de espera →
                </Link>
              </div>
            ))}
          </div>
        </section>
      )}

      {notifyFor && (
        <NotifyCustomerModal
          reservation={notifyFor}
          zoneName={zones.find((z) => z.id === notifyFor.preferredZoneId)?.name ?? null}
          accepted
          onClose={() => setNotifyFor(null)}
        />
      )}

      {detailReservation && restaurantId && (
        <ReservationDetailModal
          reservation={
            [...pendingApproval, ...unassignedTable].find((r) => r.id === detailReservation.id) ?? detailReservation
          }
          restaurantId={restaurantId}
          zoneName={null}
          reservationsToday={insights.get(detailReservation.id)?.dayReservations}
          onClose={() => setDetailReservation(null)}
          onChangeStatus={handleChangeStatus}
          onAccepted={reload}
          onAssignTable={handleAssignTable}
          onSaveNotes={handleSaveNotes}
        />
      )}
    </div>
  );
}
