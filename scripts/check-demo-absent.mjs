#!/usr/bin/env node
// CI guard (Batch S4, audit §10): demo seed data / demo PINs must never
// ship in a production build. Demo code is dead-code-eliminated when
// VITE_DEMO_MODE is unset; this asserts the markers really are absent
// from dist/ instead of trusting the bundler.
// Usage: node scripts/check-demo-absent.mjs [distDir]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const distDir = process.argv[2] ?? "dist";
const markers = [
  "client-demo-general",
  "client-demo-mart",
  "client-demo-car",
  "Mini mart demo",
  "Demo mode — local data only"
  // Note: the bare identifier demoAdminPin legitimately remains in the
  // store (empty string in production); the seed values above are the
  // markers that must never ship.
];

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (/\.(js|css|html|json|webmanifest)$/.test(entry)) yield path;
  }
}

let failures = 0;
for (const file of walk(distDir)) {
  const content = readFileSync(file, "utf8");
  for (const marker of markers) {
    if (content.includes(marker)) {
      console.error(`DEMO MARKER FOUND: "${marker}" in ${file}`);
      failures += 1;
    }
  }
}

if (failures > 0) {
  console.error(
    "Production build contains demo data. Do not deploy; check VITE_DEMO_MODE and demo imports."
  );
  process.exit(1);
}
console.log(`Demo-absence check OK (no demo markers in ${distDir}/)`);
