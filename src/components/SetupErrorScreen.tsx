import { AlertTriangle, ReceiptText } from "lucide-react";
import { MISSING_ENV_VARS } from "../config/appMode";

/**
 * Shown when a build has no Supabase configuration and demo mode was not
 * explicitly enabled. This is the fail-closed replacement for the old
 * behavior of silently falling back to local demo data with known PINs:
 * a misconfigured deployment must look broken, not "working" with demo data.
 */
export function SetupErrorScreen() {
  return (
    <main className="lock-shell">
      <section className="lock-panel" role="alert">
        <div className="brand-lockup">
          <div className="brand-mark">
            <ReceiptText size={24} />
          </div>
          <div>
            <strong>NexaMint POS</strong>
            <span>Setup required</span>
          </div>
        </div>

        <p className="lock-error">
          <AlertTriangle size={16} /> This deployment is not configured, so the POS cannot start.
        </p>
        <p className="lock-demo">
          Missing environment variable{MISSING_ENV_VARS.length === 1 ? "" : "s"}:{" "}
          {MISSING_ENV_VARS.map((name) => (
            <code key={name}>{name} </code>
          ))}
          .
        </p>
        <p className="lock-demo">
          Set the Supabase project URL and publishable key in the hosting environment (for example Vercel project
          settings), then redeploy. Never add a service-role or secret key to the frontend.
        </p>
        <p className="lock-demo">
          For a local demo only, set <code>VITE_DEMO_MODE=true</code> in <code>.env.local</code> and restart the dev
          server. Do not enable demo mode on a shop deployment.
        </p>
      </section>
    </main>
  );
}
