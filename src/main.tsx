import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { SetupErrorScreen } from "./components/SetupErrorScreen";
import { IS_SETUP_ERROR } from "./config/appMode";
import { usePOSStore } from "./stores/posStore";
import { installErrorBeacon } from "./services/errorBeacon";
import { initTheme } from "./utils/theme";
import "./styles/global.css";

// Liquid glass is the default; Classic is a per-device escape hatch.
// Applied before first paint so the shell never flashes.
initTheme();

async function bootstrap() {
  // S2 observability: report uncaught errors to Supabase (fail-silent,
  // no-op before the migration / in demo mode). Installed first so even
  // bootstrap failures are captured.
  installErrorBeacon();
  // Demo seed data (demo clients/products and their PINs) is loaded only
  // behind this explicit flag, and only when Supabase is not configured.
  // The condition is written directly against import.meta.env so Vite can
  // statically eliminate this branch — and the demo chunk — from builds
  // that do not set VITE_DEMO_MODE=true. Never set it on a shop deployment.
  if (
    import.meta.env.VITE_DEMO_MODE?.trim().toLowerCase() === "true" &&
    !(import.meta.env.VITE_SUPABASE_URL?.trim() && import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim())
  ) {
    const [{ defaultClients, demoAdminPin }, { demoProducts }] = await Promise.all([
      import("./data/defaultClients"),
      import("./data/demoProducts")
    ]);
    usePOSStore.getState().seedDemoData(defaultClients, demoProducts, demoAdminPin);
  }

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>{IS_SETUP_ERROR ? <SetupErrorScreen /> : <App />}</React.StrictMode>
  );
}

void bootstrap();
