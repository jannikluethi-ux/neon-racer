import { clamp } from "./math";
import { PRESENT } from "./tuning";

/**
 * Chase-camera framing only. Vehicle handling is not tuned here.
 *
 * Race start (blend 0) sits further back and higher than the old fixed 4.4 m
 * trail, and looks near the cabin, so the whole car is in frame instead of
 * the rear deck filling the view.
 * Driving (blend 1) comes in closer than 4.4 m and keeps a moderate look-ahead
 * so the car stays large while the road ahead stays readable.
 * `blend` is eased by `nextDriveBlend` — it is not a cut.
 */
export type ChaseDynamics = {
  /** 0 = race-start framing, 1 = committed driving framing. */
  blend: number;
  speed: number;
  accelN: number;
  brakeN: number;
  boostN: number;
  slideN: number;
};

export type ChasePose = {
  distance: number;
  height: number;
  lookAhead: number;
  lookHeight: number;
  fov: number;
};

const START_DISTANCE = 7.2;
const DRIVE_DISTANCE = 3.2;
const START_HEIGHT = 2.68;
const DRIVE_HEIGHT = 1.58;
const START_AHEAD = 1.7;
const DRIVE_AHEAD = 5.2;
const START_LOOK_Y = 0.92;
const DRIVE_LOOK_Y = 1.02;
const START_FOV = 50;
const DRIVE_FOV = 56;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smooth(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

export function chasePose(dynamics: ChaseDynamics): ChasePose {
  const s = smooth(dynamics.blend);
  const speed = Math.max(0, dynamics.speed);
  const brakeN = clamp(dynamics.brakeN, 0, 1);
  const accelN = clamp(dynamics.accelN, -1, 1);
  const boostN = clamp(dynamics.boostN, 0, 1);
  const slideN = clamp(dynamics.slideN, 0, 1);
  const speedLift = Math.min(0.22, speed * 0.005) * s;
  const speedTrail = Math.min(0.35, speed * 0.006) * s;
  const speedAhead = Math.min(1.35, speed * 0.03) * s;
  return {
    distance: lerp(START_DISTANCE, DRIVE_DISTANCE, s) + speedTrail,
    height: lerp(START_HEIGHT, DRIVE_HEIGHT, s) + speedLift - brakeN * 0.05,
    lookAhead: lerp(START_AHEAD, DRIVE_AHEAD, s) + speedAhead,
    lookHeight: lerp(START_LOOK_Y, DRIVE_LOOK_Y, s) - brakeN * 0.12 + Math.max(0, accelN) * 0.04,
    fov:
      lerp(START_FOV, DRIVE_FOV, s) +
      Math.min(4, speed * 0.05) * s +
      accelN * PRESENT.camAccelFov * s +
      boostN * PRESENT.camBoostFov * s +
      slideN * 0.8 * s,
  };
}

/** Eases the start view into the driving view. One frame never jumps the blend. */
export function nextDriveBlend(current: number, phase: string, speed: number, dt: number): number {
  const racing = phase === "racing" || phase === "finishing";
  const target = racing ? clamp((Math.abs(speed) - 5) / 16, 0, 1) : 0;
  const rate = target >= current ? 1.25 : 2.4;
  const step = 1 - Math.exp(-Math.max(0, dt) * rate);
  return current + (target - current) * step;
}
