import * as THREE from 'three';
import { LDrawLoader } from 'three/examples/jsm/loaders/LDrawLoader.js';
import { LDrawConditionalLineMaterial } from 'three/examples/jsm/materials/LDrawConditionalLineMaterial.js';
import { mergeGeometries, toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import hires48 from './hires48.json';
import pFiles from './pFiles.json';

const HIRES_48_SET = new Set<string>(hires48 as string[]);
const P_FILES_SET = new Set<string>(pFiles as string[]);
const LDU_TO_STUD = 0.05; // 1 stud pitch = 20 LDU

const ldrawGeometryCache = new Map<string, THREE.BufferGeometry>();
const ldrawPrintedGeometryCache = new Map<string, THREE.BufferGeometry>();
const ldrawCenterOffsetCache = new Map<string, THREE.Vector3>();
const inFlightLoads = new Map<string, Promise<THREE.BufferGeometry>>();
const embeddedBlobUrls = new Map<string, string>();

let sharedLoader: LDrawLoader | null = null;
let materialsReadyPromise: Promise<void> | null = null;

/**
 * Registers embedded .dat subfiles extracted from an .mpd archive so LDrawLoader
 * resolves unofficial/custom parts (tires, grilles, printed panels) seamlessly.
 */
export function registerEmbeddedLDrawFiles(files: Map<string, string>): void {
  for (const [name, content] of files.entries()) {
    const key = name.replace(/\\/g, '/').toLowerCase();
    const prev = embeddedBlobUrls.get(key);
    if (prev) URL.revokeObjectURL(prev);
    const blob = new Blob([content], { type: 'text/plain' });
    embeddedBlobUrls.set(key, URL.createObjectURL(blob));
  }
}

function getLDrawLoader(): LDrawLoader {
  if (sharedLoader) return sharedLoader;

  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    const normalized = decodeURIComponent(url).replace(/\\/g, '/');

    const ldrawMatch = normalized.match(/^(.*\/ldraw)\/(parts|p|models)\/(.+)$/i);
    if (ldrawMatch) {
      const [, ldrawRoot, folder, rawRel] = ldrawMatch;
      // Strip accidental duplicate prefixes like parts/parts/s/... or parts/p/48/... or p/p/48/...
      const rel = rawRel.replace(/^(?:(?:parts|p|models)\/)+/i, '');
      const relLower = rel.toLowerCase();

      // 1. Check embedded .dat subfiles from .mpd (exact, with/without s/, and basename)
      const blobDirect = embeddedBlobUrls.get(relLower);
      if (blobDirect) return blobDirect;
      if (!relLower.startsWith('s/')) {
        const blobWithS = embeddedBlobUrls.get(`s/${relLower}`);
        if (blobWithS) return blobWithS;
      } else {
        const blobNoS = embeddedBlobUrls.get(relLower.slice(2));
        if (blobNoS) return blobNoS;
      }
      const baseName = relLower.split('/').pop() ?? relLower;
      const baseBlob = embeddedBlobUrls.get(baseName);
      if (baseBlob) return baseBlob;

      // 2. Redirect primitives probed under parts/ or models/ straight to p/ (or p/48/)
      if (P_FILES_SET.has(relLower)) {
        if (!relLower.includes('/') && HIRES_48_SET.has(relLower)) {
          return `${ldrawRoot}/p/48/${rel}`;
        }
        return `${ldrawRoot}/p/${rel}`;
      }

      // 3. Normalize subpart s/ paths probed under p/, models/, or parts/parts/
      if (relLower.startsWith('s/') && (folder.toLowerCase() !== 'parts' || rawRel.toLowerCase() !== relLower)) {
        return `${ldrawRoot}/parts/${rel}`;
      }

      // 4. Clean any remaining duplicate prefix
      if (rawRel !== rel) {
        return `${ldrawRoot}/${folder.toLowerCase()}/${rel}`;
      }
    }

    return url;
  });

  const loader = new LDrawLoader(manager);
  loader.setConditionalLineMaterial(LDrawConditionalLineMaterial);
  loader.setPath('/ldraw/');
  loader.setPartsLibraryPath('/ldraw/');
  loader.smoothNormals = true;
  sharedLoader = loader;
  return loader;
}

async function ensureMaterialsLoaded(): Promise<LDrawLoader> {
  const loader = getLDrawLoader();
  if (!materialsReadyPromise) {
    materialsReadyPromise = loader.preloadMaterials('LDConfig.ldr').catch(() => {
      // Fallback if LDConfig fails; basic materials still work
    });
  }
  await materialsReadyPromise;
  return loader;
}

export function getCachedLDrawGeometry(ldrawId: string): THREE.BufferGeometry | undefined {
  return ldrawGeometryCache.get(ldrawId);
}

export function getCachedLDrawPrintedGeometry(ldrawId: string): THREE.BufferGeometry | undefined {
  return ldrawPrintedGeometryCache.get(ldrawId);
}

export function getLDrawCenterOffset(ldrawId: string): THREE.Vector3 {
  return ldrawCenterOffsetCache.get(ldrawId)?.clone() ?? new THREE.Vector3();
}

export async function getLDrawColorInfo(
  colorCode: string
): Promise<{ hex: string; opacity: number }> {
  const loader = await ensureMaterialsLoaded();
  const mat = loader.getMaterial(colorCode) as THREE.MeshStandardMaterial | undefined;
  if (mat && mat.color) {
    const opacity = mat.transparent ? Math.min(0.65, mat.opacity || 0.5) : 1.0;
    return { hex: `#${mat.color.getHexString()}`, opacity };
  }
  return { hex: '#a0a5a9', opacity: 1.0 };
}

/**
 * Loads an LDraw part from /ldraw/parts/<ldrawId>.dat (or embedded MPD cache),
 * upgrades primitives to 48-segment hi-res, welds smooth curved surfaces via toCreasedNormals,
 * normalizes coordinates to 1 stud pitch = 1.0 unit (Y-up, centered at origin), and caches it.
 */
export function loadLDrawPartGeometry(ldrawId: string): Promise<THREE.BufferGeometry> {
  const cached = ldrawGeometryCache.get(ldrawId);
  if (cached) return Promise.resolve(cached);

  const existing = inFlightLoads.get(ldrawId);
  if (existing) return existing;

  const promise = (async () => {
    const loader = await ensureMaterialsLoaded();
    const group = await loader.loadAsync(`parts/${ldrawId}.dat`);

    group.updateMatrixWorld(true);
    const mainGeometries: THREE.BufferGeometry[] = [];
    const printedGeometries: THREE.BufferGeometry[] = [];

    const isMainColour = (mat: THREE.Material | undefined): boolean => {
      if (!mat) return true;
      const code = mat.userData?.code;
      return code === '16' || mat.name === 'Main_Colour';
    };

    const pushSlicedGeometry = (
      geom: THREE.BufferGeometry,
      mat: THREE.Material | undefined,
      start?: number,
      count?: number
    ) => {
      const posAttr = geom.getAttribute('position');
      if (!posAttr) return;
      const s = start ?? 0;
      const c = count ?? posAttr.count;
      if (c <= 0) return;

      const slice = new THREE.BufferGeometry();
      const posArr = new Float32Array(c * 3);
      for (let i = 0; i < c; i++) {
        posArr[i * 3] = posAttr.getX(s + i);
        posArr[i * 3 + 1] = posAttr.getY(s + i);
        posArr[i * 3 + 2] = posAttr.getZ(s + i);
      }
      slice.setAttribute('position', new THREE.BufferAttribute(posArr, 3));

      const normAttr = geom.getAttribute('normal');
      if (normAttr) {
        const normArr = new Float32Array(c * 3);
        for (let i = 0; i < c; i++) {
          normArr[i * 3] = normAttr.getX(s + i);
          normArr[i * 3 + 1] = normAttr.getY(s + i);
          normArr[i * 3 + 2] = normAttr.getZ(s + i);
        }
        slice.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
      } else {
        slice.computeVertexNormals();
      }

      if (isMainColour(mat)) {
        mainGeometries.push(slice);
      } else {
        const stdMat = mat as THREE.MeshStandardMaterial;
        const col = stdMat.color ?? new THREE.Color('#333333');
        const colArr = new Float32Array(c * 3);
        for (let i = 0; i < c; i++) {
          colArr[i * 3] = col.r;
          colArr[i * 3 + 1] = col.g;
          colArr[i * 3 + 2] = col.b;
        }
        slice.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
        printedGeometries.push(slice);
      }
    };

    group.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        if (!mesh.geometry) return;
        const cloned = mesh.geometry.clone();
        cloned.applyMatrix4(mesh.matrixWorld);
        const nonIndexed = cloned.index ? cloned.toNonIndexed() : cloned;

        if (Array.isArray(mesh.material) && nonIndexed.groups.length > 0) {
          for (const grp of nonIndexed.groups) {
            pushSlicedGeometry(nonIndexed, mesh.material[grp.materialIndex], grp.start, grp.count);
          }
        } else {
          const singleMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
          pushSlicedGeometry(nonIndexed, singleMat);
        }
        nonIndexed.dispose();
        if (cloned !== nonIndexed) cloned.dispose();
      }
    });

    if (mainGeometries.length === 0 && printedGeometries.length === 0) {
      const fallback = new THREE.BoxGeometry(0.8, 0.8, 0.8);
      ldrawGeometryCache.set(ldrawId, fallback);
      return fallback;
    }

    // If a part has ONLY printed geometry, still return a minimal placeholder or merged main
    const mergedMain =
      mainGeometries.length > 0
        ? mergeGeometries(mainGeometries, false)
        : new THREE.BufferGeometry();
    for (const g of mainGeometries) g.dispose();

    const mergedPrinted =
      printedGeometries.length > 0 ? mergeGeometries(printedGeometries, false) : null;
    for (const g of printedGeometries) g.dispose();

    // LDraw uses -Y up; rotateX(PI) converts to +Y up, then scale 1 LDU -> 0.05 stud pitch
    const combinedBox = new THREE.Box3();
    if (mergedMain.getAttribute('position')) {
      mergedMain.rotateX(Math.PI);
      mergedMain.scale(LDU_TO_STUD, LDU_TO_STUD, LDU_TO_STUD);
      mergedMain.computeBoundingBox();
      if (mergedMain.boundingBox) combinedBox.union(mergedMain.boundingBox);
    }
    if (mergedPrinted) {
      mergedPrinted.rotateX(Math.PI);
      mergedPrinted.scale(LDU_TO_STUD, LDU_TO_STUD, LDU_TO_STUD);
      mergedPrinted.computeBoundingBox();
      if (mergedPrinted.boundingBox) combinedBox.union(mergedPrinted.boundingBox);
    }

    const center = new THREE.Vector3();
    if (!combinedBox.isEmpty()) {
      combinedBox.getCenter(center);
      ldrawCenterOffsetCache.set(ldrawId, center.clone());
      if (mergedMain.getAttribute('position')) {
        mergedMain.translate(-center.x, -center.y, -center.z);
      }
      if (mergedPrinted) {
        mergedPrinted.translate(-center.x, -center.y, -center.z);
      }
    } else {
      ldrawCenterOffsetCache.set(ldrawId, new THREE.Vector3());
    }

    let weldedMain: THREE.BufferGeometry;
    if (mergedMain.getAttribute('position')) {
      weldedMain = toCreasedNormals(mergedMain, THREE.MathUtils.degToRad(36));
      mergedMain.dispose();
    } else {
      weldedMain = mergedMain;
    }

    if (mergedPrinted) {
      mergedPrinted.computeBoundingBox();
      mergedPrinted.computeBoundingSphere();
      ldrawPrintedGeometryCache.set(ldrawId, mergedPrinted);
    }

    weldedMain.computeBoundingBox();
    weldedMain.computeBoundingSphere();

    ldrawGeometryCache.set(ldrawId, weldedMain);
    inFlightLoads.delete(ldrawId);
    return weldedMain;
  })();

  inFlightLoads.set(ldrawId, promise);
  return promise;
}

/**
 * Returns a geometrically X-mirrored variant of an LDraw part with outward-facing normals
 * (used when an .mpd places a part with a negative-determinant reflection matrix).
 */
export async function getMirroredLDrawPartGeometry(
  ldrawId: string
): Promise<THREE.BufferGeometry> {
  const mirrorKey = `${ldrawId}__mirror_x`;
  const cached = ldrawGeometryCache.get(mirrorKey);
  if (cached) return cached;

  const base = await loadLDrawPartGeometry(ldrawId);
  const mirrored = base.clone();
  mirrored.scale(-1, 1, 1);

  // Flip triangle winding after negative scale so normals face outward
  const posAttr = mirrored.getAttribute('position');
  const normAttr = mirrored.getAttribute('normal');
  const index = mirrored.getIndex();
  if (index) {
    const arr = index.array as Uint16Array | Uint32Array;
    for (let i = 0; i < arr.length; i += 3) {
      const tmp = arr[i + 1];
      arr[i + 1] = arr[i + 2];
      arr[i + 2] = tmp;
    }
    index.needsUpdate = true;
  } else if (posAttr) {
    const nonIdx = mirrored;
    const pArr = posAttr.array as Float32Array;
    for (let i = 0; i < pArr.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const tmp = pArr[i + 3 + k];
        pArr[i + 3 + k] = pArr[i + 6 + k];
        pArr[i + 6 + k] = tmp;
      }
    }
    posAttr.needsUpdate = true;
    if (normAttr) {
      const nArr = normAttr.array as Float32Array;
      for (let i = 0; i < nArr.length; i += 9) {
        for (let k = 0; k < 3; k++) {
          const tmp = nArr[i + 3 + k];
          nArr[i + 3 + k] = nArr[i + 6 + k];
          nArr[i + 6 + k] = tmp;
        }
      }
      normAttr.needsUpdate = true;
    }
    void nonIdx;
  }

  mirrored.computeVertexNormals();
  const welded = toCreasedNormals(mirrored, THREE.MathUtils.degToRad(36));
  mirrored.dispose();

  const baseCenter = getLDrawCenterOffset(ldrawId);
  ldrawCenterOffsetCache.set(mirrorKey, new THREE.Vector3(-baseCenter.x, baseCenter.y, baseCenter.z));
  ldrawGeometryCache.set(mirrorKey, welded);

  const basePrinted = ldrawPrintedGeometryCache.get(ldrawId);
  if (basePrinted) {
    const mp = basePrinted.clone();
    mp.scale(-1, 1, 1);
    const pAttr = mp.getAttribute('position');
    if (pAttr) {
      const pArr = pAttr.array as Float32Array;
      for (let i = 0; i < pArr.length; i += 9) {
        for (let k = 0; k < 3; k++) {
          const tmp = pArr[i + 3 + k];
          pArr[i + 3 + k] = pArr[i + 6 + k];
          pArr[i + 6 + k] = tmp;
        }
      }
      pAttr.needsUpdate = true;
    }
    mp.computeVertexNormals();
    ldrawPrintedGeometryCache.set(mirrorKey, mp);
  }

  return welded;
}
