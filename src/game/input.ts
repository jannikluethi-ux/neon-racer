import { clamp } from "./math";
import { useGame } from "./store";
import type { InputCommand } from "./types";

const keys = new Set<string>();
let override: Set<string> | null = null;

export const touch = {
  steer: 0,
  throttle: false,
  brake: false,
  drift: false,
  boost: false,
};

export const STEERING_WHEEL_LIMIT = (115 * Math.PI) / 180;
const STEERING_WHEEL_DEAD_ZONE = 0.08;

/**
 * Invisible touch zones. `x` is the pointer's position inside the steering
 * field (0 at the left edge). Positive steer is left, matching KeyA.
 * A band around the middle is a dead zone so a resting thumb does not turn.
 */
export function zoneSteer(x: number, width: number): number {
  if (!(width > 0) || !Number.isFinite(x)) return 0;
  const mid = width * 0.5;
  const span = mid * 0.86;
  const raw = (mid - x) / span;
  const magnitude = Math.abs(raw);
  if (magnitude <= 0.12) return 0;
  return clamp((Math.sign(raw) * (magnitude - 0.12)) / 0.88, -1, 1);
}

/** Maps clockwise wheel rotation to right steering and removes a small centre dead zone. */
export function mapSteeringWheelRotation(rotationRadians: number): number {
  const normalized = clamp(-rotationRadians / STEERING_WHEEL_LIMIT, -1, 1);
  const magnitude = Math.abs(normalized);
  if (magnitude <= STEERING_WHEEL_DEAD_ZONE) return 0;
  return (
    Math.sign(normalized) *
    ((magnitude - STEERING_WHEEL_DEAD_ZONE) / (1 - STEERING_WHEEL_DEAD_ZONE))
  );
}

/** Brake input always suppresses both manual and automatic throttle. */
export function resolveThrottle(throttle: number, brake: number, autoAccelerate: boolean): number {
  if (brake > 0.2) return 0;
  return Math.max(throttle, autoAccelerate ? 1 : 0);
}

function clearTouchInputs(): void {
  touch.steer = 0;
  touch.throttle = false;
  touch.brake = false;
  touch.drift = false;
  touch.boost = false;
}

function down(code: string): boolean {
  if (override) return override.has(code);
  return keys.has(code);
}

export function setTestKeys(codes: string[]): void {
  override = codes.length > 0 ? new Set(codes) : null;
}

export function attachInput(): () => void {
  const onDown = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.code))
      e.preventDefault();
    keys.add(e.code);
  };
  const onUp = (e: KeyboardEvent) => {
    keys.delete(e.code);
  };
  const clear = () => {
    keys.clear();
    clearTouchInputs();
  };
  window.addEventListener("keydown", onDown);
  window.addEventListener("keyup", onUp);
  window.addEventListener("blur", clear);
  document.addEventListener("visibilitychange", clear);
  return () => {
    window.removeEventListener("keydown", onDown);
    window.removeEventListener("keyup", onUp);
    window.removeEventListener("blur", clear);
    document.removeEventListener("visibilitychange", clear);
    keys.clear();
  };
}

function gamepadBits(): {
  steer: number;
  throttle: number;
  brake: number;
  drift: boolean;
  boost: boolean;
} {
  const pads = navigator.getGamepads?.() ?? [];
  for (const pad of pads) {
    if (!pad) continue;
    const ax = pad.axes[0] ?? 0;
    const steer = Math.abs(ax) > 0.12 ? -ax : 0;
    const btn = (i: number) => pad.buttons[i]?.value ?? 0;
    return {
      steer,
      throttle: Math.max(btn(7), btn(5)),
      brake: Math.max(btn(6), btn(4)),
      drift: false,
      boost: btn(1) > 0.5 || btn(0) > 0.5,
    };
  }
  return { steer: 0, throttle: 0, brake: 0, drift: false, boost: false };
}

/** Edge-triggered gamepad pause button (standard button 9 = Start/Options).
 * Returns true only on the frame the button is newly pressed, so holding it
 * toggles once. Polled once per frame from the engine loop. */
let gamepadPausePrev = false;
export function gamepadPausePressed(): boolean {
  const pads = navigator.getGamepads?.() ?? [];
  let pressed = false;
  for (const pad of pads) {
    if (pad && (pad.buttons[9]?.value ?? 0) > 0.5) {
      pressed = true;
      break;
    }
  }
  const edge = pressed && !gamepadPausePrev;
  gamepadPausePrev = pressed;
  return edge;
}

/** Shared command for keyboard, touch, and gamepad. */
export function readCommand(): InputCommand {
  let steer = 0;
  if (down("KeyA") || down("ArrowLeft")) steer += 1;
  if (down("KeyD") || down("ArrowRight")) steer -= 1;
  let throttle = down("KeyW") || down("ArrowUp") ? 1 : 0;
  let brake = down("KeyS") || down("ArrowDown") ? 1 : 0;
  /** Space is the handbrake; Shift keys / B / N trigger nitro. */
  let drift = down("Space");
  let boost = down("ShiftLeft") || down("ShiftRight") || down("KeyB") || down("KeyN");

  if (!override) {
    steer += touch.steer;
    if (touch.throttle) throttle = 1;
    if (touch.brake) brake = 1;
    if (touch.drift) drift = true;
    if (touch.boost) boost = true;
    const pad = gamepadBits();
    steer += pad.steer;
    throttle = Math.max(throttle, pad.throttle);
    brake = Math.max(brake, pad.brake);
    drift = drift || pad.drift;
    boost = boost || pad.boost;
  }

  const settings = useGame.getState();
  const autoAccelerate = settings.autoAccelerate && settings.phase === "racing";
  throttle = resolveThrottle(throttle, brake, autoAccelerate);

  return {
    throttle,
    brake,
    steer: clamp(steer, -1, 1),
    drift,
    boost,
  };
}
