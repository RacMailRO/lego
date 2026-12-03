import * as THREE from 'three';
import type { FlexPathPoint, GroupInstance, PartInstance, ProjectData, Quat, Vec3 } from '../core/types';
import { yieldFrame } from '../core/yieldFrame';
import { parametrizeFlexMembers } from '../flex/flexPath';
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

/** LDCad path (hose / cable / flex axle / chain) found while expanding submodels. */
export interface RawFlexPath {
  name: string;
  /** World matrix (LDraw coordinates) of the path submodel instance */
  matrix: THREE.Matrix4;
  looped: boolean;
  points: Array<{ posOri: number[]; prevCPDist: number; nextCPDist: number }>;
  /** Placement index range [start, end) of the parts generated for this path */
  start: number;
  end: number;
}

/** Scene-space flexible path plus the placement indices of its member parts. */
export interface SceneFlexPath {
  name: string;
  looped: boolean;
  points: FlexPathPoint[];
  up: Vec3;
  memberIndices: number[];
}

const LDU_TO_STUD = 0.05;
const RX_180 = new THREE.Matrix4().makeRotationX(Math.PI);

const normName = (s: string) => s.trim().replace(/\\/g, '/').toLowerCase();
/** Some authoring tools write submodel references with different inner spacing than the FILE line. */
const collapseName = (s: string) => normName(s).replace(/\s+/g, ' ');

/** Display names for parts synthesized from inline submodel geometry (see parseMPDText). */
export const inlinePartNames = new Map<string, string>();

/** Extracts non-unit LDraw placement scale when a part matrix stretches beyond tolerance. */
export function extractPartScale(scale: THREE.Vector3): Vec3 | undefined {
  const hasScale =
    Math.abs(scale.x - 1) > 0.005 ||
    Math.abs(scale.y - 1) > 0.005 ||
    Math.abs(scale.z - 1) > 0.005;
  return hasScale ? [Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z)] : undefined;
}

/** A submodel holding an LDCad path (flexible axle, rubber band, hose) and its generated content. */
function isGeneratedPath(lines: string[]): boolean {
  return lines.some((l) => /^0\s+!LDCAD\s+(?:CONTENT\s+\[type=path\]|GENERATED)\b/i.test(l));
}

/** File a type 1 line refers to, with its inner spacing kept. */
function lineRef(line: string): string {
  return (line.match(/^1(?:\s+\S+){13}\s+(.+)$/)?.[1] ?? '').trim().replace(/\\/g, '/');
}

function parseLDCadPathPoints(lines: string[]): RawFlexPath['points'] {
  const pts: RawFlexPath['points'] = [];
  for (const line of lines) {
    if (!/^0\s+!LDCAD\s+PATH_POINT\b/i.test(line)) continue;
    const posOri = line
      .match(/\[posOri=([^\]]+)\]/i)?.[1]
      .trim()
      .split(/\s+/)
      .map(Number);
    if (!posOri || posOri.length !== 12 || posOri.some((n) => !Number.isFinite(n))) continue;
    const prev = parseFloat(line.match(/\[prevCPDist=([^\]]+)\]/i)?.[1] ?? '0');
    const next = parseFloat(line.match(/\[nextCPDist=([^\]]+)\]/i)?.[1] ?? '0');
    pts.push({
      posOri,
      prevCPDist: Number.isFinite(prev) ? prev : 0,
      nextCPDist: Number.isFinite(next) ? next : 0,
    });
  }
  return pts;
}

/**
 * Parses an LDraw .mpd or .ldr text file into flat part placements in LDraw coordinates.
 * Embedded .dat subfiles (unofficial parts like tires, grilles, stickers) are preserved as parts
 * and registered in memory for LDrawLoader. Raw triangles/quads written directly inside a
 * submodel (LDCad-generated spring coils, inline ribbed hoses, Power Functions cables) become
 * one synthesized part per submodel. LDCad paths are reported in `flexPaths` so the importer
 * can turn them into editable flexible elements.
 */
export function parseMPDText(text: string): {
  title: string;
  placements: RawPlacement[];
  embeddedDatFiles: Map<string, string>;
  flexPaths: RawFlexPath[];
} {
  const lines = text.split(/\r?\n/);
  const submodels = new Map<string, string[]>();
  const fileDisplayNames = new Map<string, string>();
  const embeddedDatFiles = new Map<string, string>();
  let mainModelName: string | null = null;
  let currentFile = '__MAIN__';
  let title = 'Model LDraw Importat';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const fileMatch = line.match(/^0\s+FILE\s+(.+)$/i);
    if (fileMatch) {
      currentFile = normName(fileMatch[1]);
      if (!mainModelName) mainModelName = currentFile;
      if (!submodels.has(currentFile)) submodels.set(currentFile, []);
      fileDisplayNames.set(currentFile, fileMatch[1].trim());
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

  const collapsedIndex = new Map<string, string>();
  for (const key of submodels.keys()) {
    if (!key.endsWith('.dat')) collapsedIndex.set(collapseName(key), key);
  }
  /** Submodel to recurse into, or null when the reference is a part (.dat subfiles are parts!) */
  const resolveSubmodel = (ref: string): string | null => {
    const key = normName(ref);
    if (submodels.has(key)) return key.endsWith('.dat') ? null : key;
    return collapsedIndex.get(collapseName(ref)) ?? null;
  };

  // Register any embedded .dat subfiles so LDrawLoader can resolve unofficial parts
  for (const [key, modelLines] of submodels.entries()) {
    if (key.endsWith('.dat')) {
      embeddedDatFiles.set(key, modelLines.join('\n'));
    }
  }

  // Inline geometry inside (non-.dat) submodels -> one synthesized part per submodel
  const inlinePartIds = new Map<string, string>();
  const foldedPathModels = new Set<string>();
  for (const [key, modelLines] of submodels.entries()) {
    if (key.endsWith('.dat')) continue;
    if (!modelLines.some((l) => /^[34]\s/.test(l))) continue;
    // An LDCad path's generated content (flexible axle, rubber band, hose) is one piece: its
    // sub-file references (axle segments "s\faxle1.dat", end studs) are part of the mesh, not
    // parts of their own
    const generated = isGeneratedPath(modelLines);
    if (generated) foldedPathModels.add(key);
    const geom = modelLines.filter(
      (l) =>
        /^[234]\s/.test(l) ||
        /^0\s+BFC\b/i.test(l) ||
        // The path's wrap circles say where a rubber band is looped (simulation/rubberBands.ts)
        /^0\s+!LDCAD\s+PATH_POINT\b/i.test(l) ||
        (generated && /^1\s/.test(l) && !resolveSubmodel(lineRef(l)))
    );
    const base = key.replace(/\.(ldr|mpd)$/i, '');
    const partId = `${base}__inline`;
    const display = (fileDisplayNames.get(key) ?? base).replace(/\.(ldr|mpd)$/i, '');
    const shortName = display.replace(/^\S+\s+-\s+/, '');
    const label = /springmesh/i.test(key)
      ? 'Arc amortizor'
      : /rubber_?band/i.test(key)
        ? 'Elastic'
        : /hose/i.test(key)
        ? 'Furtun flexibil'
        : /powerfunc|cable/i.test(key)
          ? 'Cablu flexibil'
          : modelLines.some((l) => /!LDCAD\s+CONTENT\s+\[type=path\]/i.test(l))
            ? 'Element flexibil'
            : 'Geometrie generată';
    const displayName = `${label} · ${shortName}`;
    inlinePartNames.set(partId.toLowerCase(), displayName);
    inlinePartIds.set(key, partId);
    embeddedDatFiles.set(
      `${partId}.dat`,
      [`0 ${displayName}`, `0 Name: ${partId}.dat`, '0 !LDRAW_ORG Unofficial_Part', ...geom].join('\n')
    );
  }

  const rootKey = mainModelName ?? '__MAIN__';
  const placements: RawPlacement[] = [];
  const flexPaths: RawFlexPath[] = [];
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

    const start = placements.length;
    const inlineId = inlinePartIds.get(modelKey);
    if (inlineId) {
      placements.push({
        ldrawId: inlineId,
        colorCode: parentColor,
        matrix: parentMatrix.clone(),
        step: buildStep,
        submodel: modelKey,
      });
      stepHasParts = true;
    }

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
      // Keep the reference's original inner spacing (split/join would collapse double spaces)
      const refName = (line.match(/^1(?:\s+\S+){13}\s+(.+)$/)?.[1] ?? parts.slice(14).join(' '))
        .trim()
        .replace(/\\/g, '/');

      const localMat = new THREE.Matrix4().set(
        a, b, c, x,
        d, e, f, y,
        g, h, i, z,
        0, 0, 0, 1
      );
      const worldMat = parentMatrix.clone().multiply(localMat);

      const subKey = resolveSubmodel(refName);
      // already inside the path's synthesized mesh
      if (!subKey && foldedPathModels.has(modelKey)) continue;
      if (subKey) {
        closeStep();
        expandSubmodel(subKey, worldMat, colorCode, depth + 1);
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

    // LDCad path generated as real parts (not an inline mesh) -> editable flexible element
    if (!inlineId && modelLines.some((l) => /^0\s+!LDCAD\s+CONTENT\s+\[type=path\]/i.test(l))) {
      const points = parseLDCadPathPoints(modelLines);
      if (points.length >= 2 && placements.length > start) {
        flexPaths.push({
          name: (fileDisplayNames.get(modelKey) ?? modelKey).replace(/\.(ldr|mpd)$/i, ''),
          matrix: parentMatrix.clone(),
          looped: modelLines.some((l) => /!LDCAD\s+CONTENT\b.*\[looped=true\]/i.test(l)),
          points,
          start,
          end: placements.length,
        });
      }
    }
  }

  expandSubmodel(rootKey, new THREE.Matrix4(), '14');
  return { title, placements, embeddedDatFiles, flexPaths };
}

/**
 * Converts LDCad path points (submodel-local LDraw coordinates) to scene coordinates.
 * The path leaves each point along the point orientation's -Y axis.
 */
export function toSceneFlexPaths(raw: RawFlexPath[]): SceneFlexPath[] {
  return raw.map((r) => {
    const toScene = RX_180.clone().multiply(r.matrix);
    const rot = new THREE.Matrix3().setFromMatrix4(toScene);
    const scale = new THREE.Vector3().setFromMatrixScale(r.matrix).x || 1;
    let up: Vec3 = [0, 1, 0];
    const points = r.points.map((p, idx) => {
      const [x, y, z, , b, c, , e, f, , h, i] = p.posOri;
      const pos = new THREE.Vector3(x, y, z).applyMatrix4(toScene).multiplyScalar(LDU_TO_STUD);
      const tangent = new THREE.Vector3(-b, -e, -h).applyMatrix3(rot).normalize();
      if (idx === 0) {
        const z0 = new THREE.Vector3(c, f, i).applyMatrix3(rot).normalize();
        up = [z0.x, z0.y, z0.z];
      }
      return {
        position: [pos.x, pos.y, pos.z] as Vec3,
        tangent: [tangent.x, tangent.y, tangent.z] as Vec3,
        prevDist: p.prevCPDist * LDU_TO_STUD * scale,
        nextDist: p.nextCPDist * LDU_TO_STUD * scale,
      };
    });
    const memberIndices: number[] = [];
    for (let k = r.start; k < r.end; k++) memberIndices.push(k);
    return { name: r.name, looped: r.looped, points, up, memberIndices };
  });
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
  const { title, placements, embeddedDatFiles, flexPaths } = parseMPDText(mpdText);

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
      step: pl.step,
      submodel: pl.submodel,
    };
  });

  return finalizeMPDPlacements(
    projectPlacements,
    title || fallbackName,
    colorMap,
    onProgress,
    toSceneFlexPaths(flexPaths)
  );
}

/**
 * Turns each LDCad path into a group carrying its editable path; members get their path
 * parameters. Paths whose parts do not follow our Bezier reconstruction stay plain parts
 * (editing them would make the parts jump).
 */
function buildFlexGroups(parts: PartInstance[], flexPaths: SceneFlexPath[]): GroupInstance[] {
  const groups: GroupInstance[] = [];
  for (const fp of flexPaths) {
    const members = fp.memberIndices.map((i) => parts[i]).filter((p) => p && !p.groupId);
    if (members.length === 0) continue;
    const { restLength, params } = parametrizeFlexMembers(fp.points, fp.up, fp.looped, members);
    if (!(restLength > 0.05)) continue;
    const offsets = params.map((p) => Math.hypot(p.local[12], p.local[13], p.local[14]));
    const meanOffset = offsets.reduce((a, b) => a + b, 0) / offsets.length;
    if (meanOffset > FLEX_MAX_MEAN_OFFSET) continue;
    const gid = crypto.randomUUID();
    members.forEach((m, k) => {
      m.groupId = gid;
      m.flexParam = params[k];
    });
    const shortName = fp.name.replace(/^\S+\s+-\s+/, '');
    groups.push({
      id: gid,
      name: `Flexibil · ${shortName}`,
      partIds: members.map((m) => m.id),
      parentId: null,
      flex: {
        points: fp.points,
        originalPoints: fp.points,
        up: fp.up,
        originalUp: fp.up,
        ...(fp.looped ? { looped: true } : {}),
        restLength,
      },
    });
  }
  return groups;
}

/** Max mean distance (studs) of a path's parts from the reconstructed curve to accept it as editable. */
export const FLEX_MAX_MEAN_OFFSET = 0.6;

/**
 * Shared placement-to-ProjectData finalizer (resting at y=0 + connection detection)
 * used by both browser importMPDToProject and Node test importMPDNode.
 */
export async function finalizeMPDPlacements(
  placements: Array<{
    ldrawId: string;
    colorCode: string;
    pos: THREE.Vector3;
    quat: THREE.Quaternion;
    scale?: Vec3;
    step?: number;
    submodel?: string;
  }>,
  name: string,
  colorMap?: Map<string, { hex: string; opacity: number }>,
  onProgress?: (loaded: number, total: number, stage?: string) => void,
  flexPaths: SceneFlexPath[] = []
): Promise<ProjectData> {
  const partInstances: PartInstance[] = [];
  let minY = Infinity;

  for (const pl of placements) {
    const def = ensureLDrawPartRegistered(
      pl.ldrawId,
      inlinePartNames.get(pl.ldrawId.replace(/__mirror_x$/, '').toLowerCase())
    );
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
      ...(pl.step !== undefined ? { buildStep: pl.step } : {}),
      ...(pl.submodel ? { submodel: pl.submodel } : {}),
    };
    partInstances.push(instance);

    minY = Math.min(minY, getPartWorldBounds(instance, getPartDefinition(def.id) ?? def).min.y);
  }

  // Rest model cleanly on the grid plane
  const liftY = Number.isFinite(minY) ? -minY : 0;
  if (liftY !== 0) {
    for (const p of partInstances) {
      p.position[1] += liftY;
    }
  }
  const groups = buildFlexGroups(
    partInstances,
    flexPaths.map((fp) => ({
      ...fp,
      points: fp.points.map((pt) => ({
        ...pt,
        position: [pt.position[0], pt.position[1] + liftY, pt.position[2]] as Vec3,
      })),
    }))
  );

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
      groups,
      connections: mates.connections,
    },
  };
}
