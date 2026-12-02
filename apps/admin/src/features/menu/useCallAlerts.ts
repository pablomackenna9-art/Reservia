import { useCallback, useEffect, useRef, useState } from "react";
import { TABLE_REQUEST_LABEL, type TableRequest } from "@reservia/core";

const SOUND_KEY = "reservia.calls.sound";
/** Mientras un llamado siga sin atender, se vuelve a sonar cada tanto (para que no se pierda en un salón ruidoso). */
const REPEAT_MS = 45_000;
const TOAST_MS = 12_000;

let sharedCtx: AudioContext | null = null;

function audio(): AudioContext | null {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    sharedCtx ??= new Ctx();
    if (sharedCtx.state === "suspended") void sharedCtx.resume();
    return sharedCtx;
  } catch {
    return null;
  }
}

/** "Ding-dong" de tres notas para un llamado de mesa: más largo y marcado que el pitido de un pedido nuevo. */
export function ringCall() {
  const ctx = audio();
  if (!ctx) return;
  const notes: [number, number][] = [
    [988, 0],
    [1319, 0.18],
    [1568, 0.36],
  ];
  for (const [freq, at] of notes) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    const t0 = ctx.currentTime + at;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.35, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.34);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.36);
  }
}

export interface CallToast {
  id: string;
  tableId: string;
  text: string;
}

/**
 * Avisa cuando una mesa llama (mozo, cuenta, agua, otra cosa): suena un "ding-dong" y sale un cartel con el número de
 * la mesa. Si nadie lo atiende, vuelve a sonar cada 45 segundos. El navegador solo deja sonar después de que alguien
 * tocó la página una vez; por eso el sonido se puede apagar y prender con un botón (que además "despierta" el audio).
 */
export function useCallAlerts(calls: TableRequest[], labelOf: (tableId: string) => string) {
  const [sound, setSound] = useState(() => {
    try {
      return localStorage.getItem(SOUND_KEY) !== "off";
    } catch {
      return true;
    }
  });
  const [toasts, setToasts] = useState<CallToast[]>([]);
  const seen = useRef<Set<string> | null>(null);
  const labelRef = useRef(labelOf);
  labelRef.current = labelOf;
  const soundRef = useRef(sound);
  soundRef.current = sound;

  // El audio se "despierta" con el primer toque en la página.
  useEffect(() => {
    const unlock = () => {
      audio();
      window.removeEventListener("pointerdown", unlock);
    };
    window.addEventListener("pointerdown", unlock);
    return () => window.removeEventListener("pointerdown", unlock);
  }, []);

  const key = calls.map((c) => c.id).join(",");
  useEffect(() => {
    const ids = new Set(calls.map((c) => c.id));
    if (seen.current) {
      const fresh = calls.filter((c) => !seen.current!.has(c.id));
      if (fresh.length > 0) {
        if (soundRef.current) ringCall();
        setToasts((prev) => [
          ...fresh.map((c) => ({ id: c.id, tableId: c.tableId, text: `Mesa ${labelRef.current(c.tableId)} · ${TABLE_REQUEST_LABEL[c.kind]}` })),
          ...prev,
        ].slice(0, 4));
        for (const c of fresh) setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== c.id)), TOAST_MS);
      }
    }
    seen.current = ids;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Insistencia: sigue sonando mientras haya llamados sin atender (estado "pending").
  const pendingRef = useRef(0);
  pendingRef.current = calls.filter((c) => c.status === "pending").length;
  useEffect(() => {
    const id = setInterval(() => {
      if (soundRef.current && pendingRef.current > 0 && document.visibilityState === "visible") ringCall();
    }, REPEAT_MS);
    return () => clearInterval(id);
  }, []);

  const toggleSound = useCallback(() => {
    const next = !soundRef.current;
    setSound(next);
    if (next) ringCall(); // también despierta el audio
    try {
      localStorage.setItem(SOUND_KEY, next ? "on" : "off");
    } catch {
      // sin almacenamiento
    }
  }, []);

  const dismiss = useCallback((id: string) => setToasts((prev) => prev.filter((t) => t.id !== id)), []);

  return { sound, toggleSound, toasts, dismiss };
}
