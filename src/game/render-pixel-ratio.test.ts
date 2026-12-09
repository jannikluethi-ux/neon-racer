import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderPixelRatio } from "./render-pixel-ratio.ts";

describe("render pixel ratio", () => {
  it("caps medium at 2 and does not upscale a 1x screen", () => {
    assert.equal(renderPixelRatio("medium", 2.75), 2);
    assert.equal(renderPixelRatio("medium", 1), 1);
    assert.equal(renderPixelRatio("medium", 3), 2);
  });

  it("caps high at 2", () => {
    assert.equal(renderPixelRatio("high", 2.75), 2);
  });

  it("caps low at 0.75", () => {
    assert.equal(renderPixelRatio("low", 3), 0.75);
  });

  it("uses 1 for a non-finite or non-positive device pixel ratio, then applies the cap", () => {
    assert.equal(renderPixelRatio("medium", Number.NaN), 1);
    assert.equal(renderPixelRatio("medium", Number.POSITIVE_INFINITY), 1);
    assert.equal(renderPixelRatio("medium", 0), 1);
    assert.equal(renderPixelRatio("medium", -1), 1);
    assert.equal(renderPixelRatio("low", Number.NaN), 0.75);
  });
});
