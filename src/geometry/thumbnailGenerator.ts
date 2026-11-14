import * as THREE from 'three';
import type { PartDefinition } from '../core/types';
import { getPartGeometry } from './partGeometry';
import { getCachedLDrawGeometry, loadLDrawPartGeometry } from '../ldraw/ldrawLoader';

const thumbnailCache = new Map<string, string>();
const pendingThumbnails = new Map<string, Promise<string>>();
let sharedRenderer: THREE.WebGLRenderer | null = null;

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
  quality = 0.9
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
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  // Crisp CAD edge contour lines so every hole, slot, and gear tooth stands out
  const edgesGeom = new THREE.EdgesGeometry(geometry, 28);
  const edgesMat = new THREE.LineBasicMaterial({
    color: 0x1e293b,
    transparent: true,
    opacity: 0.65,
  });
  const edges = new THREE.LineSegments(edgesGeom, edgesMat);
  scene.add(edges);

  const box = new THREE.Box3().setFromObject(mesh);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z, 0.8);

  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  const dist = maxDim * 2.05;
  camera.position.set(center.x + dist * 0.65, center.y + dist * 0.55, center.z + dist * 0.85);
  camera.lookAt(center);

  renderer.render(scene, camera);
  const dataUrl = renderer.domElement.toDataURL(format, quality);

  material.dispose();
  edgesGeom.dispose();
  edgesMat.dispose();
  thumbnailCache.set(cacheKey, dataUrl);
  return dataUrl;
}

/**
 * Synchronous thumbnail getter (instant for procedural parts or already-cached LDraw parts).
 */
export function getPartThumbnail(part: PartDefinition): string | null {
  const key = `contrast-edge:${part.id}`;
  const cached = thumbnailCache.get(key);
  if (cached) return cached;

  if (part.geometrySpec.kind === 'ldraw') {
    const geom = getCachedLDrawGeometry(part.geometrySpec.ldrawId);
    if (!geom) return null;
    return renderThumbnailFromGeometry(key, geom);
  }

  const geometry = getPartGeometry(part.geometrySpec);
  return renderThumbnailFromGeometry(key, geometry);
}

/**
 * Async thumbnail getter for LDraw parts (loads hi-res geometry on demand and renders thumbnail).
 */
export function getPartThumbnailAsync(part: PartDefinition): Promise<string> {
  const sync = getPartThumbnail(part);
  if (sync) return Promise.resolve(sync);

  const key = `contrast-edge:${part.id}`;
  const pending = pendingThumbnails.get(key);
  if (pending) return pending;

  if (part.geometrySpec.kind !== 'ldraw') {
    return Promise.resolve('');
  }

  const ldrawId = part.geometrySpec.ldrawId;
  const promise = loadLDrawPartGeometry(ldrawId)
    .then((geom) => renderThumbnailFromGeometry(key, geom))
    .finally(() => {
      pendingThumbnails.delete(key);
    });

  pendingThumbnails.set(key, promise);
  return promise;
}
