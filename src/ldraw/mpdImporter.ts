import * as THREE from 'three';
import type { PartInstance, ProjectData, Quat, Vec3 } from '../core/types';
import { ensureLDrawPartRegistered } from '../parts/library';
import { detectSceneConnections } from '../simulation/sceneMates';
import { ensureConnectorsExtracted, registerEmbeddedConnectorSources } from './connectorRegistry';
import {
  getLDrawCenterOffset,
  getLDrawColorInfo,
  getMirroredLDrawPartGeometry,
  loadLDrawPartGeometry,
  registerEmbeddedLDrawFiles,
} from './ldrawLoader';

interface RawPlacement {
  ldrawId: string;
  colorCode: string;
  matrix: THREE.Matrix4;
}

const LDU_TO_STUD = 0.05;
const RX_180 = new THREE.Matrix4().makeRotationX(Math.PI);

/**
 * Parses an LDraw .mpd or .ldr text file into flat part placements in LDraw coordinates.
 * Embedded .dat subfiles (unofficial parts like tires, grilles, stickers) are preserved as parts
 * and registered in memory for LDrawLoader.
 */
function parseMPDText(text: string): {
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

  function expandSubmodel(modelKey: string, parentMatrix: THREE.Matrix4, parentColor: string, depth = 0) {
    if (depth > 16) return;
    const modelLines = submodels.get(modelKey);
    if (!modelLines) return;

    for (const line of modelLines) {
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
        expandSubmodel(refLower, worldMat, colorCode, depth + 1);
      } else {
        const cleanId = refName.replace(/\.dat$/i, '');
        placements.push({
          ldrawId: cleanId,
          colorCode,
          matrix: worldMat,
        });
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
  onProgress?: (loaded: number, total: number) => void
): Promise<ProjectData> {
  const { title, placements, embeddedDatFiles } = parseMPDText(mpdText);

  if (embeddedDatFiles.size > 0) {
    registerEmbeddedLDrawFiles(embeddedDatFiles);
    registerEmbeddedConnectorSources(embeddedDatFiles);
  }

  // Deduplicate unique part IDs and color codes
  const uniquePartIds = Array.from(new Set(placements.map((p) => p.ldrawId)));
  const uniqueColors = Array.from(new Set(placements.map((p) => p.colorCode)));

  const total = Math.max(uniquePartIds.length, 1);
  let loaded = 0;
  onProgress?.(0, total);

  // Preload geometries in batches of 16
  for (let i = 0; i < uniquePartIds.length; i += 16) {
    const batch = uniquePartIds.slice(i, i + 16);
    await Promise.all(
      batch.map((id) =>
        loadLDrawPartGeometry(id)
          .catch(() => {
            // Ignore missing optional subparts
          })
          .finally(() => {
            loaded++;
            onProgress?.(loaded, total);
          })
      )
    );
  }

  // Parts outside the pre-generated connector data (unofficial or MPD-embedded) are extracted now
  await ensureConnectorsExtracted(uniquePartIds);

  const colorMap = new Map<string, { hex: string; opacity: number }>();
  await Promise.all(
    uniqueColors.map(async (code) => {
      colorMap.set(code, await getLDrawColorInfo(code));
    })
  );

  const partInstances: PartInstance[] = [];
  let minY = Infinity;

  const mirrorXMat = new THREE.Matrix4().makeScale(-1, 1, 1);

  for (const pl of placements) {
    // Convert LDraw matrix (Y-down, LDU) -> Scene matrix (Y-up, stud pitch)
    const sceneMat = RX_180.clone().multiply(pl.matrix).multiply(RX_180);
    const isMirrored = sceneMat.determinant() < 0;
    const properMat = isMirrored ? sceneMat.clone().multiply(mirrorXMat) : sceneMat;

    let effectiveId = pl.ldrawId;
    if (isMirrored) {
      await getMirroredLDrawPartGeometry(pl.ldrawId).catch(() => {});
      effectiveId = `${pl.ldrawId}__mirror_x`;
    }

    const def = ensureLDrawPartRegistered(effectiveId);

    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    properMat.decompose(pos, quat, scale);

    quat.normalize();
    pos.multiplyScalar(LDU_TO_STUD);

    // Compensate for the geometry bounding-box centering applied in ldrawLoader
    const centerOffset = getLDrawCenterOffset(
      def.geometrySpec.kind === 'ldraw' ? def.geometrySpec.ldrawId : effectiveId
    );
    centerOffset.applyQuaternion(quat);
    pos.add(centerOffset);

    minY = Math.min(minY, pos.y);

    const colorInfo = colorMap.get(pl.colorCode) ?? { hex: '#a0a5a9', opacity: 1.0 };

    partInstances.push({
      id: crypto.randomUUID(),
      partId: def.id,
      name: def.name,
      position: [pos.x, pos.y, pos.z] as Vec3,
      quaternion: [quat.x, quat.y, quat.z, quat.w] as Quat,
      color: colorInfo.hex,
      opacity: colorInfo.opacity < 1.0 ? colorInfo.opacity : undefined,
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    });
  }

  // Rest model cleanly on the grid plane
  if (Number.isFinite(minY)) {
    const liftY = -minY + 1.2;
    for (const p of partInstances) {
      p.position[1] += liftY;
    }
  }

  // Discover how the parts are joined (pins in holes, axles in bores, meshing gears)
  const mates = detectSceneConnections(partInstances);

  const now = new Date().toISOString();
  return {
    version: '1.0.0',
    id: crypto.randomUUID(),
    name: title || fallbackName,
    createdAt: now,
    updatedAt: now,
    scene: {
      parts: partInstances,
      groups: [],
      connections: mates.connections,
    },
  };
}
