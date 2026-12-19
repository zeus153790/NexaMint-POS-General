import { defineConfig } from "vitest/config";

// Unit tests exercise the local demo flows (local PIN unlock, demo seeding),
// so the test build explicitly enables demo mode the same way a developer
// would with VITE_DEMO_MODE=true in .env.local. Production builds never get
// this define; see src/config/appMode.ts.
export default defineConfig({
  define: {
    "import.meta.env.VITE_DEMO_MODE": JSON.stringify("true"),
    "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(""),
    "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify("")
  },
  test: {
    environment: "node"
  }
});
