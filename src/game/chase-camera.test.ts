import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chasePose, nextDriveBlend } from "./chase-camera.ts";

const still = { speed: 0, accelN: 0, brakeN: 0, boostN: 0, slideN: 0 };

describe("chase camera framing", () => {
  it("frames the whole car at the start instead of crowding the rear deck", () => {
    const pose = chasePose({ blend: 0, ...still });
    assert.ok(pose.distance >= 6.8, `distance ${pose.distance}`);
    assert.ok(pose.height >= 2.4, `height ${pose.height}`);
    assert.ok(pose.lookAhead < 2.4, `lookAhead ${pose.lookAhead}`);
    assert.ok(pose.fov <= 52, `fov ${pose.fov}`);
  });

  it("keeps the driving view closer than the old 4.4 m trail, with road ahead", () => {
    const pose = chasePose({ blend: 1, ...still, speed: 40 });
    assert.ok(pose.distance < 4.05, `distance ${pose.distance}`);
    assert.ok(pose.distance > 2.6, `distance ${pose.distance}`);
    assert.ok(pose.lookAhead > 4.5, `lookAhead ${pose.lookAhead}`);
    assert.ok(pose.lookAhead < 8, `lookAhead ${pose.lookAhead}`);
    assert.ok(pose.height < 2.15, `height ${pose.height}`);
  });

  it("blends start and drive without a jump at the midpoint", () => {
    const start = chasePose({ blend: 0, ...still });
    const mid = chasePose({ blend: 0.5, ...still, speed: 20 });
    const drive = chasePose({ blend: 1, ...still, speed: 40 });
    assert.ok(mid.distance < start.distance && mid.distance > drive.distance);
    assert.ok(mid.lookAhead > start.lookAhead && mid.lookAhead < drive.lookAhead);
  });

  it("eases into the driving view and holds the start view on the grid", () => {
    const grid = nextDriveBlend(0.4, "grid", 0, 1 / 60);
    assert.ok(grid < 0.4, `grid blend ${grid}`);
    let blend = 0;
    for (let i = 0; i < 8; i++) blend = nextDriveBlend(blend, "racing", 30, 1 / 60);
    assert.ok(blend > 0.05 && blend < 0.55, `launch blend ${blend}`);
    const snapped = nextDriveBlend(0, "racing", 40, 1 / 60);
    assert.ok(snapped < 0.12, `one frame must not cut to the driving view (${snapped})`);
  });
});
