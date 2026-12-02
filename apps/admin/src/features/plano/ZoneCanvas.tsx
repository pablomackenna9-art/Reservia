import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { Stage, Layer, Rect, Text, Group, Line, Circle } from "react-konva";
import Konva from "konva";
import type { KonvaEventObject } from "konva/lib/Node";
import { buildTableGroups, isModuleDetached, snapToNeighbor, type Table, type TableLiveStatusValue, type Zone, type ZoneDecor } from "@reservia/core";
import { useContainerSize } from "../../hooks/useContainerSize";
import { dotGridTile, konvaLook, tableVisualState, type KonvaLook, type VisualState } from "../../lib/stateStyle";
import { themeColor, themeMix, useTheme } from "../../lib/theme";
import { coveredSides } from "./chairs";
import { DecorShape } from "./DecorShape";
import { ClusterChairs, ClusterLabel, HomeSlot, TableToken, type TableHighlightState, type TableInfoLine, type TablePalette } from "./TableToken";

const MIN_SCALE = 0.3;
const MAX_SCALE = 4;
const FLOOR_MARGIN = 0.94; // leaves breathing room around the floor at fit-to-screen
const ZONE_GAP = 40;
const COMMON_HEIGHT = 700; // every zone is rescaled to this height so they tile in one row cleanly

interface ZoneLayout {
  zone: Zone;
  offsetX: number;
  scale: number;
}

/** Lo mínimo para sentarla -- viaja entero en el dataTransfer del drag, así el drop no necesita ir a buscar nada más. */
export interface WaitlistDragPayload {
  waitlistEntryId: string;
  customerId: string;
  partySize: number;
  customerName: string;
}

export const WAITLIST_DRAG_MIME = "application/x-reservia-waitlist-entry";

interface ZoneCanvasProps {
  /** One zone (a single tab) or several (the unified "Todo" floor) — same component either way. */
  zones: Zone[];
  tables: Table[];
  /** Si se entrega, la mesa elegida muestra una bolita para girarla libremente; avisa el giro final (0 a 359°). */
  onRotateTable?: (tableId: string, rotation: number) => void;
  selectedTableId: string | null;
  onSelectTable: (id: string | null) => void;
  onMoveTable?: (tableId: string, positionX: number, positionY: number, joinedTo?: string | null) => void;
  getTableStatus?: (tableId: string) => TableLiveStatusValue;
  /** Smart Table Engine floor-plan picker only — leave undefined for the normal plano. */
  getHighlightState?: (tableId: string) => TableHighlightState | undefined;
  /** Alguien sentado ahí y otra reserva por llegar pronto -- ver findTurnoverConflict. */
  getTurnoverWarning?: (tableId: string) => boolean;
  /** Arrastrar una fila de la lista de espera hasta acá -- undefined en el picker del Smart Table Engine. */
  onDropWaitlistEntry?: (payload: WaitlistDragPayload, tableId: string) => void;
  /** Zona elegida en las pestañas -- las mesas de las demás zonas se atenúan (no se ocultan). null/undefined = todas por igual. */
  activeZoneId?: string | null;
  /** Línea viva bajo cada mesa (tiempo sentados, hora de la reserva, "libre"). */
  getTableInfo?: (tableId: string) => TableInfoLine | undefined;
  /** En "Editar plano" con todas las zonas a la vista: arrastrar el nombre de una zona para cambiarla de lugar. */
  onReorderZones?: (orderedIds: string[]) => void;
  /** Zona cuyo contorno se está editando (arrastrar puntos, agregar y quitar) y el aviso de cada cambio. */
  shapeEditZoneId?: string | null;
  onZoneShapeChange?: (zoneId: string, shape: [number, number][] | null) => void;
  /** Avisos de clientes sin atender en cada mesa (se marcan con un número en la esquina). */
  getTableRequestCount?: (tableId: string) => number;
  /** Personas sentadas ahora en cada mesa: se dibujan sobre las sillas. */
  getTableGuests?: (tableId: string) => number;
  /** Decoración del plano (plantas, columnas, barra...): dibujo bajo las mesas. */
  decor?: ZoneDecor[];
  /** En "Editar plano" los objetos se pueden seleccionar y arrastrar. */
  decorEditable?: boolean;
  selectedDecorId?: string | null;
  onSelectDecor?: (id: string | null) => void;
  onMoveDecor?: (id: string, positionX: number, positionY: number) => void;
}

export function ZoneCanvas({
  zones,
  tables: tablesProp,
  onRotateTable,
  selectedTableId,
  onSelectTable,
  onMoveTable,
  getTableStatus,
  getHighlightState,
  getTurnoverWarning,
  onDropWaitlistEntry,
  activeZoneId,
  getTableInfo,
  getTableGuests,
  getTableRequestCount,
  onReorderZones,
  shapeEditZoneId = null,
  onZoneShapeChange,
  decor,
  decorEditable = false,
  selectedDecorId = null,
  onSelectDecor,
  onMoveDecor,
}: ZoneCanvasProps) {
  const theme = useTheme();
  // Mientras se gira una mesa con la bolita, se ve girar al tiro; el giro se guarda al soltar.
  const [rotDraft, setRotDraft] = useState<{ tableId: string; rotation: number } | null>(null);
  const tables = useMemo(() => (rotDraft ? tablesProp.map((t) => (t.id === rotDraft.tableId ? { ...t, rotation: rotDraft.rotation } : t)) : tablesProp), [tablesProp, rotDraft]);
  const [dragActive, setDragActive] = useState(false);
  // Selección de varias mesas (Ctrl + clic): se mueven todas juntas al arrastrar una.
  const [multi, setMulti] = useState<string[]>([]);
  const groupDrag = useRef<{ leaderId: string; start: Map<string, { x: number; y: number }> } | null>(null);
  const [fontsReady, setFontsReady] = useState(false);
  // Ampliado = se puede arrastrar el plano con un dedo; al encuadre completo el dedo scrollea la página.
  const [zoomed, setZoomed] = useState(false);
  const fitScaleRef = useRef(1);
  const pinch = useRef<{ dist: number; center: { x: number; y: number } | null }>({ dist: 0, center: null });

  // La selección de varias se suelta si se elige otra mesa desde fuera (panel) o se toca el fondo.
  useEffect(() => {
    if (multi.length > 0 && (!selectedTableId || !multi.includes(selectedTableId))) setMulti([]);
  }, [selectedTableId, multi]);
  useEffect(() => {
    if (multi.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMulti([]);
        onSelectTable(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [multi.length, onSelectTable]);

  function handleSelect(tableId: string, additive: boolean) {
    if (!additive) {
      setMulti([]);
      onSelectTable(tableId);
      return;
    }
    const base = multi.length > 0 ? multi : selectedTableId ? [selectedTableId] : [];
    const next = base.includes(tableId) ? base.filter((id) => id !== tableId) : [...base, tableId];
    setMulti(next.length >= 2 ? next : []);
    onSelectTable(next.includes(tableId) ? tableId : (next[next.length - 1] ?? null));
  }

  function startGroupDrag(table: Table, zone: Zone) {
    if (multi.length < 2 || !multi.includes(table.id)) {
      groupDrag.current = null;
      return;
    }
    const stage = getStage();
    const start = new Map<string, { x: number; y: number }>();
    for (const id of multi) {
      const t = tables.find((x) => x.id === id);
      const z = t ? zones.find((zz) => zz.id === t.zoneId) : undefined;
      if (t && z) start.set(id, { x: (t.positionX / 100) * z.width, y: (t.positionY / 100) * z.height });
    }
    groupDrag.current = { leaderId: table.id, start };
    void stage;
    void zone;
  }

  function moveGroupDrag(table: Table, x: number, y: number) {
    const g = groupDrag.current;
    const stage = getStage();
    const lead = g?.start.get(table.id);
    if (!g || !stage || !lead) return;
    const dx = x - lead.x;
    const dy = y - lead.y;
    for (const [id, p] of g.start) {
      if (id === table.id) continue;
      stage.findOne(`.tbl-${id}`)?.position({ x: p.x + dx, y: p.y + dy });
    }
    safeBatchDraw(stage);
  }

  /** Suelta el arrastre en grupo: cada mesa queda a la misma distancia de las demás, y se guarda. Devuelve true si era un arrastre en grupo. */
  function endGroupDrag(table: Table, x: number, y: number): boolean {
    const g = groupDrag.current;
    groupDrag.current = null;
    const lead = g?.start.get(table.id);
    if (!g || !lead || !onMoveTable) return false;
    const dx = x - lead.x;
    const dy = y - lead.y;
    for (const [id, p] of g.start) {
      const t = tables.find((tt) => tt.id === id);
      const z = t ? zones.find((zz) => zz.id === t.zoneId) : undefined;
      if (!t || !z) continue;
      onMoveTable(id, clamp(((p.x + dx) / z.width) * 100, 2, 98), clamp(((p.y + dy) / z.height) * 100, 2, 98));
    }
    return true;
  }

  // Konva dibuja con la fuente que haya en ese instante: si Instrument Serif
  // todavía no cargó, los nombres de mesa salen en la de respaldo y nunca se
  // repintan. Esperamos a las fuentes y forzamos un redibujo.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      document.fonts.load('22px "Instrument Serif"'),
      document.fonts.load('600 13px "Instrument Sans"'),
    ])
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) setFontsReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Colores y patrones del tema ACTUAL -- se recalculan solo al cambiar de tema (no por mesa ni por render).
  const looks = useMemo(() => {
    const map = new Map<VisualState, KonvaLook>();
    for (const state of ["free", "reserved", "arriving", "occupied", "paying", "blocked"] as const) {
      map.set(state, konvaLook(state));
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);
  const palette = useMemo<TablePalette>(
    () => ({
      ink: themeColor("ink"),
      ink2: themeColor("ink2"),
      acc: themeColor("acc"),
      occ: themeColor("s-occ"),
      free: themeColor("s-free"),
      arr: themeColor("s-arr"),
      onS: themeColor("on-s"),
      seat: themeColor("sf3"),
      seatLine: themeColor("ink3", 0.75),
      leaf: themeMix("s-free", 72, "bg"),
      leafDark: themeMix("s-free", 46, "bg"),
      pot: themeMix("acc", 58, "bg"),
      wood: themeMix("acc", 38, "sf3"),
      stone: themeColor("sf2"),
      ground: themeColor("bg"),
      shadow: theme === "oscuro" ? "rgba(0, 0, 0, 0.7)" : "rgba(40, 28, 12, 0.35)",
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [theme],
  );
  const dotTile = useMemo(() => dotGridTile(), [theme]); // eslint-disable-line react-hooks/exhaustive-deps
  const zoneStroke = themeColor("ink3", 0.7);
  const labelBg = themeColor("sf2");
  const { ref: containerRef, width, height } = useContainerSize<HTMLDivElement>();
  const stageRef = useRef<Konva.Stage | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (el) el.style.touchAction = zoomed ? "none" : "pan-y";
  }, [zoomed, containerRef]);

  // Each zone keeps its own aspect ratio but is rescaled to a shared height,
  // then laid out left to right — this is what makes "Todo" read as one
  // floor instead of a grid of unrelated boxes.
  const layout = useMemo<ZoneLayout[]>(() => {
    let cursor = 0;
    return zones.map((zone) => {
      const scale = COMMON_HEIGHT / zone.height;
      const entry = { zone, offsetX: cursor, scale };
      cursor += zone.width * scale + ZONE_GAP;
      return entry;
    });
  }, [zones]);

  const floorWidth = layout.length
    ? layout[layout.length - 1]!.offsetX + layout[layout.length - 1]!.zone.width * layout[layout.length - 1]!.scale
    : 0;
  const floorHeight = COMMON_HEIGHT;

  // Mesas pegadas a un sofá/banqueta: ese lado no lleva sillas (se sientan en el sofá).
  const coveredByTable = useMemo(() => {
    const map = new Map<string, Set<number>>();
    const sofasByZone = new Map<string, ZoneDecor[]>();
    for (const d of decor ?? []) if (d.kind === "sofa") sofasByZone.set(d.zoneId, [...(sofasByZone.get(d.zoneId) ?? []), d]);
    if (sofasByZone.size === 0) return map;
    for (const table of tables) {
      const zone = zones.find((z) => z.id === table.zoneId);
      const sofas = sofasByZone.get(table.zoneId);
      if (zone && sofas) map.set(table.id, coveredSides(table, zone, sofas));
    }
    return map;
  }, [tables, zones, decor]);

  // Una mesa con gente sentada se puede mover, pero no se pega a otra (ni otra a ella).
  function isBusy(tableId: string): boolean {
    const status = getTableStatus?.(tableId);
    return status === "occupied" || status === "paying";
  }

  // Contorno que se está arrastrando (se ve al tiro; se guarda al soltar).
  const [shapeDraft, setShapeDraft] = useState<{ zoneId: string; points: [number, number][] } | null>(null);
  const shapeOf = (zone: Zone): [number, number][] | null =>
    shapeDraft && shapeDraft.zoneId === zone.id ? shapeDraft.points : zone.shape && zone.shape.length >= 3 ? zone.shape : null;

  function commitShape(zone: Zone, points: [number, number][]) {
    setShapeDraft(null);
    onZoneShapeChange?.(zone.id, points);
  }

  // Mesas que se ven como una: un módulo pegado a otra mesa pasa a ser parte de ella (número y asientos del conjunto).
  const { groups, byTable: groupByTable } = useMemo(() => buildTableGroups(tables, zones), [tables, zones]);

  // Conjuntos que no forman una hilera recta: cada mesa conserva sus sillas pero no en los lados que se tocan.
  const joinedByTable = useMemo(() => {
    const map = new Map<string, Set<number>>();
    for (const group of groups) {
      if (group.members.length < 2 || group.merged) continue;
      const zone = zones.find((z) => z.id === group.zoneId);
      if (!zone) continue;
      for (const table of group.members) map.set(table.id, coveredSides(table, zone, group.members.filter((o) => o.id !== table.id)));
    }
    return map;
  }, [groups, zones]);

  // Lados de una mesa unida pegados a un sofá.
  const coveredByGroup = useMemo(() => {
    const map = new Map<string, Set<number>>();
    for (const group of groups) {
      if (!group.merged) continue;
      const zone = zones.find((z) => z.id === group.zoneId);
      const sofas = (decor ?? []).filter((d) => d.kind === "sofa" && d.zoneId === group.zoneId);
      if (!zone || sofas.length === 0) continue;
      const g = group.merged;
      map.set(
        group.id,
        coveredSides(
          { positionX: (g.x / zone.width) * 100, positionY: (g.y / zone.height) * 100, width: g.width, height: g.height, rotation: g.rotation },
          zone,
          sofas,
        ),
      );
    }
    return map;
  }, [groups, zones, decor]);

  const tablesByZone = useMemo(() => {
    const map = new Map<string, Table[]>();
    for (const table of tables) map.set(table.zoneId, [...(map.get(table.zoneId) ?? []), table]);
    return map;
  }, [tables]);

  // En desarrollo (StrictMode) react-konva recrea el Stage y la ref puede quedar apuntando al viejo ya destruido:
  // siempre buscamos el Stage vivo que está dentro de ESTE contenedor.
  function getStage(): Konva.Stage | null {
    const container = containerRef.current;
    const live = container ? Konva.stages.find((st) => container.contains(st.container())) : undefined;
    return live ?? stageRef.current;
  }

  // Konva's own drawing can fail transiently on a canvas that's mid-resize
  // (a browser-level "drawImage on a 0x0 canvas" error, not an app bug) —
  // never let that crash the whole page, just skip that redraw.
  function safeBatchDraw(stage: Konva.Stage) {
    try {
      stage.batchDraw();
    } catch (err) {
      console.warn("Konva batchDraw skipped:", err);
    }
  }

  // Con una zona elegida, el encuadre se ajusta a ESA zona (las demás quedan
  // atenuadas, fuera de vista pero a un gesto de distancia); sin zona, a todo el piso.
  const focus = useMemo(() => {
    const target = activeZoneId ? layout.find((l) => l.zone.id === activeZoneId) : undefined;
    if (!target) return { x: 0, y: 0, w: floorWidth, h: floorHeight };
    return { x: target.offsetX, y: 0, w: target.zone.width * target.scale, h: COMMON_HEIGHT };
  }, [activeZoneId, layout, floorWidth, floorHeight]);

  const fitToScreen = () => {
    const stage = getStage();
    if (!stage || width <= 0 || height <= 0 || focus.w <= 0 || focus.h <= 0) return;
    const scale = Math.min(width / focus.w, height / focus.h) * FLOOR_MARGIN;
    fitScaleRef.current = scale;
    stage.scale({ x: scale, y: scale });
    stage.position({
      x: (width - focus.w * scale) / 2 - focus.x * scale,
      y: (height - focus.h * scale) / 2 - focus.y * scale,
    });
    setZoomed(false);
    safeBatchDraw(stage);
  };

  // Re-fit whenever the panel is resized or the framing changes.
  useEffect(() => {
    fitToScreen();
    // El segundo pase cubre el Stage que react-konva recrea en desarrollo (StrictMode) justo después de este efecto.
    const frame = requestAnimationFrame(fitToScreen);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [width, height, focus.x, focus.y, focus.w, focus.h]);

  function syncZoomed(stage: Konva.Stage) {
    setZoomed(stage.scaleX() > fitScaleRef.current * 1.05);
  }

  // Pellizco con dos dedos (zoom + desplazamiento), patrón de la doc de Konva.
  function handleTouchMove(e: KonvaEventObject<TouchEvent>) {
    const stage = getStage();
    const [t1, t2] = [e.evt.touches[0], e.evt.touches[1]];
    if (!stage || !t1 || !t2) return;
    e.evt.preventDefault();
    if (stage.isDragging()) stage.stopDrag();

    const rect = stage.container().getBoundingClientRect();
    const p1 = { x: t1.clientX - rect.left, y: t1.clientY - rect.top };
    const p2 = { x: t2.clientX - rect.left, y: t2.clientY - rect.top };
    const center = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
    const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y);

    if (!pinch.current.center || !pinch.current.dist) {
      pinch.current = { dist, center };
      return;
    }
    const oldScale = stage.scaleX();
    const newScale = clamp(oldScale * (dist / pinch.current.dist), MIN_SCALE, MAX_SCALE);
    const pointTo = { x: (center.x - stage.x()) / oldScale, y: (center.y - stage.y()) / oldScale };
    stage.scale({ x: newScale, y: newScale });
    stage.position({
      x: center.x - pointTo.x * newScale + (center.x - pinch.current.center.x),
      y: center.y - pointTo.y * newScale + (center.y - pinch.current.center.y),
    });
    pinch.current = { dist, center };
    syncZoomed(stage);
    safeBatchDraw(stage);
  }

  function handleTouchEnd() {
    pinch.current = { dist: 0, center: null };
  }

  function handleWheel(e: KonvaEventObject<WheelEvent>) {
    e.evt.preventDefault();
    const stage = getStage();
    if (!stage) return;

    const pointer = stage.getPointerPosition();
    if (!pointer) return;

    const oldScale = stage.scaleX();
    const direction = e.evt.deltaY > 0 ? -1 : 1;
    const newScale = clamp(oldScale * (1 + direction * 0.08), MIN_SCALE, MAX_SCALE);

    const pointerFloorPos = {
      x: (pointer.x - stage.x()) / oldScale,
      y: (pointer.y - stage.y()) / oldScale,
    };

    stage.scale({ x: newScale, y: newScale });
    stage.position({
      x: pointer.x - pointerFloorPos.x * newScale,
      y: pointer.y - pointerFloorPos.y * newScale,
    });
    syncZoomed(stage);
    safeBatchDraw(stage);
  }

  function zoomBy(factor: number) {
    const stage = getStage();
    if (!stage || width <= 0 || height <= 0) return;
    const oldScale = stage.scaleX();
    const newScale = clamp(oldScale * factor, MIN_SCALE, MAX_SCALE);
    const center = { x: width / 2, y: height / 2 };
    const centerFloorPos = { x: (center.x - stage.x()) / oldScale, y: (center.y - stage.y()) / oldScale };

    stage.scale({ x: newScale, y: newScale });
    stage.position({
      x: center.x - centerFloorPos.x * newScale,
      y: center.y - centerFloorPos.y * newScale,
    });
    syncZoomed(stage);
    safeBatchDraw(stage);
  }

  function toggleFullscreen() {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else {
      el.requestFullscreen();
    }
  }

  /**
   * A qué mesa corresponde el punto donde soltaron -- invierte el pan/zoom
   * del stage y el offset/escala de la zona (el mismo `layout` que ya
   * posiciona cada `TableToken`) para volver a coordenadas de mesa sin
   * tocar nada de Konva. Bounding box simple, sin considerar rotación --
   * alcanza para un drop, no hace falta precisión de píxel.
   */
  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    if (!onDropWaitlistEntry) return;
    const stage = getStage();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!stage || !rect) return;

    const raw = e.dataTransfer.getData(WAITLIST_DRAG_MIME);
    if (!raw) return;
    let payload: WaitlistDragPayload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }

    const stageX = (e.clientX - rect.left - stage.x()) / stage.scaleX();
    const stageY = (e.clientY - rect.top - stage.y()) / stage.scaleY();

    for (const { zone, offsetX, scale } of layout) {
      const zoneWidthScaled = zone.width * scale;
      const zoneHeightScaled = zone.height * scale;
      if (stageX < offsetX || stageX > offsetX + zoneWidthScaled || stageY < 0 || stageY > zoneHeightScaled) continue;

      const zoneLocalX = (stageX - offsetX) / scale;
      const zoneLocalY = stageY / scale;
      for (const table of tablesByZone.get(zone.id) ?? []) {
        const cx = (table.positionX / 100) * zone.width;
        const cy = (table.positionY / 100) * zone.height;
        const withinX = zoneLocalX >= cx - table.width / 2 && zoneLocalX <= cx + table.width / 2;
        const withinY = zoneLocalY >= cy - table.height / 2 && zoneLocalY <= cy + table.height / 2;
        if (!withinX || !withinY) continue;

        const status = getTableStatus?.(table.id) ?? "available";
        if (status !== "available") {
          alert(`Mesa ${table.name} no está disponible ahora mismo.`);
          return;
        }
        // Una mesa pegada a otras cuenta como UNA del tamaño total.
        const seats = groupByTable.get(table.id)?.capacity ?? table.capacityMax;
        if (payload.partySize > seats) {
          alert(`Mesa ${groupByTable.get(table.id)?.label ?? table.name} es para máximo ${seats} personas.`);
          return;
        }
        onDropWaitlistEntry(payload, table.id);
        return;
      }
    }
  }

  return (
    <div
      ref={containerRef}
      className="relative w-full h-full"
      onDragOver={
        onDropWaitlistEntry
          ? (e) => {
              e.preventDefault();
              if (!dragActive) setDragActive(true);
            }
          : undefined
      }
      onDragLeave={
        onDropWaitlistEntry
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false);
            }
          : undefined
      }
      onDrop={
        onDropWaitlistEntry
          ? (e) => {
              setDragActive(false);
              handleDrop(e);
            }
          : undefined
      }
    >
      {multi.length >= 2 && (
        <div className="absolute left-1/2 -translate-x-1/2 top-2 z-10 flex items-center gap-2 rounded-full bg-surface-2 border border-line px-3 py-1.5 text-[13px] shadow-sm">
          <span className="font-semibold">{multi.length} mesas seleccionadas</span>
          <span className="text-ink-muted hidden sm:inline">· arrastra una y se mueven todas</span>
          <button
            type="button"
            onClick={() => {
              setMulti([]);
              onSelectTable(null);
            }}
            className="ml-1 rounded-full px-2 h-6 text-ink-muted hover:text-ink hover:bg-surface-3"
          >
            Soltar
          </button>
        </div>
      )}
      {width > 0 && height > 0 && (
      <Stage
        ref={stageRef}
        width={width}
        height={height}
        onWheel={handleWheel}
        draggable={zoomed}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onClick={(e) => {
          if (e.target === e.target.getStage()) {
            onSelectTable(null);
            onSelectDecor?.(null);
          }
        }}
      >
        <Layer listening={false}>
          {layout.map(({ zone, offsetX, scale }) => (
            <Group key={zone.id} x={offsetX} scaleX={scale} scaleY={scale}>
              {shapeOf(zone) ? (
                <Line
                  points={shapeOf(zone)!.flatMap(([px, py]) => [px * zone.width, py * zone.height])}
                  closed
                  lineJoin="round"
                  fillPatternImage={dotTile as unknown as HTMLImageElement}
                  fillPatternRepeat="repeat"
                  stroke={zoneStroke}
                  strokeWidth={1.5 / scale}
                  dash={[8 / scale, 6 / scale]}
                  opacity={activeZoneId && activeZoneId !== zone.id ? 0.5 : 1}
                />
              ) : (
                <Rect
                  x={0}
                  y={0}
                  width={zone.width}
                  height={zone.height}
                  cornerRadius={16}
                  fillPatternImage={dotTile as unknown as HTMLImageElement}
                  fillPatternRepeat="repeat"
                  stroke={zoneStroke}
                  strokeWidth={1.5 / scale}
                  dash={[8 / scale, 6 / scale]}
                  opacity={activeZoneId && activeZoneId !== zone.id ? 0.5 : 1}
                />
              )}
              <ZoneLabel text={zone.name} x={zone.width * 0.06} scale={scale} bg={labelBg} color={themeColor("ink3")} />
            </Group>
          ))}
        </Layer>
        {decor && decor.length > 0 && (
          <Layer listening={decorEditable}>
            {layout.map(({ zone, offsetX, scale }) => (
              <Group key={zone.id} x={offsetX} scaleX={scale} scaleY={scale} opacity={activeZoneId && activeZoneId !== zone.id ? 0.35 : 1}>
                {decor
                  .filter((d) => d.zoneId === zone.id)
                  .map((d) => (
                    <DecorShape
                      key={d.id}
                      decor={d}
                      zone={zone}
                      palette={palette}
                      selected={d.id === selectedDecorId}
                      editable={decorEditable}
                      onSelect={() => onSelectDecor?.(d.id)}
                      onDragEnd={(x, y) =>
                        onMoveDecor?.(d.id, clamp((x / zone.width) * 100, 0, 100), clamp((y / zone.height) * 100, 0, 100))
                      }
                    />
                  ))}
              </Group>
            ))}
          </Layer>
        )}
        <Layer>
          {layout.map(({ zone, offsetX, scale }) => (
            <Group key={zone.id} x={offsetX} scaleX={scale} scaleY={scale}>
              {(tablesByZone.get(zone.id) ?? [])
                .filter((table) => isModuleDetached(table))
                .map((table) => (
                  <HomeSlot key={`home-${table.id}`} table={table} zone={zone} palette={palette} />
                ))}
              {groups
                .filter((g) => g.zoneId === zone.id && g.merged)
                .map((g) => (
                  <ClusterChairs
                    key={`chairs-${g.id}`}
                    geometry={g.merged!}
                    members={g.members.map((m) => {
                      const state = tableVisualState(getTableStatus?.(m.id) ?? "available");
                      return { table: m, state, stroke: looks.get(state)!.stroke, guests: getTableGuests?.(m.id) ?? 0 };
                    })}
                    dropSides={coveredByGroup.get(g.id)}
                    palette={palette}
                    dimmed={Boolean(activeZoneId) && activeZoneId !== zone.id}
                    zone={zone}
                  />
                ))}
              {(tablesByZone.get(zone.id) ?? []).map((table) => (
                <TableToken
                  key={table.id}
                  table={table}
                  zone={zone}
                  look={looks.get(tableVisualState(getTableStatus?.(table.id) ?? "available"))!}
                  state={tableVisualState(getTableStatus?.(table.id) ?? "available")}
                  coveredSides={coveredByTable.get(table.id)}
                  joinedSides={joinedByTable.get(table.id)}
                  label={groupByTable.get(table.id)?.label}
                  hideChairs={Boolean(groupByTable.get(table.id)?.merged)}
                  hideLabel={Boolean(groupByTable.get(table.id)?.merged)}
                  guests={getTableGuests?.(table.id) ?? 0}
                  requestCount={getTableRequestCount?.(table.id) ?? 0}
                  palette={palette}
                  info={fontsReady ? getTableInfo?.(table.id) : undefined}
                  dimmed={Boolean(activeZoneId) && activeZoneId !== zone.id}
                  dropReady={dragActive && (getTableStatus?.(table.id) ?? "available") === "available"}
                  selected={table.id === selectedTableId}
                  inSelection={multi.includes(table.id)}
                  onSelect={(additive) => handleSelect(table.id, additive)}
                  onDragStart={() => startGroupDrag(table, zone)}
                  onDragMove={(x, y) => moveGroupDrag(table, x, y)}
                  highlightState={getHighlightState?.(table.id)}
                  turnoverWarning={getTurnoverWarning?.(table.id)}
                  draggable={Boolean(onMoveTable)}
                  onDragEnd={
                    onMoveTable
                      ? (x, y) => {
                          if (endGroupDrag(table, x, y)) return;
                          let positionX = clamp((x / zone.width) * 100, 2, 98);
                          let positionY = clamp((y / zone.height) * 100, 2, 98);
                          // Imán: un módulo que se suelta cerca de su lugar de origen vuelve exactamente a él.
                          if (table.homeX != null && table.homeY != null) {
                            const near = Math.hypot(((positionX - table.homeX) / 100) * zone.width, ((positionY - table.homeY) / 100) * zone.height);
                            if (near < 22) {
                              positionX = table.homeX;
                              positionY = table.homeY;
                            }
                          }
                          // Imán: un módulo que se suelta junto a otra mesa queda pegado a ella (pasa a ser parte de esa mesa).
                          let joinedTo: string | null = null;
                          if (!isBusy(table.id) && !(table.homeX === positionX && table.homeY === positionY)) {
                            // En el plano en vivo cualquier mesa se pega a otra que aún no tenga gente; al editar, solo los módulos.
                            const live = Boolean(getTableStatus);
                            const targets = (tablesByZone.get(zone.id) ?? []).filter((o) => (live ? !isBusy(o.id) : table.layoutId || o.layoutId));
                            const snapped = snapToNeighbor(table, { x: (positionX / 100) * zone.width, y: (positionY / 100) * zone.height }, targets, zone);
                            if (snapped) {
                              positionX = clamp((snapped.x / zone.width) * 100, 2, 98);
                              positionY = clamp((snapped.y / zone.height) * 100, 2, 98);
                              joinedTo = snapped.targetId;
                            }
                          }
                          onMoveTable(table.id, positionX, positionY, joinedTo);
                        }
                      : undefined
                  }
                />
              ))}
              {groups
                .filter((g) => g.zoneId === zone.id && g.merged)
                .map((g) => (
                  <ClusterLabel
                    key={`label-${g.id}`}
                    geometry={g.merged!}
                    label={g.label}
                    capacity={g.capacity}
                    color={palette.ink}
                    plate={palette.ground}
                  />
                ))}
            </Group>
          ))}
        </Layer>
        {onRotateTable && selectedTableId && multi.length < 2 && (
          <Layer>
            {layout.map(({ zone, offsetX, scale }) => {
              const table = tables.find((t) => t.id === selectedTableId && t.zoneId === zone.id);
              if (!table) return null;
              const cx = (table.positionX / 100) * zone.width;
              const cy = (table.positionY / 100) * zone.height;
              const reach = Math.max(table.width, table.height) / 2 + 30;
              const rad = (table.rotation * Math.PI) / 180;
              const hx = cx + Math.sin(rad) * reach;
              const hy = cy - Math.cos(rad) * reach;
              const r = 10 / scale;
              const accent = themeColor("acc");
              return (
                <Group key={`rot-${table.id}`} x={offsetX} scaleX={scale} scaleY={scale}>
                  <Line points={[cx, cy, hx, hy]} stroke={accent} strokeWidth={1.5 / scale} dash={[4 / scale, 3 / scale]} listening={false} />
                  <Circle
                    x={hx}
                    y={hy}
                    radius={r}
                    fill={accent}
                    stroke={themeColor("bg")}
                    strokeWidth={2 / scale}
                    draggable
                    onMouseEnter={(e) => {
                      const c = e.target.getStage()?.container();
                      if (c) c.style.cursor = "grab";
                    }}
                    onMouseLeave={(e) => {
                      const c = e.target.getStage()?.container();
                      if (c) c.style.cursor = "";
                    }}
                    onDragMove={(e) => {
                      const stage = e.target.getStage();
                      const parent = e.target.getParent();
                      const pointer = stage?.getPointerPosition();
                      if (!pointer || !parent) return;
                      const p = parent.getAbsoluteTransform().copy().invert().point(pointer);
                      let deg = (Math.atan2(p.x - cx, -(p.y - cy)) * 180) / Math.PI;
                      deg = ((deg % 360) + 360) % 360;
                      // Se "pega" a los giros de 15° si pasa cerca (para dejarla derecha con facilidad), pero se puede dejar en cualquier ángulo.
                      const nearest = Math.round(deg / 15) * 15;
                      if (Math.abs(nearest - deg) < 3) deg = nearest;
                      deg = Math.round(deg) % 360;
                      const a = (deg * Math.PI) / 180;
                      e.target.position({ x: cx + Math.sin(a) * reach, y: cy - Math.cos(a) * reach });
                      setRotDraft({ tableId: table.id, rotation: deg });
                    }}
                    onDragEnd={() => {
                      const final = rotDraft?.tableId === table.id ? rotDraft.rotation : table.rotation;
                      setRotDraft(null);
                      onRotateTable(table.id, final);
                    }}
                  />
                  {rotDraft?.tableId === table.id && (
                    <Text x={hx + r * 1.6} y={hy - r} text={`${rotDraft.rotation}°`} fontSize={14 / scale} fontFamily="Instrument Sans" fontStyle="700" fill={themeColor("ink")} listening={false} />
                  )}
                </Group>
              );
            })}
          </Layer>
        )}
        {(onReorderZones || shapeEditZoneId) && (
          <Layer>
            {onReorderZones &&
              layout.length > 1 &&
              layout.map(({ zone, offsetX, scale }, index) => (
                <ZoneGrip
                  key={`grip-${zone.id}`}
                  name={zone.name}
                  x={offsetX + zone.width * scale * 0.06}
                  y={-8}
                  color={themeColor("ink")}
                  bg={themeColor("sf2")}
                  line={themeColor("acc")}
                  onDrop={(dropX) => {
                    // La zona queda donde la soltaron: se cuenta cuántas otras tienen su centro a la izquierda.
                    const others = layout.filter((l) => l.zone.id !== zone.id);
                    const slot = others.filter((l) => l.offsetX + (l.zone.width * l.scale) / 2 < dropX).length;
                    const ids = others.map((l) => l.zone.id);
                    ids.splice(slot, 0, zone.id);
                    if (ids.join() !== layout.map((l) => l.zone.id).join()) onReorderZones(ids);
                  }}
                  index={index}
                />
              ))}
            {shapeEditZoneId &&
              layout
                .filter((l) => l.zone.id === shapeEditZoneId)
                .map(({ zone, offsetX, scale }) => {
                  const points: [number, number][] = shapeOf(zone) ?? [[0, 0], [1, 0], [1, 1], [0, 1]];
                  const r = 10 / scale;
                  const accent = themeColor("acc");
                  return (
                    <Group key={`shape-${zone.id}`} x={offsetX} scaleX={scale} scaleY={scale}>
                      <Line points={points.flatMap(([px, py]) => [px * zone.width, py * zone.height])} closed stroke={accent} strokeWidth={2.5 / scale} listening={false} />
                      {points.map((p, i) => {
                        const next = points[(i + 1) % points.length]!;
                        const mx = ((p[0] + next[0]) / 2) * zone.width;
                        const my = ((p[1] + next[1]) / 2) * zone.height;
                        return (
                          <Group
                            key={`mid-${i}`}
                            x={mx}
                            y={my}
                            onClick={() => commitShape(zone, [...points.slice(0, i + 1), [(p[0] + next[0]) / 2, (p[1] + next[1]) / 2], ...points.slice(i + 1)])}
                            onTap={() => commitShape(zone, [...points.slice(0, i + 1), [(p[0] + next[0]) / 2, (p[1] + next[1]) / 2], ...points.slice(i + 1)])}
                          >
                            <Circle radius={r * 0.8} fill={themeColor("bg")} stroke={accent} strokeWidth={1.5 / scale} />
                            <Text text="+" fontSize={r * 1.3} fontStyle="700" fill={accent} width={r * 2} height={r * 2} offsetX={r} offsetY={r} align="center" verticalAlign="middle" listening={false} />
                          </Group>
                        );
                      })}
                      {points.map((p, i) => (
                        <Circle
                          key={`v-${i}`}
                          x={p[0] * zone.width}
                          y={p[1] * zone.height}
                          radius={r}
                          fill={accent}
                          stroke={themeColor("bg")}
                          strokeWidth={2 / scale}
                          draggable
                          onDragMove={(e) => {
                            const nx = clamp(e.target.x() / zone.width, 0, 1);
                            const ny = clamp(e.target.y() / zone.height, 0, 1);
                            e.target.position({ x: nx * zone.width, y: ny * zone.height });
                            setShapeDraft({ zoneId: zone.id, points: points.map((q, j) => (j === i ? ([nx, ny] as [number, number]) : q)) });
                          }}
                          onDragEnd={(e) => {
                            const nx = clamp(e.target.x() / zone.width, 0, 1);
                            const ny = clamp(e.target.y() / zone.height, 0, 1);
                            commitShape(zone, points.map((q, j) => (j === i ? ([nx, ny] as [number, number]) : q)));
                          }}
                          onDblClick={() => points.length > 3 && commitShape(zone, points.filter((_, j) => j !== i))}
                          onDblTap={() => points.length > 3 && commitShape(zone, points.filter((_, j) => j !== i))}
                        />
                      ))}
                    </Group>
                  );
                })}
          </Layer>
        )}
      </Stage>
      )}

      <div className="absolute bottom-3 right-3 flex gap-1.5">
        <CanvasButton label="−" onClick={() => zoomBy(1 / 1.25)} title="Alejar" />
        <CanvasButton label="Ajustar" onClick={fitToScreen} title="Ajustar a pantalla" wide />
        <CanvasButton label="+" onClick={() => zoomBy(1.25)} title="Acercar" />
        <CanvasButton label="⛶" onClick={toggleFullscreen} title="Pantalla completa" />
      </div>
    </div>
  );
}

function CanvasButton({
  label,
  onClick,
  title,
  wide,
}: {
  label: string;
  onClick: () => void;
  title: string;
  wide?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`h-8 ${wide ? "px-3" : "w-8"} rounded-lg bg-surface border border-line text-sm text-ink-muted hover:text-ink hover:border-accent transition-colors`}
    >
      {label}
    </button>
  );
}

/** Rótulo de zona en mayúsculas, cortando el borde superior punteado. */
function ZoneLabel({ text, x, scale, bg, color }: { text: string; x: number; scale: number; bg: string; color: string }) {
  const fontSize = 13 / scale;
  const paddingX = 10 / scale;
  const label = text.toUpperCase();
  const width = label.length * fontSize * 0.68 + paddingX * 2;
  return (
    <Group x={x} y={-fontSize * 0.6}>
      <Rect width={width} height={fontSize * 1.3} fill={bg} />
      <Text
        text={label}
        x={paddingX}
        y={fontSize * 0.15}
        fontSize={fontSize}
        fontFamily="Instrument Sans"
        fontStyle="600"
        letterSpacing={fontSize * 0.1}
        fill={color}
      />
    </Group>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Asa para cambiar una zona de lugar: se arrastra por su nombre, solo hacia los lados. */
function ZoneGrip({ name, x, y, color, bg, line, onDrop, index }: { name: string; x: number; y: number; color: string; bg: string; line: string; onDrop: (centerX: number) => void; index: number }) {
  const label = `⠿ ${name.toUpperCase()}`;
  const width = label.length * 9.2 + 20;
  return (
    <Group
      x={x}
      y={y}
      draggable
      dragBoundFunc={(pos) => ({ x: pos.x, y })}
      onDragEnd={(e) => {
        const dropX = e.target.x() + width / 2;
        // Vuelve a su sitio; si el orden cambió, el plano se vuelve a dibujar con el nuevo.
        e.target.position({ x, y });
        onDrop(dropX);
      }}
      onMouseEnter={(e) => {
        const c = e.target.getStage()?.container();
        if (c) c.style.cursor = "grab";
      }}
      onMouseLeave={(e) => {
        const c = e.target.getStage()?.container();
        if (c) c.style.cursor = "";
      }}
      data-index={index}
    >
      <Rect width={width} height={22} cornerRadius={11} fill={bg} stroke={line} strokeWidth={1.5} />
      <Text text={label} x={10} y={4.5} fontSize={12.5} fontFamily="Instrument Sans" fontStyle="600" letterSpacing={1} fill={color} />
    </Group>
  );
}
