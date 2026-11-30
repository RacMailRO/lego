import * as THREE from 'three';
import type { PartInstance, ProjectData, Quat, Vec3 } from '../core/types';
import { yieldFrame } from '../core/yieldFrame';
import { ensureLDrawPartRegistered, getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import { detectSceneConnections } from '../simulation/sceneMates';
import { ensureConnectorsExtracted, registerEmbeddedConnectorSources } from './connectorRegistry';
import {
  getLDrawColorInfo,
  getMirroredLDrawPartGeometry,
  loadLDrawPartGeometry,
  preloadLDrawDatBatch,
  registerEmbeddedLDrawFiles,
} from './ldrawLoader';

interface RawPlacement {
  ldrawId: string;
  colorCode: string;
  matrix: THREE.Matrix4;
  /** Build step in instruction order (submodels expanded where they are used; each submodel's
   *  end also closes a step). Used by the placement evaluation (src/pdf/placementEval.ts). */
  step: number;
  /** Submodel file the part line belongs to */
  submodel: string;
}

const LDU_TO_STUD = 0.05;
const RX_180 = new THREE.Matrix4().makeRotationX(Math.PI);

/** Extracts non-unit LDraw placement scale when a part matrix stretches beyond tolerance. */
export function extractPartScale(scale: THREE.Vector3): Vec3 | undefined {
  const hasScale =
    Math.abs(scale.x - 1) > 0.005 ||
    Math.abs(scale.y - 1) > 0.005 ||
    Math.abs(scale.z - 1) > 0.005;
  return hasScale ? [Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z)] : undefined;
}

/**
 * Parses an LDraw .mpd or .ldr text file into flat part placements in LDraw coordinates.
 * Embedded .dat subfiles (unofficial parts like tires, grilles, stickers) are preserved as parts
 * and registered in memory for LDrawLoader.
 */
export function parseMPDText(text: string): {
  title: string;
  placements: RawPlacement[];
  embeddedDatFiles: Map<string, string>;
} {
  const lines = text.split(/\r?\n/);
  const submodels = new Map<string, string[]>();
  const embeddedDatFiles = new Map<string, string>();
  let mainModelName: string | null = null;
  let currentFile = '__MAIN__';
  let title = 'Model LDraw Importat';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const fileMatch = line.match(/^0\s+FILE\s+(.+)$/i);
    if (fileMatch) {
      currentFile = fileMatch[1].trim().toLowerCase();
      if (!mainModelName) mainModelName = currentFile;
      if (!submodels.has(currentFile)) submodels.set(currentFile, []);
      continue;
    }

    if (line.match(/^0\s+NOFILE/i)) {
      continue;
    }

    if (currentFile === mainModelName && line.startsWith('0 Name:') && title === 'Model LDraw Importat') {
      title = line.replace(/^0\s+Name:\s*/i, '').replace(/\.(mpd|ldr)$/i, '').trim();
    }

    if (!submodels.has(currentFile)) submodels.set(currentFile, []);
    submodels.get(currentFile)!.push(line);
  }

  // Register any embedded .dat subfiles so LDrawLoader can resolve unofficial parts
  for (const [key, modelLines] of submodels.entries()) {
    if (key.endsWith('.dat')) {
      embeddedDatFiles.set(key, modelLines.join('\n'));
    }
  }

  const rootKey = mainModelName ?? '__MAIN__';
  const placements: RawPlacement[] = [];
  let buildStep = 0;
  let stepHasParts = false;
  const closeStep = () => {
    if (stepHasParts) buildStep++;
    stepHasParts = false;
  };

  function expandSubmodel(modelKey: string, parentMatrix: THREE.Matrix4, parentColor: string, depth = 0) {
    if (depth > 16) return;
    const modelLines = submodels.get(modelKey);
    if (!modelLines) return;

    for (const line of modelLines) {
      if (/^0\s+(?:ROT)?STEP\b/i.test(line)) {
        closeStep();
        continue;
      }
      if (!line.startsWith('1 ')) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 15) continue;

      const colorCode = parts[1] === '16' ? parentColor : parts[1];
      const x = parseFloat(parts[2]);
      const y = parseFloat(parts[3]);
      const z = parseFloat(parts[4]);
      const a = parseFloat(parts[5]);
      const b = parseFloat(parts[6]);
      const c = parseFloat(parts[7]);
      const d = parseFloat(parts[8]);
      const e = parseFloat(parts[9]);
      const f = parseFloat(parts[10]);
      const g = parseFloat(parts[11]);
      const h = parseFloat(parts[12]);
      const i = parseFloat(parts[13]);
      const refName = parts.slice(14).join(' ').trim().replace(/\\/g, '/');
      const refLower = refName.toLowerCase();

      const localMat = new THREE.Matrix4().set(
        a, b, c, x,
        d, e, f, y,
        g, h, i, z,
        0, 0, 0, 1
      );
      const worldMat = parentMatrix.clone().multiply(localMat);

      // Only recurse into .ldr submodels; .dat subfiles are actual parts!
      if (submodels.has(refLower) && !refLower.endsWith('.dat')) {
        closeStep();
        expandSubmodel(refLower, worldMat, colorCode, depth + 1);
        closeStep();
      } else {
        const cleanId = refName.replace(/\.dat$/i, '');
        placements.push({
          ldrawId: cleanId,
          colorCode,
          matrix: worldMat,
          step: buildStep,
          submodel: modelKey,
        });
        stepHasParts = true;
      }
    }
  }

  expandSubmodel(rootKey, new THREE.Matrix4(), '14');
  return { title, placements, embeddedDatFiles };
}

/**
 * Imports an LDraw .mpd / .ldr file into a Technic Studio 3D ProjectData object,
 * preloading all unique hi-res geometries and placing every piece accurately.
 */

export async function importMPDToProject(
  mpdText: string,
  fallbackName = 'Model LDraw',
  onProgress?: (loaded: number, total: number, stage?: string) => void
): Promise<ProjectData> {
  const { title, placements, embeddedDatFiles } = parseMPDText(mpdText);

  if (embeddedDatFiles.size > 0) {
    registerEmbeddedLDrawFiles(embeddedDatFiles);
    registerEmbeddedConnectorSources(embeddedDatFiles);
  }

  // Deduplicate unique part IDs and color codes
  const uniquePartIds = Array.from(new Set(placements.map((p) => p.ldrawId)));
  const uniqueColors = Array.from(new Set(placements.map((p) => p.colorCode)));

  onProgress?.(4, 100, 'Preîncărcare fișiere LDraw…');
  await preloadLDrawDatBatch(uniquePartIds);

  const totalGeom = Math.max(uniquePartIds.length, 1);
  let loadedGeom = 0;
  onProgress?.(8, 100, `Geometrii 3D (0/${totalGeom})…`);
  let lastYield = typeof performance !== 'undefined' ? performance.now() : Date.now();

  // Preload geometries in larger batches and only yield to the paint loop every >=20ms
  for (let i = 0; i < uniquePartIds.length; i += 24) {
    const batch = uniquePartIds.slice(i, i + 24);
    await Promise.all(
      batch.map((id) =>
        loadLDrawPartGeometry(id)
          .catch(() => {
            // Ignore missing optional subparts
          })
          .finally(() => {
            loadedGeom++;
            const pct = 8 + Math.round((loadedGeom / totalGeom) * 52);
            onProgress?.(pct, 100, `Geometrii 3D (${loadedGeom}/${totalGeom})…`);
          })
      )
    );
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastYield >= 20) {
      await yieldFrame();
      lastYield = typeof performance !== 'undefined' ? performance.now() : Date.now();
    }
  }

  // Parts outside the pre-generated connector data (unofficial or MPD-embedded) are extracted now
  onProgress?.(62, 100, 'Extragere conectori…');
  await yieldFrame();
  await ensureConnectorsExtracted(uniquePartIds);

  onProgress?.(74, 100, 'Pregătire culori & piese…');
  await yieldFrame();

  const colorMap = new Map<string, { hex: string; opacity: number }>();
  await Promise.all(
    uniqueColors.map(async (code) => {
      colorMap.set(code, await getLDrawColorInfo(code));
    })
  );

  const resolvedPlacements = placements.map((pl) => {
    const sceneMat = RX_180.clone().multiply(pl.matrix).multiply(RX_180);
    const isMirrored = sceneMat.determinant() < 0;
    return { pl, sceneMat, isMirrored };
  });

  // Pre-build X-mirrored geometries before placing instances so getPartWorldBounds sees exact bounds
  const mirroredIds = Array.from(
    new Set(resolvedPlacements.filter((r) => r.isMirrored).map((r) => r.pl.ldrawId))
  );
  await Promise.all(mirroredIds.map((id) => getMirroredLDrawPartGeometry(id).catch(() => {})));

  const projectPlacements = resolvedPlacements.map(({ pl, sceneMat, isMirrored }) => {
    const properMat = isMirrored ? sceneMat.clone().multiply(new THREE.Matrix4().makeScale(-1, 1, 1)) : sceneMat;
    const effectiveId = isMirrored ? `${pl.ldrawId}__mirror_x` : pl.ldrawId;
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    properMat.decompose(pos, quat, scale);
    quat.normalize();
    pos.multiplyScalar(LDU_TO_STUD);
    const partScale = extractPartScale(scale);
    return {
      ldrawId: effectiveId,
      colorCode: pl.colorCode,
      pos,
      quat,
      ...(partScale ? { scale: partScale } : {}),
    };
  });

  return finalizeMPDPlacements(projectPlacements, title || fallbackName, colorMap, onProgress);
}

/**
 * Shared placement-to-ProjectData finalizer (resting at y=0 + connection detection)
 * used by both browser importMPDToProject and Node test importMPDNode.
 */
export async function finalizeMPDPlacements(
  placements: Array<{ ldrawId: string; colorCode: string; pos: THREE.Vector3; quat: THREE.Quaternion; scale?: Vec3 }>,
  name: string,
  colorMap?: Map<string, { hex: string; opacity: number }>,
  onProgress?: (loaded: number, total: number, stage?: string) => void
): Promise<ProjectData> {
  const partInstances: PartInstance[] = [];
  let minY = Infinity;

  for (const pl of placements) {
    const def = ensureLDrawPartRegistered(pl.ldrawId);
    const colorInfo = colorMap?.get(pl.colorCode) ?? { hex: '#a0a5a9', opacity: 1.0 };

    const instance: PartInstance = {
      id: crypto.randomUUID(),
      partId: def.id,
      name: def.name,
      position: [pl.pos.x, pl.pos.y, pl.pos.z] as Vec3,
      quaternion: [pl.quat.x, pl.quat.y, pl.quat.z, pl.quat.w] as Quat,
      ...(pl.scale ? { scale: pl.scale } : {}),
      color: colorInfo.hex,
      opacity: colorInfo.opacity < 1.0 ? colorInfo.opacity : undefined,
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    };
    partInstances.push(instance);

    minY = Math.min(minY, getPartWorldBounds(instance, getPartDefinition(def.id) ?? def).min.y);
  }

  // Rest model cleanly on the grid plane
  if (Number.isFinite(minY)) {
    const liftY = -minY;
    for (const p of partInstances) {
      p.position[1] += liftY;
    }
  }

  // Discover how the parts are joined (pins in holes, axles in bores, meshing gears)
  onProgress?.(80, 100, 'Detecție conexiuni…');
  await yieldFrame();
  const mates = detectSceneConnections(partInstances);

  const now = new Date().toISOString();
  return {
    version: '2.0.0',
    id: crypto.randomUUID(),
    name,
    createdAt: now,
    updatedAt: now,
    scene: {
      parts: partInstances,
      groups: [],
      connections: mates.connections,
    },
  };
}
