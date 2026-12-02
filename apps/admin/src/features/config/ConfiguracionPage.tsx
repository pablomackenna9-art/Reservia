import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useRestaurant } from "../restaurants/RestaurantProvider";
import { GeneralTab } from "./GeneralTab";
import { ZonasTab } from "./ZonasTab";
import { HorariosTab } from "./HorariosTab";
import { ReglasTab } from "./ReglasTab";
import { EquipoTab } from "./EquipoTab";
import { CuentaPage } from "../auth/CuentaPage";
import { IntegracionesPage } from "../integrations/IntegracionesPage";

const TABS = [
  { id: "general", label: "General" },
  { id: "zonas", label: "Zonas" },
  { id: "horarios", label: "Horarios" },
  { id: "reglas", label: "Reglas de reserva" },
  { id: "equipo", label: "Equipo" },
  { id: "integraciones", label: "Integraciones" },
  { id: "cuenta", label: "Mi cuenta" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export function ConfiguracionPage() {
  const { current } = useRestaurant();
  const restaurantId = current?.restaurant.id;
  const [params, setParams] = useSearchParams();
  const fromUrl = TABS.find((t) => t.id === params.get("tab"))?.id;
  const [tab, setTabState] = useState<TabId>(fromUrl ?? "general");
  const setTab = (id: TabId) => {
    setTabState(id);
    setParams(id === "general" ? {} : { tab: id }, { replace: true });
  };

  if (!restaurantId) return null;

  const canManageTeam = current?.role === "owner" || current?.role === "administrator";
  const visibleTabs = TABS.filter((t) => t.id !== "equipo" || canManageTeam);

  return (
    <div className="p-3 sm:p-6">
      <h1 className="font-serif text-4xl font-normal leading-tight mb-4">Configuración</h1>

      <div className="flex gap-1.5 mb-5 max-w-full overflow-x-auto pb-1">
        {visibleTabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`h-11 xl:h-10 shrink-0 whitespace-nowrap rounded-[10px] px-4 text-sm ${
              tab === t.id ? "bg-accent text-accent-ink" : "bg-surface text-ink-muted border border-line hover:text-ink"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "general" && current && <GeneralTab restaurant={current.restaurant} />}
      {tab === "zonas" && <ZonasTab restaurantId={restaurantId} />}
      {tab === "horarios" && <HorariosTab restaurantId={restaurantId} />}
      {tab === "reglas" && <ReglasTab restaurantId={restaurantId} />}
      {tab === "equipo" && canManageTeam && <EquipoTab restaurantId={restaurantId} />}
      {tab === "integraciones" && <IntegracionesPage embedded />}
      {tab === "cuenta" && <CuentaPage embedded />}
    </div>
  );
}
