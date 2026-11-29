import * as THREE from 'three';
import type { TerrainSurfaceType } from './previewEnvironment';

export interface TerrainTextureSet {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  dispose: () => void;
}

interface SurfaceCanvasCache {
  mapCanvas: HTMLCanvasElement;
  bumpCanvas: HTMLCanvasElement;
  roughnessCanvas: HTMLCanvasElement;
}

const TEX_SIZE = 512;
const surfaceCanvasCache = new Map<TerrainSurfaceType, SurfaceCanvasCache>();

function hash2D(ix: number, iy: number, seed: number): number {
  let h = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967295;
}

function periodicNoise2D(u: number, v: number, px: number, py: number, seed: number): number {
  const gx = u * px;
  const gy = v * py;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const fx = gx - x0;
  const fy = gy - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const ix0 = ((x0 % px) + px) % px;
  const ix1 = (ix0 + 1) % px;
  const iy0 = ((y0 % py) + py) % py;
  const iy1 = (iy0 + 1) % py;

  const n00 = hash2D(ix0, iy0, seed);
  const n10 = hash2D(ix1, iy0, seed);
  const n01 = hash2D(ix0, iy1, seed);
  const n11 = hash2D(ix1, iy1, seed);

  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

function periodicFbm(
  u: number,
  v: number,
  basePeriod: number,
  octaves: number,
  seed: number
): number {
  let value = 0;
  let amp = 0.5;
  let norm = 0;
  let p = basePeriod;
  for (let o = 0; o < octaves; o++) {
    value += amp * periodicNoise2D(u, v, p, p, seed + o * 71);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return value / norm;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function makeCanvas(): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  img: ImageData;
} {
  const canvas = document.createElement('canvas');
  canvas.width = TEX_SIZE;
  canvas.height = TEX_SIZE;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(TEX_SIZE, TEX_SIZE);
  return { canvas, ctx, img };
}

function buildSurfaceCanvases(surfaceType: TerrainSurfaceType): SurfaceCanvasCache {
  const { canvas: mapCanvas, ctx: mapCtx, img: mapImg } = makeCanvas();
  const { canvas: bumpCanvas, ctx: bumpCtx, img: bumpImg } = makeCanvas();
  const { canvas: roughnessCanvas, ctx: roughCtx, img: roughImg } = makeCanvas();

  const md = mapImg.data;
  const bd = bumpImg.data;
  const rd = roughImg.data;

  for (let py = 0; py < TEX_SIZE; py++) {
    const v = py / TEX_SIZE;
    for (let px = 0; px < TEX_SIZE; px++) {
      const u = px / TEX_SIZE;
      const idx = (py * TEX_SIZE + px) * 4;

      let rNorm = 0.9;
      let gNorm = 0.9;
      let bNorm = 0.9;
      let height = 0.5;
      let rough = 0.88;

      if (surfaceType === 'sand') {
        const warp =
          0.22 * (periodicFbm(u, v, 3, 3, 11) - 0.5) +
          0.07 * (periodicFbm(u, v, 7, 2, 23) - 0.5);
        const phase = Math.PI * 2 * (7 * u + 1 * v + warp);
        // Asymmetric windward slope / sharper leeward crest like natural desert sand ripples
        const ripple = 0.5 + 0.5 * Math.sin(phase + 0.38 * Math.sin(phase));
        const crestMod = 0.72 + 0.28 * periodicFbm(u, v, 5, 2, 37);
        const crest = ripple * crestMod;
        const grain = periodicNoise2D(u, v, 128, 128, 101) - 0.5;
        const sparkle = periodicNoise2D(u, v, 256, 256, 211);

        height = Math.max(0, Math.min(1, crest * 0.84 + 0.08 + grain * 0.14));
        const shade = 0.79 + crest * 0.22 + grain * 0.05 + (sparkle > 0.93 ? 0.04 : 0);
        rNorm = shade * 1.03;
        gNorm = shade * 0.99;
        bNorm = shade * 0.93;
        rough = 0.94 - crest * 0.07 + grain * 0.03;
      } else if (surfaceType === 'asphalt') {
        const weather = periodicFbm(u, v, 4, 2, 41);
        const gritCoarse = periodicNoise2D(u, v, 32, 32, 53);
        const gritMid = periodicNoise2D(u, v, 64, 64, 67);
        const gritFine = periodicNoise2D(u, v, 128, 128, 83);
        const mineral = hash2D(px, py, 97);
        const fleck = mineral > 0.965 ? 0.14 : mineral < 0.04 ? -0.12 : 0;

        // Faint sealed hairline crack curving seamlessly across the tile
        const crackFbm = periodicFbm(u + 0.04 * Math.sin(Math.PI * 2 * v), v, 3, 3, 131);
        const crackDist = Math.abs(crackFbm - 0.5);
        const crack = crackDist < 0.012 ? (0.012 - crackDist) / 0.012 : 0;

        const agg = gritCoarse * 0.3 + gritMid * 0.35 + gritFine * 0.35;
        height = Math.max(0, Math.min(1, agg * 0.75 + weather * 0.2 - crack * 0.45));
        const shade = Math.max(
          0.55,
          Math.min(1.12, 0.8 + agg * 0.22 + (weather - 0.5) * 0.12 + fleck - crack * 0.24)
        );
        rNorm = shade;
        gNorm = shade * 1.005;
        bNorm = shade * 1.02;
        rough = Math.max(0.62, Math.min(0.98, 0.74 + agg * 0.22 - (weather - 0.5) * 0.16));
      } else if (surfaceType === 'grass') {
        const meadow = periodicFbm(u, v, 4, 2, 149);
        const clump = periodicFbm(u, v, 16, 2, 163);
        const bladesA = periodicNoise2D(u, v, 48, 12, 179);
        const bladesB = periodicNoise2D(u + 0.25, v + 0.1, 14, 52, 193);
        const micro = periodicNoise2D(u, v, 128, 128, 227);
        const blades = 0.45 * bladesA + 0.45 * bladesB + 0.1 * micro;

        height = Math.max(0, Math.min(1, 0.2 + clump * 0.35 + blades * 0.45));
        const baseShade = 0.76 + meadow * 0.16 + blades * 0.16;
        // Subtle organic hue variation between fresher green tufts and dry straw tips
        rNorm = baseShade * (0.94 + clump * 0.14);
        gNorm = baseShade * (1.03 - (meadow - 0.5) * 0.06);
        bNorm = baseShade * (0.86 + (1 - clump) * 0.1);
        rough = Math.max(0.78, Math.min(0.98, 0.88 + (1 - blades) * 0.08));
      } else if (surfaceType === 'concrete') {
        const slab = periodicFbm(u, v, 4, 2, 239);
        const brush = periodicNoise2D(u, v, 64, 16, 251);
        const speckle = periodicNoise2D(u, v, 128, 128, 263);

        // Clean 2x2 poured expansion joint lines with beveled edge highlights
        const ju = Math.min(u % 0.5, 0.5 - (u % 0.5));
        const jv = Math.min(v % 0.5, 0.5 - (v % 0.5));
        const jMin = Math.min(ju, jv);
        let jointDark = 0;
        let bevelLight = 0;
        if (jMin < 0.008) {
          jointDark = (0.008 - jMin) / 0.008;
        } else if (jMin < 0.016) {
          bevelLight = 0.06 * (1 - Math.abs(jMin - 0.012) / 0.004);
        }

        height = Math.max(
          0,
          Math.min(1, 0.62 + (slab - 0.5) * 0.15 + (brush - 0.5) * 0.12 - jointDark * 0.55)
        );
        const shade = Math.max(
          0.52,
          Math.min(
            1.08,
            0.91 + (slab - 0.5) * 0.14 + (brush - 0.5) * 0.08 + (speckle - 0.5) * 0.05 + bevelLight - jointDark * 0.32
          )
        );
        rNorm = shade;
        gNorm = shade * 0.998;
        bNorm = shade * 0.992;
        rough = Math.max(0.7, Math.min(0.98, 0.82 + (1 - slab) * 0.1 + jointDark * 0.12));
      } else {
        // dirt
        const patches = periodicFbm(u, v, 4, 3, 277);
        const clod = periodicFbm(u, v, 14, 2, 293);
        const dust = periodicNoise2D(u, v, 96, 96, 307);

        // Seamless scattered gravel pebbles using a 10x10 periodic Voronoi cell grid
        const cellN = 10;
        const cx = Math.floor(u * cellN);
        const cy = Math.floor(v * cellN);
        const cellU = ((cx % cellN) + cellN) % cellN;
        const cellV = ((cy % cellN) + cellN) % cellN;
        const jx = (cellU + 0.35 + 0.3 * hash2D(cellU, cellV, 317)) / cellN;
        const jy = (cellV + 0.35 + 0.3 * hash2D(cellU, cellV, 331)) / cellN;
        const pr = 0.014 + 0.01 * hash2D(cellU, cellV, 347);
        const dist = Math.hypot(u - jx, v - jy);
        const hasPebble = hash2D(cellU, cellV, 359) > 0.35;
        const pebble = hasPebble && dist < pr ? Math.sqrt(Math.max(0, 1 - (dist / pr) ** 2)) : 0;

        height = Math.max(0, Math.min(1, patches * 0.4 + clod * 0.32 + dust * 0.13 + pebble * 0.35));
        const shade = Math.max(
          0.62,
          Math.min(1.12, 0.78 + patches * 0.18 + clod * 0.14 + (dust - 0.5) * 0.08 + pebble * 0.15)
        );
        rNorm = shade * (1.03 - pebble * 0.04);
        gNorm = shade * 0.98;
        bNorm = shade * (0.91 + pebble * 0.08);
        rough = Math.max(0.75, Math.min(0.99, 0.94 - pebble * 0.16 + (1 - clod) * 0.04));
      }

      md[idx] = clampByte(rNorm * 255);
      md[idx + 1] = clampByte(gNorm * 255);
      md[idx + 2] = clampByte(bNorm * 255);
      md[idx + 3] = 255;

      const bVal = clampByte(height * 255);
      bd[idx] = bVal;
      bd[idx + 1] = bVal;
      bd[idx + 2] = bVal;
      bd[idx + 3] = 255;

      const rVal = clampByte(rough * 255);
      rd[idx] = rVal;
      rd[idx + 1] = rVal;
      rd[idx + 2] = rVal;
      rd[idx + 3] = 255;
    }
  }

  mapCtx.putImageData(mapImg, 0, 0);
  bumpCtx.putImageData(bumpImg, 0, 0);
  roughCtx.putImageData(roughImg, 0, 0);

  return { mapCanvas, bumpCanvas, roughnessCanvas };
}

function configureTexture(
  canvas: HTMLCanvasElement,
  repeatX: number,
  repeatY: number,
  maxAnisotropy: number,
  srgb: boolean
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.max(1, Math.min(8, maxAnisotropy));
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates (and caches) seamless tileable PBR texture maps for terrain surfaces so motion over
 * sand, asphalt, grass, concrete, or dirt is visually distinct and physically grounded.
 */
export function createTerrainTextureSet(
  surfaceType: TerrainSurfaceType,
  maxAnisotropy: number,
  repeatX: number,
  repeatY: number
): TerrainTextureSet | null {
  if (typeof document === 'undefined') return null;

  let cached = surfaceCanvasCache.get(surfaceType);
  if (!cached) {
    cached = buildSurfaceCanvases(surfaceType);
    surfaceCanvasCache.set(surfaceType, cached);
  }

  const map = configureTexture(cached.mapCanvas, repeatX, repeatY, maxAnisotropy, true);
  const bumpMap = configureTexture(cached.bumpCanvas, repeatX, repeatY, maxAnisotropy, false);
  const roughnessMap = configureTexture(
    cached.roughnessCanvas,
    repeatX,
    repeatY,
    maxAnisotropy,
    false
  );

  return {
    map,
    bumpMap,
    roughnessMap,
    dispose: () => {
      map.dispose();
      bumpMap.dispose();
      roughnessMap.dispose();
    },
  };
}
