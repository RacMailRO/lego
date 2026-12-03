import * as THREE from 'three';
import type { PartInstance } from '../core/types';
import { getPartDefinition } from '../parts/library';

/**
 * Stepped LDraw MPD writer: the inverse of src/ldraw/mpdImporter.ts placement math
 * (scene = RX180 · M_ldraw · RX180, 1 stud = 20 LDU, `__mirror_x` ids = X-mirrored parts).
 * Used by PDF Assisted Build to export one `0 STEP` per instruction step.
 */

const STUD_TO_LDU = 20;
const RX_180 = new THREE.Matrix4().makeRotationX(Math.PI);
const MIRROR_SUFFIX = '__mirror_x';

export interface MpdStepGroup {
  /** Optional comment written before the step's parts, e.g. "PDF step 3". */
  label?: string;
  partIds: string[];
}

export interface MpdExportOptions {
  title: string;
  author?: string;
  steps: MpdStepGroup[];
  /** LDraw colour code for a part instance (number or string such as "0x2RRGGBB"). */
  colorCodeFor: (part: PartInstance) => number | string;
  /** Parts not listed in any step go into a final step (default true). */
  includeUnassigned?: boolean;
  /**
   * Text of a part file the model references that a standard LDraw library lacks (custom or
   * inline geometry from an imported .mpd), or null: such files are written into the .mpd.
   */
  embeddedFile?: (name: string) => string | null;
  /**
   * Write remodelled LDraw parts under their older file name (default true), so editors with
   * an older parts library (BrickLink Studio 2.0) recognise them; see LEGACY_PART_FILES.
   */
  legacyPartIds?: boolean;
}

/**
 * "Type 2" remodels LDraw added since 2022 → the original file of the same LEGO element
 * (the BrickLink number in the remodel's !KEYWORDS). Same origin and axis, so the
 * placement line stays valid. BrickLink Studio 2.0 ships none of the remodels and shows
 * them as empty boxes.
 */
export const LEGACY_PART_FILES: Record<string, string> = {
  '61332.dat': '2780.dat', // Technic Pin with Friction
  '42924.dat': '6558.dat', // Technic Pin Long with Friction
  '39888.dat': '32556.dat', // Technic Pin Long without Friction
  '44874.dat': '87082.dat', // Technic Pin Long with Pin Hole
  '65304.dat': '32054.dat', // Technic Pin Long with Stop Bush
  '65487.dat': '15100.dat', // Technic Pin with Friction with Perpendicular Pin Hole
  '42135.dat': '32039.dat', // Technic Connector (Axle/Bush)
};

function withLegacyPartFile(line: string | null, enabled: boolean): string | null {
  if (!line || !enabled) return line;
  const at = line.lastIndexOf(' ');
  const legacy = LEGACY_PART_FILES[line.slice(at + 1).toLowerCase()];
  return legacy ? line.slice(0, at + 1) + legacy : line;
}

function fmt(n: number): string {
  const r = Math.round(n * 10000) / 10000;
  if (Object.is(r, -0) || Math.abs(r) < 1e-9) return '0';
  return String(r);
}

/** LDraw part file name (without .dat) and whether the instance is an X-mirrored variant. */
export function ldrawFileForPart(part: PartInstance): { file: string; mirrored: boolean } | null {
  let id: string;
  if (part.partId.startsWith('ldraw-')) id = part.partId.slice('ldraw-'.length);
  else {
    // built-in library parts drawn from an LDraw file
    const spec = getPartDefinition(part.partId)?.geometrySpec;
    if (spec?.kind !== 'ldraw') return null;
    id = spec.ldrawId.replace(/\.dat$/i, '');
  }
  const mirrored = id.endsWith(MIRROR_SUFFIX);
  if (mirrored) id = id.slice(0, -MIRROR_SUFFIX.length);
  return { file: `${id}.dat`, mirrored };
}

/** Builds the LDraw-space 4×4 matrix (LDU) for a scene part instance. */
export function partToLDrawMatrix(part: PartInstance, mirrored: boolean): THREE.Matrix4 {
  const pos = new THREE.Vector3(...part.position).multiplyScalar(STUD_TO_LDU);
  const quat = new THREE.Quaternion(...part.quaternion).normalize();
  // `scale` is optional and only present on stretched parts (newer PartInstance shape)
  const partScale = (part as PartInstance & { scale?: [number, number, number] }).scale;
  const scale = partScale ? new THREE.Vector3(...partScale) : new THREE.Vector3(1, 1, 1);
  const proper = new THREE.Matrix4().compose(pos, quat, scale);
  const scene = mirrored ? proper.multiply(new THREE.Matrix4().makeScale(-1, 1, 1)) : proper;
  return RX_180.clone().multiply(scene).multiply(RX_180);
}

export function partToLDrawLine(part: PartInstance, colorCode: number | string): string | null {
  const ref = ldrawFileForPart(part);
  if (!ref) return null;
  const e = partToLDrawMatrix(part, ref.mirrored).elements; // column-major
  // LDraw: 1 colour x y z a b c d e f g h i file  (row-major 3×3)
  const values = [e[12], e[13], e[14], e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]];
  return `1 ${colorCode} ${values.map(fmt).join(' ')} ${ref.file}`;
}

export function exportPartsToSteppedMPD(parts: PartInstance[], opts: MpdExportOptions): string {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const fileName = `${opts.title.replace(/[^\w.-]+/g, '_') || 'model'}.ldr`;
  const out: string[] = [
    `0 FILE ${fileName}`,
    `0 ${opts.title}`,
    `0 Name: ${fileName}`,
    `0 Author: ${opts.author ?? 'Technic Studio 3D'}`,
    '',
  ];
  const used = new Set<string>();
  const writeStep = (label: string | undefined, ids: string[]) => {
    const lines: string[] = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (!p || used.has(id)) continue;
      const line = withLegacyPartFile(partToLDrawLine(p, opts.colorCodeFor(p)), opts.legacyPartIds !== false);
      if (!line) continue;
      used.add(id);
      lines.push(line);
    }
    if (lines.length === 0) return;
    if (label) out.push(`0 // ${label}`);
    out.push(...lines, '0 STEP');
  };
  for (const step of opts.steps) writeStep(step.label, step.partIds);
  if (opts.includeUnassigned !== false) {
    writeStep(
      'unassigned parts',
      parts.map((p) => p.id).filter((id) => !used.has(id))
    );
  }
  out.push('0 NOFILE', '');
  if (opts.embeddedFile) {
    out.push(...embeddedFileBlocks(parts.filter((p) => used.has(p.id)), opts.embeddedFile));
  }
  return out.join('\r\n');
}

/** Sub-file names a part file refers to (type 1 lines). */
function subFileRefs(text: string): string[] {
  const refs: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] === '1' && t.length >= 15) refs.push(t.slice(14).join(' '));
  }
  return refs;
}

/** "0 FILE" blocks for the embedded part files the parts use, and the embedded files those use. */
function embeddedFileBlocks(parts: PartInstance[], lookup: (name: string) => string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const queue = parts.map((p) => ldrawFileForPart(p)?.file).filter((f): f is string => !!f);
  while (queue.length > 0) {
    const name = queue.shift() as string;
    const key = name.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const text = lookup(name);
    if (text === null) continue;
    const body = text.split(/\r?\n/).filter((l) => !/^0\s+(NO)?FILE\b/i.test(l));
    out.push(`0 FILE ${name}`, ...body, '0 NOFILE', '');
    queue.push(...subFileRefs(text));
  }
  return out;
}
