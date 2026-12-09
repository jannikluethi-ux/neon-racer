import type { Quality } from "./save";

/**
 * Backing-store pixel ratio for the race renderer.
 *
 * A missing, non-finite, or non-positive devicePixelRatio is treated as 1,
 * then the quality cap is applied. The cap is never removed, so a broken
 * screen metric cannot request an uncapped or infinite buffer.
 *
 * Caps: low = 0.75, medium = 2, high = 2.
 */
export function renderPixelRatio(quality: Quality, devicePixelRatio: number): number {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const cap = quality === "low" ? 0.75 : 2;
  return Math.min(dpr, cap);
}
