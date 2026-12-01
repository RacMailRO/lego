import * as THREE from 'three';
import type { PartDefinition, PartInstance } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getPartGeometry } from './partGeometry';
import { getCleanEdgesGeometry } from './cleanEdgesGeometry';
import {
  getCachedLDrawGeometry,
  getCachedLDrawPrintedGeometry,
  loadLDrawPartGeometry,
} from '../ldraw/ldrawLoader';

const thumbnailCache = new Map<string, string>();
const pendingThumbnails = new Map<string, Promise<string>>();
let sharedRenderer: THREE.WebGLRenderer | null = null;

const IDB_NAME = 'technic_studio_thumbnails';
const IDB_STORE = 'thumbs';
let idbPromise: Promise<IDBDatabase | null> | null = null;

function openThumbDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

/** Persistent thumbnail store (IndexedDB, no localStorage quota). Resolves null when unavailable. */
export async function idbGetThumb(key: string): Promise<string | null> {
  const db = await openThumbDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function idbSetThumb(key: string, dataUrl: string): Promise<void> {
  const db = await openThumbDB();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(dataUrl, key);
  } catch {
    // Ignore quota errors
  }
}

/** High-contrast neutral CAD clay color so dark/black parts show crisp form & holes */
const THUMBNAIL_CONTRAST_COLOR = '#e2e8f0';
export const THUMBNAIL_SIZE = 256;

function getRenderer(size = THUMBNAIL_SIZE): THREE.WebGLRenderer {
  if (!sharedRenderer) {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    sharedRenderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    sharedRenderer.setSize(size, size, false);
    sharedRenderer.setPixelRatio(1);
    sharedRenderer.toneMapping = THREE.ACESFilmicToneMapping;
    sharedRenderer.toneMappingExposure = 1.15;
    sharedRenderer.shadowMap.enabled = true;
    sharedRenderer.shadowMap.type = THREE.PCFShadowMap;
  }
  return sharedRenderer;
}

export function renderThumbnailFromGeometry(
  cacheKey: string,
  geometry: THREE.BufferGeometry,
  format: 'image/webp' | 'image/png' = 'image/webp',
  quality = 0.9,
  printedGeometry?: THREE.BufferGeometry
): string {
  const cached = thumbnailCache.get(cacheKey);
  if (cached) return cached;

  const renderer = getRenderer(THUMBNAIL_SIZE);
  const scene = new THREE.Scene();

  // 3-point CAD studio lighting + subtle ground shadow
  const hemi = new THREE.HemisphereLight(0xffffff, 0x475569, 0.75);
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.85);
  keyLight.position.set(5, 9, 6);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.95);
  rimLight.position.set(-6, 2, -5);
  scene.add(rimLight);

  const material = new THREE.MeshStandardMaterial({
    color: THUMBNAIL_CONTRAST_COLOR,
    roughness: 0.34,
    metalness: 0.05,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  let printedMat: THREE.MeshStandardMaterial | null = null;
  if (printedGeometry) {
    printedMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.26,
      metalness: 0.04,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const printedMesh = new THREE.Mesh(printedGeometry, printedMat);
    printedMesh.renderOrder = 2;
    scene.add(printedMesh);
  }

  // Crisp CAD edge contour lines so every hole, slot, and gear tooth stands out
  const hasPositions = Boolean(geometry.getAttribute('position')?.count);
  let edgesMat: THREE.LineBasicMaterial | null = null;
  if (hasPositions) {
    const edgesGeom = getCleanEdgesGeometry(geometry, 28);
    edgesMat = new THREE.LineBasicMaterial({
      color: 0x1e293b,
      transparent: true,
      opacity: 0.65,
    });
    const edges = new THREE.LineSegments(edgesGeom, edgesMat);
    scene.add(edges);
  }

  const box = hasPositions ? new THREE.Box3().setFromObject(mesh) : new THREE.Box3();
  if (printedGeometry && printedGeometry.getAttribute('position')?.count) {
    printedGeometry.computeBoundingBox();
    if (printedGeometry.boundingBox) box.union(printedGeometry.boundingBox);
  }
  const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
  const size = box.isEmpty() ? new THREE.Vector3(1, 1, 1) : box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z, 0.8);

  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  const dist = maxDim * 2.05;

  let camDir = new THREE.Vector3(0.65, 0.55, 0.85).normalize();
  if (printedGeometry) {
    const posAttr = printedGeometry.getAttribute('position');
    if (posAttr && posAttr.count >= 3) {
      const normalSum = new THREE.Vector3();
      const p0 = new THREE.Vector3();
      const p1 = new THREE.Vector3();
      const p2 = new THREE.Vector3();
      const e1 = new THREE.Vector3();
      const e2 = new THREE.Vector3();
      const triN = new THREE.Vector3();
      const pCenter = new THREE.Vector3();
      for (let i = 0; i + 2 < posAttr.count; i += 3) {
        p0.fromBufferAttribute(posAttr, i);
        p1.fromBufferAttribute(posAttr, i + 1);
        p2.fromBufferAttribute(posAttr, i + 2);
        pCenter.add(p0).add(p1).add(p2);
        e1.subVectors(p1, p0);
        e2.subVectors(p2, p0);
        triN.crossVectors(e1, e2);
        normalSum.add(triN);
      }
      pCenter.divideScalar(posAttr.count);
      const outDir = pCenter.clone().sub(center);
      // Prefer outward offset from part center, or average triangle normal if centered
      const faceDir =
        outDir.lengthSq() > 1e-4
          ? outDir.normalize()
          : normalSum.lengthSq() > 1e-6
          ? normalSum.normalize()
          : null;
      if (faceDir) {
        const up =
          Math.abs(faceDir.y) < 0.88
            ? new THREE.Vector3(0, 1, 0)
            : new THREE.Vector3(0, 0, 1);
        const side = new THREE.Vector3().crossVectors(up, faceDir).normalize();
        camDir = faceDir.clone().addScaledVector(up, 0.34).addScaledVector(side, 0.26).normalize();
      }
    }
  }

  camera.position.copy(center).addScaledVector(camDir, dist);
  camera.lookAt(center);

  renderer.render(scene, camera);
  const dataUrl = renderer.domElement.toDataURL(format, quality);

  material.dispose();
  printedMat?.dispose();
  edgesMat?.dispose();
  thumbnailCache.set(cacheKey, dataUrl);
  return dataUrl;
}

/**
 * Synchronous thumbnail getter (instant for procedural parts or already-cached LDraw parts).
 */
export function getPartThumbnail(part: PartDefinition): string | null {
  const key = `contrast-edge-v3:${part.id}`;
  const cached = thumbnailCache.get(key);
  if (cached) return cached;

  if (part.geometrySpec.kind === 'ldraw') {
    const geom = getCachedLDrawGeometry(part.geometrySpec.ldrawId);
    if (!geom) return null;
    const printed = getCachedLDrawPrintedGeometry(part.geometrySpec.ldrawId);
    const dataUrl = renderThumbnailFromGeometry(key, geom, 'image/webp', 0.9, printed);
    void idbSetThumb(key, dataUrl);
    return dataUrl;
  }

  const geometry = getPartGeometry(part.geometrySpec);
  return renderThumbnailFromGeometry(key, geometry);
}

/**
 * Async thumbnail getter for LDraw parts (loads hi-res geometry on demand and renders thumbnail).
 * Persists rendered thumbnails in IndexedDB so they do not regenerate on editor reload.
 */
export function getPartThumbnailAsync(part: PartDefinition): Promise<string> {
  const sync = getPartThumbnail(part);
  if (sync) return Promise.resolve(sync);

  const key = `contrast-edge-v3:${part.id}`;
  const pending = pendingThumbnails.get(key);
  if (pending) return pending;

  if (part.geometrySpec.kind !== 'ldraw') {
    return Promise.resolve('');
  }

  const ldrawId = part.geometrySpec.ldrawId;
  const promise = (async () => {
    const persisted = await idbGetThumb(key);
    if (persisted) {
      thumbnailCache.set(key, persisted);
      return persisted;
    }
    const geom = await loadLDrawPartGeometry(ldrawId);
    const printed = getCachedLDrawPrintedGeometry(ldrawId);
    const dataUrl = renderThumbnailFromGeometry(key, geom, 'image/webp', 0.9, printed);
    void idbSetThumb(key, dataUrl);
    return dataUrl;
  })().finally(() => {
    pendingThumbnails.delete(key);
  });

  pendingThumbnails.set(key, promise);
  return promise;
}

/**
 * Renders a 256x256 studio thumbnail for an entire Technic model (preloading any LDraw geometries).
 */
export async function renderModelThumbnailAsync(
  cacheKey: string,
  parts: PartInstance[]
): Promise<string> {
  const cached = thumbnailCache.get(cacheKey);
  if (cached) return cached;
  const pending = pendingThumbnails.get(cacheKey);
  if (pending) return pending;

  const promise = (async () => {
    const uniqueLdrawIds = new Set<string>();
    for (const p of parts) {
      const def = getPartDefinition(p.partId);
      if (def?.geometrySpec.kind === 'ldraw' && !getCachedLDrawGeometry(def.geometrySpec.ldrawId)) {
        uniqueLdrawIds.add(def.geometrySpec.ldrawId);
      }
    }
    await Promise.all(
      [...uniqueLdrawIds].map((id) => loadLDrawPartGeometry(id).catch(() => null))
    );

    const renderer = getRenderer(THUMBNAIL_SIZE);
    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x475569, 0.8));
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.85);
    keyLight.position.set(8, 14, 10);
    scene.add(keyLight);
    const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.9);
    rimLight.position.set(-8, 4, -8);
    scene.add(rimLight);

    const group = new THREE.Group();
    const materials: THREE.Material[] = [];
    for (const p of parts) {
      const def = getPartDefinition(p.partId);
      if (!def) continue;
      const geom =
        def.geometrySpec.kind === 'ldraw'
          ? getCachedLDrawGeometry(def.geometrySpec.ldrawId)
          : getPartGeometry(def.geometrySpec);
      if (!geom) continue;

      const mat = new THREE.MeshStandardMaterial({
        color: p.color || '#A0A5A9',
        roughness: 0.36,
        metalness: 0.06,
        side: THREE.DoubleSide,
      });
      materials.push(mat);
      const mesh = new THREE.Mesh(geom, mat);
      mesh.position.set(p.position[0], p.position[1], p.position[2]);
      mesh.quaternion.set(p.quaternion[0], p.quaternion[1], p.quaternion[2], p.quaternion[3]);
      group.add(mesh);
    }
    scene.add(group);

    const box = new THREE.Box3().setFromObject(group);
    const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
    const size = box.isEmpty() ? new THREE.Vector3(4, 4, 4) : box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 1.5);

    const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 400);
    const dist = maxDim * 1.95;
    camera.position.set(center.x + dist * 0.65, center.y + dist * 0.45, center.z + dist * 0.85);
    camera.lookAt(center);

    renderer.render(scene, camera);
    const dataUrl = renderer.domElement.toDataURL('image/webp', 0.88);
    for (const m of materials) m.dispose();
    thumbnailCache.set(cacheKey, dataUrl);
    return dataUrl;
  })().finally(() => {
    pendingThumbnails.delete(cacheKey);
  });

  pendingThumbnails.set(cacheKey, promise);
  return promise;
}
