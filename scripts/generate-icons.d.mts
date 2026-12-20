import type { Plugin } from "vite";

export declare function renderIconRgba(
  size: number,
  opts?: { maskable?: boolean }
): Uint8Array;
export declare function encodePng(size: number, rgba: Uint8Array): Buffer;
export declare function iconPng(size: number, opts?: { maskable?: boolean }): Buffer;
export declare function iconIco(sizes?: number[]): Buffer;
export declare const ICON_FILES: {
  fileName: string;
  contentType: string;
  make: () => Buffer;
}[];
export declare function brandIconsPlugin(): Plugin;
