import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds, getPartWorldMinY } from '../parts/partBounds';
import type { ChainLoop, MechanismAnalysis } from './mechanismGraph';
import type { RemoteControlLayout } from './remoteControl';

export type PreviewScenePreset = 'studio' | 'flat_arena' | 'sloped_site';
export type TerrainSurfaceType = 'sand' | 'asphalt' | 'grass' | 'concrete' | 'dirt';
export type PreviewAtmospherePreset = 'day' | 'golden' | 'overcast';

export interface PreviewEnvironmentConfig {
  preset: PreviewScenePreset;
  surfaceType: TerrainSurfaceType;
  groundColor: string;
  cameraFollow: boolean;
  atmosphere: PreviewAtmospherePreset;
}

export interface TerrainSurfacePreset {
  type: TerrainSurfaceType;
  label: string;
  hex: string;
  roughness: number;
  bumpScale: number;
  tileSize: number;
}

export interface AtmosphereSpec {
  label: string;
  sunPosition: Vec3;
  sunColor: string;
  sunIntensity: number;
  skyTopColor: string;
  skyHorizonColor: string;
  groundBounceColor: string;
  fogColor: string;
  fogNear: number;
  fogFar: number;
  cloudColor: string;
  cloudCoverage: number;
  hemiIntensity: number;
  ambientIntensity: number;
}

export interface VehiclePose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
}

export interface VehicleFootprint {
  centerX: number;
  centerZ: number;
  baseY: number;
  halfWidth: number;
  halfLength: number;
  forwardAxis: 'x' | 'z';
  forwardSign: 1 | -1;
  trackWidth: number;
  wheelbase: number;
  arenaHalfExtent: number;
  wheelRadius: number;
  wheelChannelId?: string;
  wheelPushPerRad?: [number, number];
  steeringChannelId?: string;
  steeringMaxRad: number;
}

export const TERRAIN_SURFACE_PRESETS: TerrainSurfacePreset[] = [
  { type: 'sand', label: 'Nisip', hex: '#cbb086', roughness: 0.9, bumpScale: 0.28, tileSize: 14 },
  { type: 'asphalt', label: 'Asfalt', hex: '#474d57', roughness: 0.84, bumpScale: 0.16, tileSize: 12 },
  { type: 'grass', label: 'Iarbă', hex: '#5b8249', roughness: 0.92, bumpScale: 0.22, tileSize: 14 },
  { type: 'concrete', label: 'Beton', hex: '#9499a0', roughness: 0.86, bumpScale: 0.14, tileSize: 16 },
  { type: 'dirt', label: 'Pământ', hex: '#8f6544', roughness: 0.94, bumpScale: 0.3, tileSize: 13 },
];

export const TERRAIN_COLOR_SWATCHES: Array<{ label: string; hex: string }> =
  TERRAIN_SURFACE_PRESETS.map((p) => ({ label: p.label, hex: p.hex }));

export const ATMOSPHERE_PRESETS: Record<PreviewAtmospherePreset, AtmosphereSpec> = {
  day: {
    label: 'Zi',
    sunPosition: [42, 34, 28],
    sunColor: '#fff7e6',
    sunIntensity: 1.85,
    skyTopColor: '#2d76c4',
    skyHorizonColor: '#cbe4f5',
    groundBounceColor: '#9db1be',
    fogColor: '#cbe4f5',
    fogNear: 85,
    fogFar: 240,
    cloudColor: '#ffffff',
    cloudCoverage: 0.42,
    hemiIntensity: 0.72,
    ambientIntensity: 0.32,
  },
  golden: {
    label: 'Apus',
    sunPosition: [52, 13, -24],
    sunColor: '#ffc88a',
    sunIntensity: 1.95,
    skyTopColor: '#375888',
    skyHorizonColor: '#efc196',
    groundBounceColor: '#8d6c58',
    fogColor: '#efc196',
    fogNear: 80,
    fogFar: 225,
    cloudColor: '#ffe0bd',
    cloudCoverage: 0.46,
    hemiIntensity: 0.65,
    ambientIntensity: 0.28,
  },
  overcast: {
    label: 'Înnorat',
    sunPosition: [25, 42, 22],
    sunColor: '#f1f5f9',
    sunIntensity: 1.15,
    skyTopColor: '#8ea5bd',
    skyHorizonColor: '#d4dfe9',
    groundBounceColor: '#8e97a0',
    fogColor: '#d4dfe9',
    fogNear: 75,
    fogFar: 215,
    cloudColor: '#f1f5f9',
    cloudCoverage: 0.72,
    hemiIntensity: 0.88,
    ambientIntensity: 0.44,
  },
};

export const ZERO_VEHICLE_POSE: VehiclePose = {
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  roll: 0,
};

const UP = new THREE.Vector3(0, 1, 0);
const MAX_TILT_RAD = (35 * Math.PI) / 180;

function smoothstep(edge0: number, edge1: number, v: number): number {
  const t = Math.max(0, Math.min(1, (v - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Smooth C² heightfield (in studs above base groundY) for preview driving scenes.
 * Keeps a level spawn pad around the origin so every loaded model rests flush at spawn.
 */
export function sampleTerrainHeight(
  preset: PreviewScenePreset,
  wx: number,
  wz: number
): number {
  if (preset !== 'sloped_site') return 0;
  const r = Math.hypot(wx, wz);
  const blend = smoothstep(14, 24, r);
  if (blend <= 0) return 0;
  const frontHill = 5.4 * Math.exp(-(wx * wx) / 480 - ((wz - 44) * (wz - 44)) / 360);
  const mainHill = 5.8 * Math.exp(-(wx * wx) / 480 - ((wz + 44) * (wz + 44)) / 360);
  const rearSlope = 4.2 * Math.exp(-((wx + 24) * (wx + 24)) / 340 - ((wz - 40) * (wz - 40)) / 340);
  const rightMound = 3.8 * Math.exp(-((wx - 40) * (wx - 40)) / 320 - ((wz - 8) * (wz - 8)) / 420);
  const leftQuarry = -2.2 * Math.exp(-((wx + 38) * (wx + 38)) / 320 - ((wz + 10) * (wz + 10)) / 360);
  const gentleRoll = 0.65 * Math.sin(wx * 0.085) * Math.cos(wz * 0.085);
  const outerBlend = smoothstep(140, 220, r);
  const horizonRidges =
    outerBlend *
    (5.5 + 4.0 * Math.sin(wx * 0.045) * Math.cos(wz * 0.045) + 2.5 * Math.cos((wx + wz) * 0.032));
  return blend * (frontHill + mainHill + rearSlope + rightMound + leftQuarry + gentleRoll) + horizonRidges;
}

/**
 * Exact no-slip chassis XZ push per +1 rad of `modeId` on a closed track/chain loop, matching
 * the Stage-5 ground-contact link motion in `kinematicSolver.ts` so bottom treads have zero slip.
 */
export function computeChainGroundPushPerRad(chain: ChainLoop, modeId: string): [number, number] {
  const n = chain.links.length;
  if (n < 2) return [0, 0];

  const driverEntry = (chain.drivers ?? []).find((d) => d.modeId === modeId);
  const driverRatio = driverEntry
    ? driverEntry.ratio
    : chain.modeId === modeId
      ? chain.driverRatio
      : 0;
  if (Math.abs(driverRatio) < 1e-9) return [0, 0];

  const travelPerRad = driverRatio * chain.pitchRadius * chain.directionSign;

  let minY = Infinity;
  for (const l of chain.links) {
    if (l.position[1] < minY) minY = l.position[1];
  }

  let sx = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    const cur = chain.links[i];
    const nxt = chain.links[(i + 1) % n];
    if (cur.position[1] <= minY + 0.55 && nxt.position[1] <= minY + 0.55) {
      const dx = nxt.position[0] - cur.position[0];
      const dz = nxt.position[2] - cur.position[2];
      const len = Math.hypot(dx, dz);
      if (len > 1e-4) {
        sx += dx / len;
        sz += dz / len;
      }
    }
  }

  if (Math.hypot(sx, sz) < 1e-4) {
    for (let i = 0; i < n; i++) {
      const cur = chain.links[i];
      if (cur.position[1] <= minY + 0.55) {
        const nxt = chain.links[(i + 1) % n];
        const dx = nxt.position[0] - cur.position[0];
        const dz = nxt.position[2] - cur.position[2];
        const len = Math.hypot(dx, dz);
        if (len > 1e-4) {
          sx += dx / len;
          sz += dz / len;
        }
      }
    }
  }

  const totalLen = Math.hypot(sx, sz);
  if (totalLen < 1e-6) return [0, 0];
  const tx = sx / totalLen;
  const tz = sz / totalLen;
  return [-travelPerRad * tx, -travelPerRad * tz];
}

/**
 * Infers the vehicle front heading sign (`+1` or `-1`) along `axis` generically from either an
 * offset steering front axle or whole-model structural overhang (boom/bucket/front weight).
 */
export function inferForwardSignAlongAxis(
  parts: PartInstance[],
  centerX: number,
  centerZ: number,
  axis: 'x' | 'z',
  steeringCentroid?: [number, number]
): 1 | -1 {
  const centerA = axis === 'x' ? centerX : centerZ;
  if (steeringCentroid) {
    const steerA = axis === 'x' ? steeringCentroid[0] : steeringCentroid[1];
    if (Math.abs(steerA - centerA) > 0.8) {
      return steerA > centerA ? 1 : -1;
    }
  }

  let minA = Infinity;
  let maxA = -Infinity;
  const idx = axis === 'x' ? 0 : 2;
  for (const p of parts) {
    const v = p.position[idx];
    if (v < minA) minA = v;
    if (v > maxA) maxA = v;
  }
  if (Number.isFinite(minA) && Number.isFinite(maxA)) {
    const bboxMid = 0.5 * (minA + maxA);
    if (Math.abs(bboxMid - centerA) > 1.2) {
      return bboxMid > centerA ? 1 : -1;
    }
  }
  return 1;
}

/**
 * Height of the model's lowest point, from the mesh vertices of the parts near the bottom
 * (a rotated part's bounding box reaches lower than the part itself). 0 for an empty model.
 */
export function computeModelFloorY(parts: PartInstance[]): number {
  let boxMin = Infinity;
  const boxes = parts.map((p) => {
    const y = getPartWorldBounds(p, getPartDefinition(p.partId)).min.y;
    if (y < boxMin) boxMin = y;
    return y;
  });
  let minY = Infinity;
  parts.forEach((p, i) => {
    // The exact bottom is never below the box bottom, so far-up parts cannot be the lowest
    if (boxes[i] >= minY) return;
    const y = getPartWorldMinY(p, getPartDefinition(p.partId));
    if (y < minY) minY = y;
  });
  return Number.isFinite(minY) ? minY : Number.isFinite(boxMin) ? boxMin : 0;
}

/**
 * Infers ground-contact footprint, heading axis, track width / wheelbase, and locomotion channels
 * purely from part bounds, detected tread chain loops, and mechanism topology.
 */
export function computeVehicleFootprint(
  parts: PartInstance[],
  layout: RemoteControlLayout | null,
  analysis: MechanismAnalysis
): VehicleFootprint | null {
  if (parts.length === 0) return null;

  const boundsList = parts.map((p) => ({ p, b: getPartWorldBounds(p, getPartDefinition(p.partId)) }));
  const baseY = computeModelFloorY(parts);

  // Prefer ground-touching / undercarriage parts so wide elevated booms don't skew contact points
  const groundParts = boundsList.filter(({ b }) => b.min.y <= baseY + 3.2);
  const contactSource = groundParts.length >= 2 ? groundParts : boundsList;

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const { b } of contactSource) {
    if (b.min.x < minX) minX = b.min.x;
    if (b.max.x > maxX) maxX = b.max.x;
    if (b.min.z < minZ) minZ = b.min.z;
    if (b.max.z > maxZ) maxZ = b.max.z;
  }

  const centerX = Number.isFinite(minX) ? (minX + maxX) * 0.5 : 0;
  const centerZ = Number.isFinite(minZ) ? (minZ + maxZ) * 0.5 : 0;
  const halfWidthRaw = Number.isFinite(minX) ? Math.max(2.5, (maxX - minX) * 0.5) : 4;
  const halfLengthRaw = Number.isFinite(minZ) ? Math.max(3.0, (maxZ - minZ) * 0.5) : 5;

  let forwardAxis: 'x' | 'z' = 'z';
  let forwardSign: 1 | -1 = 1;
  let trackWidth = halfWidthRaw * 1.4;
  let halfWidth = halfWidthRaw;
  let halfLength = halfLengthRaw;

  const chainByMode = new Map<string, ChainLoop>();
  for (const cl of analysis.chainLoops ?? []) {
    chainByMode.set(cl.modeId, cl);
    for (const d of cl.drivers ?? []) chainByMode.set(d.modeId, cl);
  }

  if (layout?.pairedTreads) {
    const leftCl = chainByMode.get(layout.pairedTreads.leftModeId);
    const rightCl = chainByMode.get(layout.pairedTreads.rightModeId);
    if (leftCl && rightCl && leftCl.links.length > 0 && rightCl.links.length > 0) {
      const centroidOf = (cl: ChainLoop) => {
        let sx = 0;
        let sz = 0;
        for (const l of cl.links) {
          sx += l.position[0];
          sz += l.position[2];
        }
        return [sx / cl.links.length, sz / cl.links.length] as const;
      };
      const [lx, lz] = centroidOf(leftCl);
      const [rx, rz] = centroidOf(rightCl);
      const sepX = Math.abs(rx - lx);
      const sepZ = Math.abs(rz - lz);
      trackWidth = Math.max(3.5, Math.hypot(rx - lx, rz - lz));
      if (sepZ > sepX) {
        forwardAxis = 'x';
        forwardSign = inferForwardSignAlongAxis(parts, centerX, centerZ, 'x');
        halfWidth = sepZ * 0.5;
        halfLength = halfWidthRaw;
      } else {
        forwardAxis = 'z';
        forwardSign = inferForwardSignAlongAxis(parts, centerX, centerZ, 'z');
        halfWidth = sepX * 0.5;
        halfLength = halfLengthRaw;
      }
    }
  } else if (halfWidthRaw > halfLengthRaw * 1.35) {
    forwardAxis = 'x';
    forwardSign = inferForwardSignAlongAxis(parts, centerX, centerZ, 'x');
    halfWidth = halfLengthRaw;
    halfLength = halfWidthRaw;
    trackWidth = halfLengthRaw * 1.4;
  } else {
    forwardSign = inferForwardSignAlongAxis(parts, centerX, centerZ, 'z');
  }

  // Detect optional wheeled locomotion & steering channels (for wheeled vehicles without treads)
  let wheelChannelId: string | undefined;
  let wheelPushPerRad: [number, number] | undefined;
  let steeringChannelId: string | undefined;
  let wheelRadius = 1.75;
  if (layout && !layout.pairedTreads) {
    const allModes = analysis.assemblies.flatMap((a) => a.modes ?? []);
    const wheelCh = layout.channels.find((c) => {
      if (c.role === 'turntable' || c.role === 'steering') return false;
      const mode = allModes.find((m) => m.id === c.modeId);
      if (!mode) return false;
      return mode.members.some((mem) => {
        const name = parts.find((p) => p.id === mem.partId)?.name ?? '';
        return /wheel|tire|tyre|rim/i.test(name) && mem.mode === 'rotate';
      });
    });
    if (wheelCh) {
      wheelChannelId = wheelCh.modeId;
      const mode = allModes.find((m) => m.id === wheelCh.modeId);
      const wheelMem = mode?.members.find((mem) => {
        const name = parts.find((p) => p.id === mem.partId)?.name ?? '';
        return /wheel|tire|tyre|rim/i.test(name) && mem.mode === 'rotate';
      });
      if (wheelMem) {
        const wb = boundsList.find((x) => x.p.id === wheelMem.partId)?.b;
        if (wb) wheelRadius = Math.max(0.8, (wb.max.y - wb.min.y) * 0.5);
        const axLen = Math.hypot(wheelMem.axis[0], wheelMem.axis[1], wheelMem.axis[2]) || 1;
        const wx = (wheelMem.axis[0] / axLen) * wheelMem.ratio;
        const wz = (wheelMem.axis[2] / axLen) * wheelMem.ratio;
        wheelPushPerRad = [-wheelRadius * wz, wheelRadius * wx];
      }
    }
    const steerCh = layout.channels.find((c) => c.role === 'steering');
    if (steerCh) {
      steeringChannelId = steerCh.modeId;
      const sMode = allModes.find((m) => m.id === steerCh.modeId);
      if (sMode && sMode.members.length > 0) {
        let sx = 0;
        let sz = 0;
        let cnt = 0;
        for (const sm of sMode.members) {
          const sp = parts.find((p) => p.id === sm.partId);
          if (sp) {
            sx += sp.position[0];
            sz += sp.position[2];
            cnt++;
          }
        }
        if (cnt > 0) {
          forwardSign = inferForwardSignAlongAxis(parts, centerX, centerZ, forwardAxis, [
            sx / cnt,
            sz / cnt,
          ]);
        }
      }
    }
  }

  return {
    centerX,
    centerZ,
    baseY,
    halfWidth: Math.max(2.0, halfWidth),
    halfLength: Math.max(2.5, halfLength),
    forwardAxis,
    forwardSign,
    trackWidth: Math.max(3.5, trackWidth),
    wheelbase: Math.max(4.0, halfLength * 1.5),
    arenaHalfExtent: 120,
    wheelRadius,
    ...(wheelChannelId ? { wheelChannelId } : {}),
    ...(wheelPushPerRad ? { wheelPushPerRad } : {}),
    ...(steeringChannelId ? { steeringChannelId } : {}),
    steeringMaxRad: (32 * Math.PI) / 180,
  };
}

function forwardRestVec(fp: VehicleFootprint): THREE.Vector3 {
  return fp.forwardAxis === 'z'
    ? new THREE.Vector3(0, 0, fp.forwardSign)
    : new THREE.Vector3(fp.forwardSign, 0, 0);
}

/**
 * Evaluates terrain support height, pitch, and roll at (x, z, yaw) from the 4 ground-contact
 * footprint corners so tracks and wheels conform naturally to sloped ground.
 */
export function computeTerrainContactPose(
  preset: PreviewScenePreset,
  x: number,
  z: number,
  yaw: number,
  footprint: VehicleFootprint
): VehiclePose {
  if (preset !== 'sloped_site') {
    return { x, y: 0, z, yaw, pitch: 0, roll: 0 };
  }
  const wx = footprint.centerX + x;
  const wz = footprint.centerZ + z;
  const qYaw = new THREE.Quaternion().setFromAxisAngle(UP, yaw);
  const fwd = forwardRestVec(footprint).applyQuaternion(qYaw).normalize();
  const right = new THREE.Vector3().crossVectors(fwd, UP).normalize();
  const hw = Math.max(1.8, footprint.halfWidth * 0.85);
  const hl = Math.max(2.2, footprint.halfLength * 0.85);

  const hFL = sampleTerrainHeight(preset, wx + fwd.x * hl - right.x * hw, wz + fwd.z * hl - right.z * hw);
  const hFR = sampleTerrainHeight(preset, wx + fwd.x * hl + right.x * hw, wz + fwd.z * hl + right.z * hw);
  const hRL = sampleTerrainHeight(preset, wx - fwd.x * hl - right.x * hw, wz - fwd.z * hl - right.z * hw);
  const hRR = sampleTerrainHeight(preset, wx - fwd.x * hl + right.x * hw, wz - fwd.z * hl + right.z * hw);
  const hC = sampleTerrainHeight(preset, wx, wz);

  const hAvg = 0.25 * (hFL + hFR + hRL + hRR);
  const y = Math.max(hAvg, 0.5 * (hC + hAvg));
  const dhFwd = 0.5 * (hFL + hFR) - 0.5 * (hRL + hRR);
  const dhRight = 0.5 * (hFR + hRR) - 0.5 * (hFL + hRL);
  const pitch = Math.max(-MAX_TILT_RAD, Math.min(MAX_TILT_RAD, Math.atan2(dhFwd, 2 * hl)));
  const roll = Math.max(-MAX_TILT_RAD, Math.min(MAX_TILT_RAD, Math.atan2(dhRight, 2 * hw)));
  return { x, y, z, yaw, pitch, roll };
}

/**
 * Integrates incremental kinematic channel deltas into planar locomotion & 3D terrain attitude.
 */
export function integrateVehicleMotion(
  pose: VehiclePose,
  prevValues: Record<string, number>,
  nextValues: Record<string, number>,
  layout: RemoteControlLayout,
  analysis: MechanismAnalysis,
  footprint: VehicleFootprint,
  preset: PreviewScenePreset
): VehiclePose | null {
  let localDx = 0;
  let localDz = 0;
  let dYaw = 0;

  if (layout.pairedTreads) {
    const pt = layout.pairedTreads;
    const dL = (nextValues[pt.leftModeId] ?? 0) - (prevValues[pt.leftModeId] ?? 0);
    const dR = (nextValues[pt.rightModeId] ?? 0) - (prevValues[pt.rightModeId] ?? 0);
    if (Math.abs(dL) < 1e-8 && Math.abs(dR) < 1e-8) return null;

    const chainByMode = new Map<string, ChainLoop>();
    for (const cl of analysis.chainLoops ?? []) {
      chainByMode.set(cl.modeId, cl);
      for (const d of cl.drivers ?? []) chainByMode.set(d.modeId, cl);
    }
    const clL = chainByMode.get(pt.leftModeId);
    const clR = chainByMode.get(pt.rightModeId);
    const pL = clL ? computeChainGroundPushPerRad(clL, pt.leftModeId) : ([0, 0] as [number, number]);
    const pR = clR ? computeChainGroundPushPerRad(clR, pt.rightModeId) : ([0, 0] as [number, number]);

    const vLx = pL[0] * dL;
    const vLz = pL[1] * dL;
    const vRx = pR[0] * dR;
    const vRz = pR[1] * dR;

    localDx = 0.5 * (vLx + vRx);
    localDz = 0.5 * (vLz + vRz);

    if (clL && clR && clL.links.length > 0 && clR.links.length > 0) {
      let lx = 0;
      let lz = 0;
      for (const l of clL.links) {
        lx += l.position[0];
        lz += l.position[2];
      }
      lx /= clL.links.length;
      lz /= clL.links.length;

      let rx = 0;
      let rz = 0;
      for (const l of clR.links) {
        rx += l.position[0];
        rz += l.position[2];
      }
      rx /= clR.links.length;
      rz /= clR.links.length;

      const sepDx = rx - lx;
      const sepDz = rz - lz;
      const sepLenSq = sepDx * sepDx + sepDz * sepDz;
      dYaw = sepLenSq > 1e-4 ? (sepDz * (vRx - vLx) - sepDx * (vRz - vLz)) / sepLenSq : 0;
    } else {
      const fwdRest = forwardRestVec(footprint);
      const sL = dL * pt.leftSign;
      const sR = dR * pt.rightSign;
      const ds = 0.5 * (sL + sR);
      localDx = fwdRest.x * ds;
      localDz = fwdRest.z * ds;
      dYaw = (sR - sL) / footprint.trackWidth;
    }
  } else if (footprint.wheelChannelId) {
    const dWheel =
      (nextValues[footprint.wheelChannelId] ?? 0) - (prevValues[footprint.wheelChannelId] ?? 0);
    if (Math.abs(dWheel) < 1e-8) return null;
    const fwdRest = forwardRestVec(footprint);
    let ds: number;
    if (footprint.wheelPushPerRad) {
      localDx = footprint.wheelPushPerRad[0] * dWheel;
      localDz = footprint.wheelPushPerRad[1] * dWheel;
      ds = localDx * fwdRest.x + localDz * fwdRest.z;
    } else {
      ds = dWheel * footprint.wheelRadius;
      localDx = fwdRest.x * ds;
      localDz = fwdRest.z * ds;
    }
    if (footprint.steeringChannelId) {
      const steerRaw = nextValues[footprint.steeringChannelId] ?? 0;
      const steerAngle = Math.max(-footprint.steeringMaxRad, Math.min(footprint.steeringMaxRad, steerRaw * 0.45));
      dYaw = (ds / footprint.wheelbase) * Math.tan(steerAngle);
    }
  } else {
    return null;
  }

  const midYaw = pose.yaw + dYaw * 0.5;
  const cosY = Math.cos(midYaw);
  const sinY = Math.sin(midYaw);
  const worldDx = localDx * cosY + localDz * sinY;
  const worldDz = -localDx * sinY + localDz * cosY;

  const limit = Math.max(12, footprint.arenaHalfExtent - 4);
  const nextX = Math.max(-limit - footprint.centerX, Math.min(limit - footprint.centerX, pose.x + worldDx));
  const nextZ = Math.max(-limit - footprint.centerZ, Math.min(limit - footprint.centerZ, pose.z + worldDz));
  const nextYaw = pose.yaw + dYaw;

  return computeTerrainContactPose(preset, nextX, nextZ, nextYaw, footprint);
}

/**
 * Converts a VehiclePose into an exact THREE.Group transform pivoting around the ground
 * contact center (centerX, baseY, centerZ) so pitch and roll stay aligned with world Y.
 */
export function computeVehicleGroupTransform(
  pose: VehiclePose,
  footprint: VehicleFootprint
): { position: Vec3; quaternion: Quat } {
  const fwdRest = forwardRestVec(footprint);
  const rightRest = new THREE.Vector3().crossVectors(fwdRest, UP).normalize();
  const mRest = new THREE.Matrix4().makeBasis(rightRest, UP, fwdRest.clone().negate());

  const qYaw = new THREE.Quaternion().setFromAxisAngle(UP, pose.yaw);
  const fwd0 = fwdRest.clone().applyQuaternion(qYaw).normalize();
  const right0 = rightRest.clone().applyQuaternion(qYaw).normalize();

  const fwd1 = fwd0
    .clone()
    .multiplyScalar(Math.cos(pose.pitch))
    .addScaledVector(UP, Math.sin(pose.pitch))
    .normalize();
  const rightRaw = right0
    .clone()
    .multiplyScalar(Math.cos(pose.roll))
    .addScaledVector(UP, Math.sin(pose.roll))
    .normalize();
  const up1 = new THREE.Vector3().crossVectors(rightRaw, fwd1).normalize();
  const right1 = new THREE.Vector3().crossVectors(fwd1, up1).normalize();

  const mTarget = new THREE.Matrix4().makeBasis(right1, up1, fwd1.clone().negate());
  const mDelta = mTarget.multiply(mRest.transpose());
  const q = new THREE.Quaternion().setFromRotationMatrix(mDelta).normalize();

  const pivot = new THREE.Vector3(footprint.centerX, footprint.baseY, footprint.centerZ);
  const rotatedPivot = pivot.clone().applyQuaternion(q);
  return {
    position: [
      pivot.x + pose.x - rotatedPivot.x,
      pivot.y + pose.y - rotatedPivot.y,
      pivot.z + pose.z - rotatedPivot.z,
    ],
    quaternion: [q.x, q.y, q.z, q.w],
  };
}

/** Vertical offset and tilt (about the footprint's forward / right axes) that rest a model on flat ground. */
export interface GroundSettle {
  dy: number;
  pitch: number;
  roll: number;
}

export const ZERO_GROUND_SETTLE: GroundSettle = { dy: 0, pitch: 0, roll: 0 };

/** Lowest support points kept for the resting-plane search (O(n^4) brute force). */
const MAX_SETTLE_POINTS = 24;
/** Support points closer than this in plan view are merged (keeping the lower one). */
const SETTLE_CELL = 1.5;
/** Only parts whose bottom is this close to the lowest one can touch the ground. */
const SETTLE_BAND = 3;

/**
 * Gravity rest on a flat floor: finds the plane under the model on which it would come to rest
 * (the lower supporting plane right below its centre of mass, through three contact points such
 * as the wheels), then the pitch / roll / height that lay that plane on the floor at `baseY`.
 *
 * Contact points sit under the centre of each part's world bounds, at the height of its lowest mesh vertex
 * (a rotated bounding box would dip as a tyre spins and make the model hop).
 * When the centre of mass lies outside every support triangle the model only lifts, without tilting.
 */
export function computeGroundSettle(parts: PartInstance[], footprint: VehicleFootprint): GroundSettle {
  if (parts.length === 0) return { ...ZERO_GROUND_SETTLE };
  const bottoms: Array<{ x: number; y: number; z: number; part: PartInstance }> = [];
  let mass = 0;
  let comX = 0;
  let comZ = 0;
  let minY = Infinity;
  for (const p of parts) {
    const b = getPartWorldBounds(p, getPartDefinition(p.partId));
    const cx = 0.5 * (b.min.x + b.max.x);
    const cz = 0.5 * (b.min.z + b.max.z);
    const w = Math.max(0.05, (b.max.x - b.min.x) * (b.max.y - b.min.y) * (b.max.z - b.min.z));
    mass += w;
    comX += cx * w;
    comZ += cz * w;
    // Exact lowest point: a spinning tyre's rotated bounding box would dip and make the model hop
    const bottom = b.min.y <= minY + SETTLE_BAND + 2 ? getPartWorldMinY(p, getPartDefinition(p.partId)) : b.min.y;
    bottoms.push({ x: cx, y: bottom, z: cz, part: p });
    if (bottom < minY) minY = bottom;
  }
  comX /= mass;
  comZ /= mass;

  const cells = new Map<string, (typeof bottoms)[number]>();
  for (const pt of bottoms) {
    if (pt.y > minY + SETTLE_BAND) continue;
    const key = `${Math.floor(pt.x / SETTLE_CELL)},${Math.floor(pt.z / SETTLE_CELL)}`;
    const prev = cells.get(key);
    if (!prev || pt.y < prev.y) cells.set(key, pt);
  }
  const pts = Array.from(cells.values())
    .sort((a, b) => a.y - b.y)
    .slice(0, MAX_SETTLE_POINTS);

  // Highest plane y = a x + b z + c at the centre of mass that stays under every contact point
  let best: { a: number; b: number; h: number } | null = null;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        const p0 = pts[i];
        const p1 = pts[j];
        const p2 = pts[k];
        const ux = p1.x - p0.x;
        const uz = p1.z - p0.z;
        const vx = p2.x - p0.x;
        const vz = p2.z - p0.z;
        const det = ux * vz - uz * vx;
        if (Math.abs(det) < 0.25) continue;
        // Barycentric test: the centre of mass must project inside the contact triangle
        const wx = comX - p0.x;
        const wz = comZ - p0.z;
        const s = (wx * vz - wz * vx) / det;
        const t = (ux * wz - uz * wx) / det;
        if (s < -1e-6 || t < -1e-6 || s + t > 1 + 1e-6) continue;
        const uy = p1.y - p0.y;
        const vy = p2.y - p0.y;
        const a = (uy * vz - vy * uz) / det;
        const b = (ux * vy - vx * uy) / det;
        const c = p0.y - a * p0.x - b * p0.z;
        let below = true;
        for (const q of pts) {
          if (a * q.x + b * q.z + c > q.y + 1e-4) {
            below = false;
            break;
          }
        }
        if (!below) continue;
        const h = a * comX + b * comZ + c;
        if (!best || h > best.h) best = { a, b, h };
      }
    }
  }

  const fwd = forwardRestVec(footprint);
  const right = new THREE.Vector3().crossVectors(fwd, UP).normalize();
  let pitch = 0;
  let roll = 0;
  if (best) {
    // Slope of the resting plane along the forward / right directions; tilt the model to level it
    const slopeFwd = best.a * fwd.x + best.b * fwd.z;
    const slopeRight = best.a * right.x + best.b * right.z;
    pitch = Math.max(-MAX_TILT_RAD, Math.min(MAX_TILT_RAD, -Math.atan(slopeFwd)));
    roll = Math.max(-MAX_TILT_RAD, Math.min(MAX_TILT_RAD, -Math.atan(slopeRight)));
  }

  // After tilting about the ground contact centre, drop the lowest contact onto the floor
  const tf = computeVehicleGroupTransform({ ...ZERO_VEHICLE_POSE, pitch, roll }, footprint);
  const q = new THREE.Quaternion(...tf.quaternion);
  const offset = new THREE.Vector3(...tf.position);
  let lowest = Infinity;
  const v = new THREE.Vector3();
  const pq = new THREE.Quaternion();
  for (const pt of pts) {
    // Exact lowest vertex of the tilted part (its lowest point shifts as the model tilts)
    v.set(...pt.part.position).applyQuaternion(q).add(offset);
    pq.set(...pt.part.quaternion).premultiply(q);
    const y = getPartWorldMinY(
      { position: [v.x, v.y, v.z], quaternion: [pq.x, pq.y, pq.z, pq.w], scale: pt.part.scale },
      getPartDefinition(pt.part.partId)
    );
    if (y < lowest) lowest = y;
  }
  const dy = Number.isFinite(lowest) ? footprint.baseY - lowest : 0;
  return { dy, pitch, roll };
}

/** Vehicle pose with a ground settle applied relative to the settle of the rest pose. */
export function composeSettledPose(
  pose: VehiclePose,
  settle: GroundSettle,
  restSettle: GroundSettle
): VehiclePose {
  return {
    ...pose,
    y: pose.y + settle.dy - restSettle.dy,
    pitch: pose.pitch + settle.pitch - restSettle.pitch,
    roll: pose.roll + settle.roll - restSettle.roll,
  };
}
