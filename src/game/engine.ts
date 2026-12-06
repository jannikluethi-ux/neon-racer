import * as THREE from "three";
import { AudioDirector } from "./audio";
import { attachInput, gamepadPausePressed, readCommand, setTestKeys } from "./input";
import { clamp, wrapAngle } from "./math";
import { timeGapSeconds } from "./race";
import {
  applyLineup,
  countdownLabel,
  courseOf,
  createSim,
  loadCourse,
  ordered,
  placeGrid,
  playerCar,
  startCountdown,
  type Sim,
} from "./simulation";
import { useGame, type GapRow, type ResultRow } from "./store";
import { advanceSimulationFrame, SIMULATION_STEP } from "./simulation-frame";
import { PRESENT } from "./tuning";
import type { CarState } from "./types";
import { applyContact, driftStateLabel } from "./vehicle";
import { sampleAt } from "./track";
import { wheelLayout } from "./car-model";
import { kerbWeightProfile } from "./kerb";
import {
  applySceneryQuality,
  buildScene,
  disposeBundle,
  drawMinimap,
  setBodyDetail,
  syncCar,
  type CarPaint,
  type CarVis,
} from "./visuals";
import { carAssetReport, preloadCarModels } from "./car-assets";
import { buildEnvironment, type BuiltEnvironment } from "./environment";
import { createShowroom, type Showroom } from "./showroom";
import { createCompareScene, type CompareHandle } from "./compare-scene";
import { themeFor } from "./track-def";
import { chasePose, nextDriveBlend } from "./chase-camera";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";

/** Keep the chase camera on the racing surface when the car rides an edge. */
const CHASE_CAMERA_BARRIER_MARGIN = 0.8;

function copyPose(into: CarVis, car: CarState): void {
  into.x = car.x;
  into.y = car.y;
  into.z = car.z;
  into.yaw = car.yaw;
  into.pitch = car.bodyPitch;
  into.roll = car.bodyRoll;
  into.spin = car.wheelSpin;
  into.steer = car.steerVisual;
}

function blendPose(out: CarVis, prev: CarVis, car: CarState, t: number): void {
  const dx = car.x - prev.x;
  const dz = car.z - prev.z;
  if (dx * dx + dz * dz > 36) {
    copyPose(prev, car);
    copyPose(out, car);
    return;
  }
  out.x = prev.x + dx * t;
  out.y = prev.y + (car.y - prev.y) * t;
  out.z = prev.z + dz * t;
  out.yaw = prev.yaw + wrapAngle(car.yaw - prev.yaw) * t;
  out.pitch = prev.pitch + (car.bodyPitch - prev.pitch) * t;
  out.roll = prev.roll + (car.bodyRoll - prev.roll) * t;
  out.spin = prev.spin + (car.wheelSpin - prev.spin) * t;
  out.steer = prev.steer + (car.steerVisual - prev.steer) * t;
}

function paintsOf(sim: Sim): CarPaint[] {
  return sim.cars.map((car) => ({
    color: car.color,
    id: car.vehicleId,
    rival: !car.isPlayer,
  }));
}

function contactPan(player: CarState, cars: readonly CarState[]): number {
  const rx = Math.cos(player.yaw);
  const rz = -Math.sin(player.yaw);
  let best = 14;
  let pan = clamp(player.latOff / 6, -1, 1);
  for (const car of cars) {
    if (car === player) continue;
    const dx = car.x - player.x;
    const dz = car.z - player.z;
    const dist = Math.hypot(dx, dz);
    if (dist < best) {
      best = dist;
      pan = clamp((dx * rx + dz * rz) / 4.5, -1, 1);
    }
  }
  return pan;
}

function focusRival(sim: Sim): CarState | undefined {
  const player = sim.cars[0];
  if (!player) return undefined;
  const length = courseOf(sim).length;
  let best: CarState | undefined;
  let bestD = 1e9;
  for (const car of sim.cars) {
    if (car.isPlayer) continue;
    let delta = car.arc - player.arc;
    if (delta > length * 0.5) delta -= length;
    if (delta < -length * 0.5) delta += length;
    if (delta > 0 && delta < bestD) {
      bestD = delta;
      best = car;
    }
  }
  return best ?? sim.cars[1];
}

function rankedResults(rank: readonly CarState[]): ResultRow[] {
  let fastest = 0;
  for (const car of rank) {
    if (car.bestLap > 0 && (fastest === 0 || car.bestLap < fastest)) fastest = car.bestLap;
  }
  return rank.map((car, i) => ({
    name: car.name,
    place: car.finishPlace > 0 ? car.finishPlace : i + 1,
    time: car.finishTime > 0 ? car.finishTime : null,
    color: `#${car.color.toString(16).padStart(6, "0")}`,
    isPlayer: car.isPlayer,
    avg: car.finishTime > 0 ? (car.travel / car.finishTime) * 3.6 : null,
    nitro: car.nitroUses,
    bestLap: car.bestLap > 0 ? car.bestLap : null,
    fastest: fastest > 0 && car.bestLap === fastest,
    id: car.id,
  }));
}

export function startGame(
  canvas: HTMLCanvasElement,
  minimap: HTMLCanvasElement | null,
): () => void {
  let dead = false;
  let release: () => void = () => {
    dead = true;
  };
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
    });
  } catch {
    window.dispatchEvent(
      new CustomEvent("game-fallback", { detail: "WebGL context could not be created." }),
    );
    return () => {};
  }
  void preloadCarModels(renderer)
    .catch((err: unknown) => {
      console.warn("Real car models did not load. The built-in bodies stay on screen.", err);
    })
    .then(() => {
      if (dead) {
        renderer.dispose();
        return;
      }
      try {
        release = mountGame(canvas, minimap, renderer);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Failed to initialize engine.";
        window.dispatchEvent(new CustomEvent("game-fallback", { detail: message }));
      }
    });
  return () => release();
}

function mountGame(
  canvas: HTMLCanvasElement,
  minimap: HTMLCanvasElement | null,
  renderer: THREE.WebGLRenderer,
): () => void {
  const params = new URLSearchParams(window.location.search);
  const qa = import.meta.env.DEV && params.get("qa") === "1";
  const sim = createSim(qa);
  let raceBundle = buildScene(sim.track, paintsOf(sim));
  let padBundle = buildScene(sim.pad, paintsOf(sim));
  let bundle = raceBundle;
  let shownKey = `${sim.track.id}:${sim.cars[0]!.vehicleId}`;
  const audio = new AudioDirector();

  /** Dev-only QA camera: park the view on one car and optionally hold time. */
  let inspect: InspectSpec | null = null;
  let soloCarIndex: number | null = null;
  let forceDressingVisibleForQa = false;
  /** Copy the live pose into the interpolator after a QA teleport. */
  let snapPose = false;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = false;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // Include every EffectComposer pass in the per-frame draw/triangle totals.
  renderer.info.autoReset = false;
  renderer.domElement.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    window.dispatchEvent(new CustomEvent("game-fallback", { detail: "WebGL context lost." }));
  });
  // Reflections come from a theme-matched night environment rather than a
  // white studio, so paint keeps its colour under clearcoat reflections.
  let raceEnv: BuiltEnvironment = buildEnvironment(renderer, themeFor(sim.track.themeId));
  const padEnv: BuiltEnvironment = buildEnvironment(renderer, themeFor(sim.pad.themeId));
  const bindEnv = (scene: THREE.Scene) => {
    scene.environment = scene === padBundle.scene ? padEnv.texture : raceEnv.texture;
  };
  const rebuildRaceEnv = () => {
    raceEnv.dispose();
    raceEnv = buildEnvironment(renderer, themeFor(sim.track.themeId));
    raceBundle.scene.environment = raceEnv.texture;
  };
  bindEnv(raceBundle.scene);
  bindEnv(padBundle.scene);
  const camera = new THREE.PerspectiveCamera(62, 1, 0.2, 2800);
  let showroom: Showroom | null = null;
  const compare: CompareHandle | null =
    import.meta.env.DEV && new URLSearchParams(window.location.search).get("compare") === "1"
      ? createCompareScene(renderer)
      : null;
  const composer = new EffectComposer(renderer);
  const renderPass = new RenderPass(bundle.scene, camera);
  const bloomPass = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.48, 0.52, 0.78);
  composer.addPass(renderPass);
  composer.addPass(bloomPass);

  const applyQuality = () => {
    const q = useGame.getState().quality;
    const cap = q === "low" ? 0.75 : q === "high" ? 1.5 : 1.1;
    // Shadows are the single biggest cost per frame: off on Low, a 1024 map
    // on Medium, 2048 on High. Cars are the only casters, so the map is small
    // and always in motion around the player.
    renderer.shadowMap.enabled = q !== "low";
    // Three r186 removed PCFSoftShadowMap; PCFShadowMap is the supported path
    // across all quality levels, with High gaining definition from its 2K map.
    renderer.shadowMap.type = THREE.PCFShadowMap;
    const wantSize = q === "high" ? 2048 : 1024;
    // Half-extent of the ortho shadow, in light space. 34 m left a hard square
    // on the ground beside the car. These values push that edge past a chase
    // view without growing the map (texels get slightly larger, not more of them).
    const shadowExtent = q === "high" ? 58 : 46;
    for (const scene of [raceBundle.scene, padBundle.scene]) {
      const sun = scene.userData.sun as THREE.DirectionalLight | undefined;
      if (!sun) continue;
      sun.castShadow = q !== "low";
      if (sun.shadow.mapSize.x !== wantSize) {
        sun.shadow.mapSize.set(wantSize, wantSize);
        sun.shadow.map?.dispose();
        sun.shadow.map = null;
      }
      const cam = sun.shadow.camera;
      if (cam.left !== -shadowExtent) {
        cam.left = -shadowExtent;
        cam.right = shadowExtent;
        cam.top = shadowExtent;
        cam.bottom = -shadowExtent;
        cam.updateProjectionMatrix();
      }
    }
    renderer.setPixelRatio(Math.min(cap, window.devicePixelRatio || 1));
    const w = canvas.clientWidth || window.innerWidth || 1;
    const h = canvas.clientHeight || window.innerHeight || 1;
    renderer.setSize(w, h, false);
    composer.setPixelRatio(Math.min(cap, window.devicePixelRatio || 1));
    composer.setSize(w, h);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
    showroom?.setSize(w, h);
    const fog = bundle.scene.fog as THREE.FogExp2;
    const baseFog =
      typeof bundle.scene.userData.fogDensity === "number"
        ? bundle.scene.userData.fogDensity
        : 0.0042;
    if (fog) fog.density = q === "low" ? baseFog * 1.4 : q === "high" ? baseFog * 0.72 : baseFog;
    bundle.scene.environmentIntensity = q === "low" ? 0.45 : q === "high" ? 1.05 : 0.78;
    // Keep the bloom cinematic rather than bleaching the neon city. Mobile
    // screens are already bright, so medium quality stays deliberately soft.
    renderer.toneMappingExposure = q === "low" ? 1.05 : q === "high" ? 1.18 : 1.1;
    // Medium is the phone-safe baseline. Only the explicit High setting pays
    // for a bloom pass; low and medium stay on the direct renderer path.
    bloomPass.enabled = q === "high";
    bloomPass.strength = 0.24;
    bloomPass.radius = 0.5;
    bloomPass.threshold = 1.02;
    applySceneryQuality(bundle, q, forceDressingVisibleForQa);
    const lamp = q === "low" ? 0 : q === "high" ? 6.2 : 3.3;
    for (const view of [...raceBundle.cars, ...padBundle.cars]) {
      view.headLight.intensity = lamp;
      view.headLight.visible = lamp > 0;
      setBodyDetail(view, q);
    }
  };

  if (import.meta.env.DEV) {
    window.__controlsTest = {
      getYaw: () => playerCar(sim).yaw,
      getSpeed: () => playerCar(sim).forwardSpeed,
      setKeys: (codes: string[]) => setTestKeys(codes),
      setInspect: (spec) => {
        inspect = spec;
      },
      clearInspect: () => {
        inspect = null;
      },
      setSoloCar: (index: number | null) => {
        soloCarIndex = index;
      },
      carCount: () => sim.cars.length,
      carIdentity: () => {
        const car = playerCar(sim);
        const playerIndex = sim.cars.indexOf(car);
        const cameraIndex = inspect?.car ?? playerIndex;
        return {
          selected: useGame.getState().selectedVehicle,
          loaded: car.vehicleId,
          playerIndex,
          cameraIndex,
          cameraLoaded: sim.cars[cameraIndex]?.vehicleId ?? null,
          wheelLayout: wheelLayout(car.vehicleId),
        };
      },
      phase: () => sim.phase,
      /** Park the player car on the live track. Used by visual QA, not by gameplay. */
      placeAt: (arc: number, lat: number) => {
        const s = sampleAt(sim.track, arc);
        const car = playerCar(sim);
        car.x = s.x + s.rx * lat;
        car.z = s.z + s.rz * lat;
        car.yaw = Math.atan2(-s.tx, -s.tz);
        car.vx = 0;
        car.vz = 0;
        car.forwardSpeed = 0;
        car.hint = -1;
        car.airborne = false;
        car.y = applyContact(car, sim.track);
        snapPose = true;
      },
      trackProbe: () => {
        const samples = sim.track.samples;
        const kerbWeights = kerbWeightProfile(samples);
        let crest = 0;
        let uphill = 0;
        let downhill = 0;
        let transition = 0;
        let kerb = 0;
        let kerbGradient = 0;
        let maxY = -Infinity;
        let maxGrade = -Infinity;
        let minGrade = Infinity;
        let maxGradeChange = -Infinity;
        let maxKerbGrade = -Infinity;
        let maxCurv = 0;
        for (let i = 0; i < samples.length; i++) {
          const s = samples[i]!;
          if (s.y > maxY) {
            maxY = s.y;
            crest = s.dist;
          }
          const n = samples[(i + 1) % samples.length]!;
          const grade = (n.y - s.y) / (s.segLen || 1);
          if (grade > maxGrade) {
            maxGrade = grade;
            uphill = s.dist;
          }
          if (grade < minGrade) {
            minGrade = grade;
            downhill = s.dist;
          }
          const p = samples[(i - 1 + samples.length) % samples.length]!;
          const prevGrade = (s.y - p.y) / (p.segLen || 1);
          const gradeChange = Math.abs(grade - prevGrade);
          if (gradeChange > maxGradeChange) {
            maxGradeChange = gradeChange;
            transition = s.dist;
          }
          if (kerbWeights[i]! > 0 && Math.abs(grade) > maxKerbGrade) {
            maxKerbGrade = Math.abs(grade);
            kerbGradient = s.dist;
          }
          const curv = Math.abs(s.curv);
          if (curv > maxCurv) {
            maxCurv = curv;
            kerb = s.dist;
          }
        }
        const half = samples[0] ? samples[0].width * 0.5 : 8;
        return {
          crest,
          uphill,
          downhill,
          transition,
          kerb,
          kerbGradient,
          half,
          length: sim.track.length,
        };
      },
      trackAt: (arc: number) => {
        const sample = sampleAt(sim.track, arc);
        return { half: sample.width * 0.5, curvature: sample.curv };
      },
      setQuality: (quality: "low" | "medium" | "high") => {
        useGame.getState().patchSettings({ quality });
      },
      /** QA-only override so all quality tiers can be measured with full scenery. */
      setDressingVisible: (visible: boolean) => {
        forceDressingVisibleForQa = visible;
        bundle.dressing.visible = visible;
      },
      /** Dev-only: triangle counts for the imported bodies. */
      modelStats: () => carAssetReport(),
      renderStats: () => {
        const sceneGeometries = new Set<THREE.BufferGeometry>();
        const sceneTextures = new Set<THREE.Texture>();
        bundle.scene.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (mesh.geometry) sceneGeometries.add(mesh.geometry);
          const material = mesh.material;
          if (!material) return;
          for (const mat of Array.isArray(material) ? material : [material]) {
            for (const value of Object.values(mat)) {
              if (value instanceof THREE.Texture) sceneTextures.add(value);
            }
          }
        });
        return {
          calls: renderer.info.render.calls,
          triangles: renderer.info.render.triangles,
          geometries: renderer.info.memory.geometries,
          textures: renderer.info.memory.textures,
          programs: renderer.info.programs?.length ?? 0,
          dressingVisible: bundle.dressing.visible,
          sceneGeometries: sceneGeometries.size,
          sceneTextures: sceneTextures.size,
        };
      },
      /** Dev-only screen boxes of the garage cars for the layout check. */
      showroomBoxes: () => showroom?.carBoxes() ?? [],
      /** Dev-only read of the current player telemetry for gameplay smoke tests. */
      getTelemetry: () => useGame.getState().telemetry,
    };
  }

  const detachKeys = attachInput();
  const unlock = () => audio.unlock();
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);

  let seenStart = 0;
  let seenRestart = 0;
  let seenMenu = 0;
  let acc = 0;
  let hudAcc = 0;
  let orbit = 0;
  let impactCooldown = 0;
  let crashArmed = 0;
  let lastLabel = "";
  let camX = sim.cars[0]!.x;
  let camY = sim.cars[0]!.y + 6;
  let camZ = sim.cars[0]!.z + 14;
  let lookX = sim.cars[0]!.x;
  let lookY = sim.cars[0]!.y + 1;
  let lookZ = sim.cars[0]!.z;
  let shake = 0;
  /** 0 on the grid, easing toward 1 once the car is up to speed. */
  let driveBlend = 0;
  let raf = 0;
  let dead = false;
  let lastQuality: "low" | "medium" | "high" = useGame.getState().quality;
  const clock = new THREE.Timer();
  clock.connect(document);
  const fwd = new THREE.Vector3();
  const gapShown: Record<string, number> = {};
  const lastPulse = sim.cars.map(() => 0);
  const skidAt = sim.cars.map(() => ({ x: 0, z: 1e9 }));
  const prevPose: CarVis[] = sim.cars.map((car) => ({
    x: car.x,
    y: car.y,
    z: car.z,
    yaw: car.yaw,
    pitch: car.bodyPitch,
    roll: car.bodyRoll,
    spin: car.wheelSpin,
    steer: car.steerVisual,
  }));
  const shown: CarVis[] = prevPose.map((pose) => ({ ...pose }));

  const reduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const gapList = (rank: readonly CarState[]): GapRow[] => {
    let best = 1e9;
    let closeId = "";
    const rows = rank
      .filter((car) => !car.isPlayer)
      .map((car) => {
        const seconds = gapShown[car.id] ?? 0;
        const abs = Math.abs(seconds);
        if (abs < best) {
          best = abs;
          closeId = car.id;
        }
        return {
          name: car.name,
          color: `#${car.color.toString(16).padStart(6, "0")}`,
          seconds,
          close: false,
          id: car.id,
        };
      });
    return rows.map(({ id, ...row }) => ({ ...row, close: id === closeId }));
  };

  const pushHud = (force = false) => {
    const player = playerCar(sim);
    const rank = ordered(sim);
    const place = rank.findIndex((c) => c.isPlayer) + 1;
    const displayLap = Math.min(sim.totalLaps, player.finished ? player.laps : player.laps + 1);
    const showTime = player.finished && player.finishTime > 0 ? player.finishTime : sim.raceTime;
    const slide = clamp(Math.abs(player.slipAngle) / 0.42, 0, 1);
    const rival = focusRival(sim);
    const record = useGame.getState().records[sim.track.id];
    const sectorIndex = Math.max(0, Math.min(3, player.sectorIndex));
    const sectorBest = record?.bestSectors?.[sectorIndex] ?? 0;
    useGame.setState({
      phase: sim.phase,
      speed: Math.abs(player.forwardSpeed) * 3.6,
      lap: Math.max(1, displayLap),
      laps: sim.totalLaps,
      position: place || 1,
      racers: sim.mode === "pad" ? 1 : sim.cars.length,
      boost: player.boostEnergy,
      drift: slide,
      drifting: player.drifting || player.driftState === 2,
      gear: player.gear + 1,
      rpm: player.rpm,
      countdownLabel: countdownLabel(sim),
      banner: sim.phase === "finishing" ? "FINISH" : sim.bannerTime > 0 ? sim.banner : "",
      wrongWay: sim.wrongTime > 0 && (sim.phase === "racing" || sim.phase === "finishing"),
      raceTime: showTime,
      lapTime: player.finished ? player.lastLap : player.lapClock,
      bestLap: player.bestLap > 0 ? player.bestLap : null,
      sectorIndex,
      sectorTime: player.sectorClock,
      sectorBest: sectorBest > 0 ? sectorBest : null,
      sectorDelta: sectorBest > 0 ? player.sectorClock - sectorBest : null,
      gaps: sim.mode === "pad" ? [] : gapList(rank),
      telemetry: {
        speed: Math.abs(player.forwardSpeed) * 3.6,
        accel: player.longAccel,
        throttle: player.throttleVisual,
        brake: player.brakeVisual,
        steer: player.steerVisual,
        gear: player.gear + 1,
        rpm: player.rpm,
        longVel: player.forwardSpeed,
        latVel: player.latVel,
        longSlip: player.longSlip,
        latSlip: player.latSlip,
        slipAngle: player.slipAngle,
        frontUse: player.frontUse,
        rearUse: player.rearUse,
        frontLoad: player.frontLoad,
        rearLoad: player.rearLoad,
        yawRate: player.yawRate,
        driftState: driftStateLabel(player.driftState),
        raceState: sim.phase,
        lap: Math.max(1, displayLap),
        checkpoint: player.nextGate,
        position: place || 1,
        aiState: rival?.aiState ?? "",
        aiName: rival?.name ?? "",
        aiSpeed: rival ? Math.abs(rival.forwardSpeed) * 3.6 : 0,
        aiTarget: rival ? rival.aiTarget * 3.6 : 0,
        aiBrakeDist: rival?.aiBrakeDist ?? 0,
        aiThrottle: rival?.throttleVisual ?? 0,
        aiBrake: rival?.brakeVisual ?? 0,
        aiSteer: rival?.aiSteer ?? 0,
        aiNode: rival?.aiNode ?? 0,
        aiLineError: rival?.aiLineError ?? 0,
        aiSlip: rival ? (rival.slipAngle * 180) / Math.PI : 0,
        aiFront: rival?.frontUse ?? 0,
        aiRear: rival?.rearUse ?? 0,
        aiNitro: rival?.boosting ?? false,
        falseStart: sim.falseStart,
        longUse: player.longUse,
        latUse: player.latUse,
        drift: player.drifting,
        boost: player.boosting,
        wheelspin: player.wheelspin,
      },
      results: force || sim.phase === "results" ? rankedResults(rank) : useGame.getState().results,
    });
  };

  let postedResults = false;
  const finishIfNeeded = () => {
    if (sim.phase !== "results") {
      postedResults = false;
      return;
    }
    if (postedResults || sim.mode === "pad") return;
    postedResults = true;
    const player = playerCar(sim);
    const lap = player.bestLap > 0 ? player.bestLap : null;
    useGame.getState().commitRace(
      sim.track.id,
      player.finishTime,
      lap,
      sim.cars.map((car) => ({
        id: car.id,
        name: car.name,
        place: car.finishPlace > 0 ? car.finishPlace : 0,
        time: car.finishTime > 0 ? car.finishTime : null,
        bestLap: car.bestLap > 0 ? car.bestLap : null,
      })),
      {
        vehicleId: player.vehicleId,
        place: player.finishPlace,
        distance: player.travel,
        avg: player.finishTime > 0 ? (player.travel / player.finishTime) * 3.6 : null,
        sectorTimes: player.bestSectorTimes,
      },
    );
    audio.finish();
  };

  const onResize = () => applyQuality();
  window.addEventListener("resize", onResize);
  const ro = new ResizeObserver(() => applyQuality());
  ro.observe(canvas);

  const syncSelection = (trackId: string, vehicleId: string) => {
    const key = `${trackId}:${vehicleId}`;
    if (key === shownKey) return;
    loadCourse(sim, trackId);
    applyLineup(sim, vehicleId);
    disposeBundle(raceBundle);
    raceBundle = buildScene(sim.track, paintsOf(sim));
    disposeBundle(padBundle);
    padBundle = buildScene(sim.pad, paintsOf(sim));
    bundle = sim.mode === "pad" ? padBundle : raceBundle;
    renderPass.scene = bundle.scene;
    shownKey = key;
    rebuildRaceEnv();
    bindEnv(raceBundle.scene);
    bindEnv(padBundle.scene);
    if (sim.phase === "menu") {
      placeGrid(sim);
      sim.phase = "menu";
      sim.countdown = 0;
    }
    applyQuality();
  };

  const loop = (stamp: number) => {
    if (dead) return;
    raf = requestAnimationFrame(loop);
    if (compare) {
      compare.render();
      return;
    }
    clock.update(stamp);
    const frameDt = Math.min(0.05, clock.getDelta());
    const now = clock.getElapsed();
    acc += frameDt;
    const store = useGame.getState();
    // Gamepad Start/Options toggles pause during a race (edge-triggered so a
    // held button only toggles once).
    if (
      gamepadPausePressed() &&
      (sim.phase === "grid" ||
        sim.phase === "countdown" ||
        sim.phase === "racing" ||
        sim.phase === "finishing")
    ) {
      useGame.getState().togglePaused();
    }
    if (store.quality !== lastQuality) {
      lastQuality = store.quality;
      applyQuality();
    }
    sim.difficulty = store.raceContext?.difficulty ?? store.difficulty;
    if (sim.phase === "menu") syncSelection(store.selectedTrack, store.selectedVehicle);
    if (store.startNonce !== seenStart) {
      seenStart = store.startNonce;
      sim.mode = store.course;
      const ctx = store.raceContext;
      if (store.course === "race")
        syncSelection(ctx?.trackId ?? store.selectedTrack, ctx?.vehicleId ?? store.selectedVehicle);
      else applyLineup(sim, store.selectedVehicle);
      bundle = sim.mode === "pad" ? padBundle : raceBundle;
      renderPass.scene = bundle.scene;
      audio.unlock();
      startCountdown(sim);
      lastLabel = "";
      driveBlend = 0;
      applyQuality();
    }
    if (store.restartNonce !== seenRestart) {
      seenRestart = store.restartNonce;
      bundle = sim.mode === "pad" ? padBundle : raceBundle;
      audio.unlock();
      startCountdown(sim);
      lastLabel = "";
      driveBlend = 0;
    }
    if (store.menuNonce !== seenMenu) {
      seenMenu = store.menuNonce;
      sim.mode = "race";
      sim.phase = "menu";
      syncSelection(store.selectedTrack, store.selectedVehicle);
      placeGrid(sim);
      sim.phase = "menu";
      sim.countdown = 0;
      bundle = raceBundle;
      renderPass.scene = bundle.scene;
    }

    // Freeze physics and race timers while paused: skip the step loop
    // entirely so stepSim (which advances sim.raceTime, lapClock, etc.)
    // is never called. Rendering continues so the frozen frame stays on
    // screen behind the pause overlay.
    const frozen = inspect !== null && inspect.freeze !== false;
    const frame = advanceSimulationFrame(sim, acc, frozen, readCommand, () => {
      for (let i = 0; i < sim.cars.length; i++) {
        const pose = prevPose[i];
        const car = sim.cars[i];
        if (pose && car) copyPose(pose, car);
      }
    });
    acc = frame.accumulator;
    const steps = frame.steps;
    const hitPeak = frame.hitPeak;
    if (snapPose) {
      for (let i = 0; i < sim.cars.length; i++) {
        const pose = prevPose[i];
        const car = sim.cars[i];
        if (pose && car) copyPose(pose, car);
      }
      snapPose = false;
    }
    const alpha = steps >= 5 ? 1 : acc / SIMULATION_STEP;
    for (let i = 0; i < sim.cars.length; i++) {
      const pose = prevPose[i];
      const car = sim.cars[i];
      const out = shown[i];
      if (pose && car && out) blendPose(out, pose, car, alpha);
    }

    const label = countdownLabel(sim);
    if (label && label !== lastLabel && sim.phase === "countdown") {
      audio.unlock();
      if (label === "GO") audio.beep(880, 0.18, 0.08);
      else audio.beep(520 + Number(label) * 40, 0.12, 0.06);
      lastLabel = label;
    }

    finishIfNeeded();

    const player = playerCar(sim);
    if (sim.mode === "race") {
      for (const car of sim.cars) {
        if (car.isPlayer) continue;
        const raw = timeGapSeconds(player, car);
        const prev = gapShown[car.id] ?? raw;
        gapShown[car.id] = prev + (raw - prev) * (1 - Math.exp(-frameDt / 0.32));
      }
    }
    if (!store.paused) {
      audio.setVolume(store.volume);
      audio.update({
        rpm: player.rpm,
        throttle: player.throttleVisual,
        brake: player.brakeVisual,
        drift: player.driftState >= 2,
        slip: player.slip,
        slipAngle: Math.abs(player.slipAngle),
        boosting: player.boosting,
        shifts: player.shifts,
        gear: player.gear,
        speed: Math.abs(player.forwardSpeed),
        driftState: player.driftState,
        track: sim.mode === "pad" ? "apex" : sim.track.id,
        vehicle: player.vehicleId,
      });
    }
    impactCooldown = Math.max(0, impactCooldown - frameDt);
    if (hitPeak > 0.05 && hitPeak > crashArmed + 0.04 && impactCooldown <= 0) {
      audio.impact(hitPeak, contactPan(player, sim.cars));
      if (!reduced) shake = Math.max(shake, hitPeak > 0.4 ? hitPeak * 0.4 : hitPeak * 0.08);
      impactCooldown = hitPeak > 0.62 ? 0.22 : hitPeak > 0.28 ? 0.12 : 0.08;
    }
    crashArmed = player.crashPulse;
    if (player.boosting && !reduced) shake = Math.max(shake, 0.035);

    const q = store.quality;
    applySceneryQuality(bundle, q, forceDressingVisibleForQa);
    const lamp = q === "low" ? 0 : q === "high" ? 6.2 : 3.3;
    for (let i = 0; i < sim.cars.length; i++) {
      const car = sim.cars[i]!;
      const view = bundle.cars[i];
      if (!view) continue;
      view.root.visible = soloCarIndex === null || i === soloCarIndex;
      view.headLight.intensity = lamp;
      view.headLight.visible = lamp > 0;
      const vis = shown[i];
      const pitch = car.airborne ? clamp(car.vy / 30, -0.35, 0.45) : 0;
      syncCar(view, car, pitch, vis);
      const slide = Math.max(Math.abs(car.latVel), Math.abs(car.slipAngle) * 16);
      const vx = vis?.x ?? car.x;
      const vy = vis?.y ?? car.y;
      const vz = vis?.z ?? car.z;
      const vyaw = vis?.yaw ?? car.yaw;
      if (slide > 2.6 && (sim.phase === "racing" || sim.phase === "finishing")) {
        const rx = Math.cos(vyaw);
        const rz = -Math.sin(vyaw);
        if (slide > 9) bundle.sparks.spawn(vx - rx * 0.9, vy, vz - rz * 0.9, -car.vx, -car.vz);
        if (q !== "low") {
          const last = skidAt[i];
          if (last && Math.hypot(vx - last.x, vz - last.z) > 1.2) {
            last.x = vx;
            last.z = vz;
            const sfx = -Math.sin(vyaw);
            const sfz = -Math.cos(vyaw);
            const leftX = vx - sfx * 1.2 - rx * 0.82;
            const leftZ = vz - sfz * 1.2 - rz * 0.82;
            const rightX = vx - sfx * 1.2 + rx * 0.82;
            const rightZ = vz - sfz * 1.2 + rz * 0.82;
            bundle.skids.drop(leftX, vy, leftZ, vyaw);
            bundle.skids.drop(rightX, vy, rightZ, vyaw);
            bundle.smoke.puff(leftX, vy, leftZ, -car.vx, -car.vz);
            bundle.smoke.puff(rightX, vy, rightZ, -car.vx, -car.vz);
          }
        }
      }
      const prevHit = lastPulse[i] ?? 0;
      if (car.crashPulse > 0.34 && car.crashPulse > prevHit + 0.08) {
        bundle.flashes.burst(vx, vy, vz, car.crashPulse);
        bundle.sparks.spawn(vx, vy + 0.4, vz, -car.vx * 0.15, -car.vz * 0.15);
      }
      lastPulse[i] = car.crashPulse;
    }
    bundle.sparks.update(frameDt);
    bundle.smoke.update(frameDt);
    bundle.flashes.update(frameDt);

    const view = shown[0];
    const px = view?.x ?? player.x;
    const py = view?.y ?? player.y;
    const pz = view?.z ?? player.z;
    const pyaw = view?.yaw ?? player.yaw;
    const fx = -Math.sin(pyaw);
    const fz = -Math.cos(pyaw);
    const speed = Math.abs(player.forwardSpeed);
    let desiredX: number;
    let desiredY: number;
    let desiredZ: number;
    let targetLookX: number;
    let targetLookY: number;
    let targetLookZ: number;
    let fov = 58;

    if (sim.phase === "menu") {
      orbit += frameDt * (reduced ? 0 : 0.22);
      desiredX = px + Math.sin(orbit) * 16;
      desiredZ = pz + Math.cos(orbit) * 16;
      desiredY = py + 5.2;
      targetLookX = px;
      targetLookY = py + 1;
      targetLookZ = pz;
    } else {
      const accelN = clamp(player.longAccel / 12, -1, 1);
      const latN = clamp(player.latAccel / 14, -1, 1);
      const boostN = player.boostBlend;
      const slideN = clamp(Math.abs(player.slipAngle) / 0.4, 0, 1);
      const brakeN = clamp(player.brakeVisual, 0, 1);
      driveBlend = nextDriveBlend(driveBlend, sim.phase, speed, frameDt);
      const pose = chasePose({ blend: driveBlend, speed, accelN, brakeN, boostN, slideN });
      const dist = pose.distance;
      const height = pose.height;
      const rx = Math.cos(pyaw);
      const rz = -Math.sin(pyaw);
      desiredX = px - fx * dist + rx * latN * 0.42;
      desiredZ = pz - fz * dist + rz * latN * 0.42;
      desiredY = py + height;
      // Keep the camera on the inside of the barriers when the player rides an
      // edge. Looking up the course at the same arc as the trailing camera
      // makes this correction follow bends and elevation changes smoothly.
      const cameraSample = sampleAt(courseOf(sim), player.arc - dist);
      const cameraLat =
        (desiredX - cameraSample.x) * cameraSample.rx +
        (desiredZ - cameraSample.z) * cameraSample.rz;
      const safeLat = clamp(
        cameraLat,
        -cameraSample.width * 0.5 + CHASE_CAMERA_BARRIER_MARGIN,
        cameraSample.width * 0.5 - CHASE_CAMERA_BARRIER_MARGIN,
      );
      desiredX += (safeLat - cameraLat) * cameraSample.rx;
      desiredZ += (safeLat - cameraLat) * cameraSample.rz;
      desiredY = Math.max(desiredY, cameraSample.y + 1.72);
      const ahead = pose.lookAhead;
      targetLookX = px + fx * ahead + rx * latN * 0.7;
      targetLookY = py + pose.lookHeight;
      targetLookZ = pz + fz * ahead + rz * latN * 0.7;
      fov = pose.fov;
      if (!reduced) {
        shake = Math.max(
          shake,
          Math.abs(accelN) * PRESENT.camAccelShake + boostN * PRESENT.camBoostShake + slideN * 0.01,
        );
      }
    }

    const k = 1 - Math.exp(-frameDt * (sim.phase === "menu" ? 2.2 : 4.4));
    camX += (desiredX - camX) * k;
    camY += (desiredY - camY) * k;
    camZ += (desiredZ - camZ) * k;
    lookX += (targetLookX - lookX) * k;
    lookY += (targetLookY - lookY) * k;
    lookZ += (targetLookZ - lookZ) * k;
    shake *= Math.exp(-frameDt * 6);

    if (inspect) {
      // QA camera: hold a fixed orbit around one car (dev harness only).
      const idx = clamp(Math.trunc(inspect.car ?? 0), 0, sim.cars.length - 1);
      const pose = shown[idx] ?? shown[0]!;
      const a = pose.yaw + (inspect.angle ?? Math.PI);
      const d = inspect.dist ?? 9;
      camera.up.set(0, 1, 0);
      camera.position.set(
        pose.x - Math.sin(a) * d,
        pose.y + (inspect.height ?? 2.2),
        pose.z - Math.cos(a) * d,
      );
      const focus = new THREE.Vector3(
        inspect.focusX ?? 0,
        inspect.look ?? 0.55,
        inspect.focusZ ?? 0,
      );
      bundle.cars[idx]?.root.localToWorld(focus);
      camera.lookAt(focus);
      const wantFov = inspect.fov ?? 46;
      if (Math.abs(camera.fov - wantFov) > 0.05) {
        camera.fov = wantFov;
        camera.updateProjectionMatrix();
      }
    } else {
      camera.position.set(
        camX + Math.sin(now * 23) * shake,
        camY + Math.cos(now * 19) * shake * 0.55,
        camZ,
      );
      const tilt =
        sim.phase === "menu" || reduced
          ? 0
          : player.steerVisual * -0.02 + clamp(player.latAccel / 14, -1, 1) * -0.08;
      fwd.set(fx, 0, fz);
      if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, -1);
      camera.up.set(0, 1, 0);
      camera.up.applyAxisAngle(fwd.normalize(), tilt);
      camera.lookAt(lookX, lookY, lookZ);
      if (Math.abs(camera.fov - fov) > 0.05) {
        camera.fov += (fov - camera.fov) * Math.min(1, frameDt * 4);
        camera.updateProjectionMatrix();
      }
    }

    // Keep the shadow camera tight around the player so one 1024/2048 map
    // covers the car and the tarmac it sits on.
    const sun = bundle.scene.userData.sun as THREE.DirectionalLight | undefined;
    if (sun && sun.castShadow) {
      const focus = shown[0] ?? player;
      sun.position.set(focus.x + 60, focus.y + 92, focus.z + 22);
      sun.target.position.set(focus.x, focus.y, focus.z);
      sun.target.updateMatrixWorld();
    }

    const showMenu = sim.phase === "menu" && showroom != null;
    if (showMenu && showroom) {
      showroom.update({
        dt: frameDt,
        screen: store.screen,
        vehicleId: store.selectedVehicle,
        quality: q,
        reduced,
      });
    }
    const viewScene = showMenu && showroom ? showroom.scene : bundle.scene;
    const viewCamera = showMenu && showroom ? showroom.camera : camera;
    renderPass.scene = viewScene;
    renderPass.camera = viewCamera;
    renderer.info.reset();
    if (q !== "high") renderer.render(viewScene, viewCamera);
    else composer.render();

    hudAcc += frameDt;
    if (hudAcc > 0.05) {
      hudAcc = 0;
      pushHud(false);
    }
    if (minimap) {
      const ctx = minimap.getContext("2d");
      if (ctx) drawMinimap(ctx, courseOf(sim), sim.cars, minimap.width, minimap.height, shown);
    }
  };

  showroom = createShowroom(renderer);
  applyQuality();
  pushHud(true);
  raf = requestAnimationFrame(loop);

  return () => {
    dead = true;
    cancelAnimationFrame(raf);
    setTestKeys([]);
    if (import.meta.env.DEV) {
      delete window.__controlsTest;
    }
    detachKeys();
    clock.disconnect();
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
    window.removeEventListener("resize", onResize);
    ro.disconnect();
    disposeBundle(raceBundle);
    disposeBundle(padBundle);
    raceEnv.dispose();
    padEnv.dispose();
    showroom?.dispose();
    compare?.dispose();
    composer.dispose();
    renderer.dispose();
  };
}
