import { describe, expect, it } from "vitest";
import { ICON_FILES, iconIco, iconPng } from "../scripts/generate-icons.mjs";
import indexHtml from "../index.html?raw";
import viteConfig from "../vite.config.ts?raw";

// Regression guard: pos.threepoints.tech shipped with no <link rel="icon">
// and /favicon.ico fell through to the SPA HTML, so Chrome showed a blank
// globe. Icons are generated at build time; these tests pin the wiring.
describe("brand icons", () => {
  it("index.html links svg, ico and apple-touch icons", () => {
    expect(indexHtml).toContain('rel="icon" href="/favicon.svg"');
    expect(indexHtml).toContain('rel="icon" href="/favicon.ico"');
    expect(indexHtml).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png"');
    expect(indexHtml).toContain('name="theme-color"');
  });

  it("manifest uses generated PNG icons incl. maskable", () => {
    expect(viteConfig).toContain('src: "/icon-192.png"');
    expect(viteConfig).toContain('src: "/icon-512.png"');
    expect(viteConfig).toContain('src: "/icon-maskable-512.png"');
    expect(viteConfig).toContain('purpose: "maskable"');
    expect(viteConfig).toContain("brandIconsPlugin()");
  });

  // Pure-CPU raster generation; the default 5s timeout flakes under
  // parallel test load (it rode every PR since #21). Explicit budget.
  it("generates valid PNGs at the declared sizes", { timeout: 30_000 }, () => {
    for (const size of [180, 192, 512]) {
      const png = iconPng(size);
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(png.readUInt32BE(16)).toBe(size); // IHDR width
      expect(png.readUInt32BE(20)).toBe(size); // IHDR height
    }
    const maskable = iconPng(512, { maskable: true });
    expect(maskable.readUInt32BE(16)).toBe(512);
  });

  it("generates a multi-size ICO", () => {
    const ico = iconIco();
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1); // type: icon
    expect(ico.readUInt16LE(4)).toBe(3); // 16/32/48 entries
  });

  it("emits every icon file the html/manifest reference", () => {
    expect(ICON_FILES.map((f) => f.fileName).sort()).toEqual([
      "apple-touch-icon.png",
      "favicon.ico",
      "icon-192.png",
      "icon-512.png",
      "icon-maskable-512.png",
    ]);
  });
});
