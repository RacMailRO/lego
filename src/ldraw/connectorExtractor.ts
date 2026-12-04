/**
 * Extracts physical connectors (pin holes, axle bores, pins, axles, gears, balls, studs)
 * from an LDraw part by walking its sub-file tree and recognising the standard connector
 * primitives. Pure module: no DOM, no three.js, so it runs both in Node (build script)
 * and in the browser (on-demand extraction for unknown or MPD-embedded parts).
 *
 * Output frame: the part's own LDraw origin, converted to Studio units
 * (1 unit = 20 LDU, Y and Z flipped). Callers subtract the geometry centre offset.
 */

export type Vec3T = [number, number, number];

export type ExtractedConnectorKind =
  | 'pin_hole'
  | 'axle_bore'
  | 'pin_male'
  | 'axle_shaft'
  | 'ball_stud'
  | 'ball_socket'
  | 'stud'
  /** Stud receptacle on the underside of a System part (from its footprint). */
  | 'anti_stud'
  /** A tyre and the wheel rim it is pulled onto. */
  | 'tyre'
  | 'rim'
  | 'gear'
  /** Smooth sliding fit: a piston (slider) in its cylinder (slider_bore). Declared by overrides. */
  | 'slider'
  | 'slider_bore'
  /** Coaxial lead screw / nut coupling inside a linear actuator. Declared by overrides. */
  | 'lead_screw'
  | 'screw_nut'
  /** Splined dog-clutch engagement (driving ring <-> clutch gear). Declared by overrides. */
  | 'clutch_male'
  | 'clutch_female'
  /** A clip (hand, flag clip) and the bar it grips: origin on the gripped bar's axis, axis along it. */
  | 'clip';

/** `knob`: 4-knob wheel (32072), meshes only with another knob wheel at 90 degrees. */
export type GearType = 'spur' | 'bevel' | 'double_bevel' | 'crown' | 'worm' | 'rack' | 'knob';

export interface GearInfo {
  teeth: number;
  type: GearType;
  /** Pitch radius in stud units (module 1 mm => teeth / 16). 0 for racks. */
  pitchRadius: number;
}

export interface ExtractedConnector {
  id: string;
  kind: ExtractedConnectorKind;
  /** Centre of the connector segment (or ball / gear centre). */
  origin: Vec3T;
  /** Unit axis. For pins it points from the base (collar) to the tip. */
  axis: Vec3T;
  /** Length along the axis in stud units; 0 for balls and gears. */
  length: number;
  /** Ball radius in stud units. */
  radius?: number;
  /** Friction pin. */
  friction?: boolean;
  /** Axial stops at the negative / positive end of the axis (pin collars). */
  stops?: { neg: boolean; pos: boolean };
  gear?: GearInfo;
  /** Racks only: direction the teeth point. */
  up?: Vec3T;
  /** True on constant-velocity ball/socket connectors to enforce 1:1 homokinetic spin across the joint. */
  cv?: boolean;
  /** Lead-screw linear advance in studs per radian (for `lead_screw`). */
  leadPitch?: number;
  /**
   * Open fork (universal-joint ears): the cross is held by the fork, not centred by a bore, so
   * hand-built models often leave it a few degrees / a fraction of a stud off. Mates accept it
   * within MATE_TOLERANCE.looseFitCos / looseFitAxisDistance.
   */
  looseFit?: boolean;
  /** `looseFit` forks: the fork's own shaft axis, along which it drives the cross. */
  shaftAxis?: Vec3T;
  /** When true on `slider_bore`, enforces physical retraction/extension limits from slider & bore extents. */
  boundedStroke?: boolean;
  source: 'primitive' | 'geometry' | 'description' | 'override' | 'lego_primitive';
}

export interface PartConnectors {
  description: string;
  connectors: ExtractedConnector[];
  /** Referenced sub-files that could not be read. */
  missing: string[];
}

export type LDrawFileReader = (name: string) => string | null | Promise<string | null>;

const LDU_TO_STUD = 0.05;

/** 3x4 affine matrix, row-major: [a b c x, d e f y, g h i z]. */
type Mat = number[];
type V3 = [number, number, number];

const IDENTITY: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

function mul(A: Mat, B: Mat): Mat {
  const r = new Array<number>(12);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      r[i * 4 + j] = A[i * 4] * B[j] + A[i * 4 + 1] * B[4 + j] + A[i * 4 + 2] * B[8 + j];
    }
    r[i * 4 + 3] = A[i * 4] * B[3] + A[i * 4 + 1] * B[7] + A[i * 4 + 2] * B[11] + A[i * 4 + 3];
  }
  return r;
}

const tp = (M: Mat, p: V3): V3 => [
  M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + M[3],
  M[4] * p[0] + M[5] * p[1] + M[6] * p[2] + M[7],
  M[8] * p[0] + M[9] * p[1] + M[10] * p[2] + M[11],
];
const td = (M: Mat, d: V3): V3 => [
  M[0] * d[0] + M[1] * d[1] + M[2] * d[2],
  M[4] * d[0] + M[5] * d[1] + M[6] * d[2],
  M[8] * d[0] + M[9] * d[1] + M[10] * d[2],
];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scl = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3): number => Math.sqrt(dot(a, a));
const norm = (a: V3): V3 => {
  const l = len(a);
  return l > 1e-12 ? scl(a, 1 / l) : [0, 0, 0];
};

interface ParsedLdcadSnap {
  kind: SegmentKind | 'ball_stud' | 'ball_socket' | 'clip';
  m: Mat;
  /** Local segment endpoints (in LDU, relative to `m`). */
  a: V3;
  b: V3;
  radius?: number;
}

interface ParsedFile {
  description: string;
  refs: Array<{ m: Mat; name: string; invert: boolean }>;
  ldcadSnaps: ParsedLdcadSnap[];
  /** Bounding box of this file's own polygons, or null when it has none. */
  ownBox: number[] | null;
  /** This file's own polygon vertices, flat x,y,z. */
  verts: number[];
  /** Each own line / triangle / quad: its first vertex (index into `verts` / 3) and vertex count */
  polys: Array<[start: number, count: number]>;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\\/g, '/');
}

/** Primitive name without resolution prefix and extension, e.g. "48/4-4cyli.dat" -> "4-4cyli". */
function baseName(name: string): string {
  return (
    normalizeName(name)
      .replace(/^(48|8|s)\//, '')
      // Official-model (OMR) files embed copies of library files as "<set> - <name>.dat"
      .replace(/^[\w-]+ - /, '')
      .replace(/\.dat$/, '')
  );
}

function parseLdcadTag(line: string, name: string): string | null {
  const re = new RegExp(`\\[${name}=([^\\]]+)\\]`, 'i');
  return line.match(re)?.[1]?.trim() ?? null;
}

function parseLdcadMatrix(line: string): Mat {
  const posRaw = parseLdcadTag(line, 'pos')?.split(/\s+/).map(Number);
  const oriRaw = parseLdcadTag(line, 'ori')?.split(/\s+/).map(Number);
  const [x, y, z] =
    posRaw && posRaw.length >= 3 && posRaw.slice(0, 3).every(Number.isFinite) ? posRaw : [0, 0, 0];
  const [a, b, c, d, e, f, g, h, i] =
    oriRaw && oriRaw.length >= 9 && oriRaw.slice(0, 9).every(Number.isFinite)
      ? oriRaw
      : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  return [a, b, c, x, d, e, f, y, g, h, i, z];
}

function parseLdcadSnapInternal(line: string): ParsedLdcadSnap | null {
  const match = line.match(/^0\s+!LDCAD\s+(SNAP_CYL|SNAP_CLP|SNAP_GEN|SNAP_FGR)\b/i);
  if (!match) return null;
  const tag = match[1].toUpperCase();
  const gender = (parseLdcadTag(line, 'gender') ?? 'M').toUpperCase();
  const isFemale = gender === 'F';
  const m = parseLdcadMatrix(line);

  if (tag === 'SNAP_CLP') {
    if (!isFemale) return null;
    const lenTag = Number(parseLdcadTag(line, 'length'));
    const clipLen = Number.isFinite(lenTag) && lenTag > 0 ? lenTag : 8;
    const half = clipLen * 0.5;
    return { kind: 'clip', m, a: [0, -half, 0], b: [0, half, 0] };
  }

  if (tag === 'SNAP_GEN' || tag === 'SNAP_FGR') {
    const rTag = Number(parseLdcadTag(line, 'radius'));
    const secs = parseLdcadTag(line, 'secs') ?? '';
    const secMatch = secs.match(/\bR\s+([\d.]+)/i);
    const radius =
      Number.isFinite(rTag) && rTag > 0 ? rTag : secMatch ? parseFloat(secMatch[1]) : 0;
    if (radius >= 5 && radius <= 9.5) {
      return {
        kind: isFemale ? 'ball_socket' : 'ball_stud',
        m,
        a: [0, 0, 0],
        b: [0, 0, 0],
        radius,
      };
    }
    return null;
  }

  // SNAP_CYL
  const secs = parseLdcadTag(line, 'secs') ?? '';
  const typeTag = (parseLdcadTag(line, 'type') ?? '').toLowerCase();
  const centerTag = (parseLdcadTag(line, 'center') ?? '').toLowerCase() === 'true';
  let totalLen = 0;
  let mainR = 0;
  const tokens = secs.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; ) {
    const tok = tokens[i].toUpperCase();
    if ((tok === 'R' || tok === 'A' || tok === 'C') && i + 2 < tokens.length) {
      const r = parseFloat(tokens[i + 1]);
      const l = parseFloat(tokens[i + 2]);
      if (Number.isFinite(r) && Number.isFinite(l) && l > 0) {
        totalLen += l;
        if (mainR === 0 || (r >= 3.5 && r <= 6.5)) mainR = r;
      }
      i += 3;
      continue;
    }
    i++;
  }
  if (totalLen <= 0) totalLen = Number(parseLdcadTag(line, 'length')) || 20;
  if (mainR <= 0) {
    const rTag = Number(parseLdcadTag(line, 'radius'));
    mainR = Number.isFinite(rTag) && rTag > 0 ? rTag : 6;
  }
  const a: V3 = centerTag ? [0, -totalLen * 0.5, 0] : [0, 0, 0];
  const b: V3 = centerTag ? [0, totalLen * 0.5, 0] : [0, totalLen, 0];

  const isAxle = typeTag.includes('axle') || /\baxle\b|^C\s/i.test(secs);
  if (mainR >= 3.4 && mainR <= 4.6 && isFemale) {
    return { kind: 'clip', m, a, b };
  }
  if (mainR >= 5.3 && mainR <= 6.7) {
    const kind: SegmentKind = isAxle
      ? isFemale
        ? 'axle_bore'
        : 'axle_shaft'
      : isFemale
        ? 'pin_hole'
        : 'pin_male';
    return { kind, m, a, b };
  }
  return null;
}

/**
 * Parses a standalone `0 !LDCAD SNAP_*` meta line into Studio coordinates (`1 stud = 20 LDU`).
 */
export function parseLDCadSnapLine(line: string): Omit<ExtractedConnector, 'id'> | null {
  const snap = parseLdcadSnapInternal(line.trim());
  if (!snap) return null;
  const wa = tp(snap.m, snap.a);
  const wb = tp(snap.m, snap.b);
  if (snap.kind === 'ball_stud' || snap.kind === 'ball_socket') {
    return {
      kind: snap.kind,
      origin: toStudioPoint(wa),
      axis: [0, 1, 0],
      length: 0,
      ...(snap.radius ? { radius: round(snap.radius * LDU_TO_STUD) } : {}),
      source: 'primitive',
    };
  }
  const diff = sub(wb, wa);
  const l = len(diff);
  const dir = l > 1e-6 ? scl(diff, 1 / l) : norm(td(snap.m, [0, 1, 0]));
  const mid = scl(add(wa, wb), 0.5);
  return {
    kind: snap.kind,
    origin: toStudioPoint(mid),
    axis: snap.kind === 'pin_male' ? toStudioDir(dir) : canonicalAxis(toStudioDir(dir)),
    length: round(l * LDU_TO_STUD),
    source: 'primitive',
  };
}

function parseFile(text: string): ParsedFile {
  const refs: ParsedFile['refs'] = [];
  const ldcadSnaps: ParsedLdcadSnap[] = [];
  let description = '';
  let sawFirstLine = false;
  let invertNext = false;
  let box: number[] | null = null;
  const verts: number[] = [];
  const polys: Array<[number, number]> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const k = line.split(/\s+/);
    const type = k[0];

    if (type === '0') {
      // The description is the first comment line; MPD "0 FILE name" headers are skipped
      if (!sawFirstLine && !/^0\s+FILE\b/i.test(line)) {
        sawFirstLine = true;
        description = line.replace(/^0\s*/, '').trim();
      }
      if (k[1] === 'BFC' && k.includes('INVERTNEXT')) invertNext = true;
      if (k[1] === '!LDCAD' && /^SNAP_/i.test(k[2] ?? '')) {
        const snap = parseLdcadSnapInternal(line);
        if (snap) ldcadSnaps.push(snap);
      }
      continue;
    }
    sawFirstLine = true;

    if (type === '1' && k.length >= 15) {
      const n = k.slice(2, 14).map(Number);
      if (n.every(Number.isFinite)) {
        const [x, y, z, a, b, c, d, e, f, g, h, i] = n;
        refs.push({
          m: [a, b, c, x, d, e, f, y, g, h, i, z],
          name: normalizeName(k.slice(14).join(' ')),
          invert: invertNext,
        });
      }
      invertNext = false;
      continue;
    }

    if (type === '2' || type === '3' || type === '4') {
      const count = Number(type);
      const start = verts.length / 3;
      for (let v = 0; v < count; v++) {
        const px = Number(k[2 + v * 3]);
        const py = Number(k[3 + v * 3]);
        const pz = Number(k[4 + v * 3]);
        if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;
        verts.push(px, py, pz);
        if (!box) box = [px, py, pz, px, py, pz];
        else {
          box[0] = Math.min(box[0], px);
          box[1] = Math.min(box[1], py);
          box[2] = Math.min(box[2], pz);
          box[3] = Math.max(box[3], px);
          box[4] = Math.max(box[4], py);
          box[5] = Math.max(box[5], pz);
        }
      }
      const got = verts.length / 3 - start;
      if (got > 0) polys.push([start, got]);
      invertNext = false;
    }
  }
  return { description, refs, ldcadSnaps, ownBox: box, verts, polys };
}

type SegmentKind = 'pin_hole' | 'axle_bore' | 'axle_shaft' | 'pin_male';

interface PrimitiveSpec {
  kind: SegmentKind | 'tooth' | 'ball_stud' | 'ball_socket' | 'stud' | 'clip';
  /** Local axis of the primitive (index 1 = Y, 2 = Z). */
  axisIndex: 1 | 2;
  /** Shallow hole-end primitive: only marks where a hole surfaces. */
  holeEnd?: boolean;
  friction?: boolean;
  radius?: number;
}

/**
 * Maps an LDraw primitive name to the connector it represents.
 * `inverted` is the BFC inversion parity: an axle perimeter drawn inverted is a hole.
 */
function classifyPrimitive(base: string, inverted: boolean): PrimitiveSpec | null {
  if (/^peghole\d?$|^npeghol\d*$/.test(base)) return { kind: 'pin_hole', axisIndex: 1, holeEnd: true };
  if (base === 'beamhole' || /^connhol(e|2|3)$/.test(base) || /^wpinhole\d*$/.test(base)) {
    return { kind: 'pin_hole', axisIndex: 1 };
  }
  // "Axle Hole ... Perimeter" variants (reduced, semi-reduced, rounded) are always holes
  if (/^(axlehole|axlehol[0245679]|axl\d*hol\w*)$/.test(base)) {
    return { kind: 'axle_bore', axisIndex: 1 };
  }
  // The plain "Axle Perimeter" is the cross profile itself: a shaft, or a hole when inverted
  if (base === 'axlehol8') {
    return { kind: inverted ? 'axle_bore' : 'axle_shaft', axisIndex: 1 };
  }
  if (/^bush(0a?)?$/.test(base)) return { kind: 'axle_bore', axisIndex: 2 };
  if (/^(axle|axles|axleend2|axleend20)$/.test(base)) return { kind: 'axle_shaft', axisIndex: 1 };
  if (/^connect\d*$/.test(base)) return { kind: 'pin_male', axisIndex: 1, friction: false };
  if (/^confric\d*$/.test(base)) return { kind: 'pin_male', axisIndex: 1, friction: true };
  if (/^tooth/.test(base)) return { kind: 'tooth', axisIndex: 1 };
  if (base === 'joint8ball') return { kind: 'ball_stud', axisIndex: 1, radius: 8 };
  // Clip primitives sit on the axis of the bar they grip, which runs along their local Y
  if (/^clip\d+$/.test(base)) return { kind: 'clip', axisIndex: 1 };
  if (
    /^joint8socket\d$/.test(base) ||
    base === 'steerend' ||
    base === '2739as01' ||
    base === '32005s01' ||
    base === '32293s01'
  ) {
    return { kind: 'ball_socket', axisIndex: 1, radius: 8 };
  }
  if (/^stud(2|2a|a|el|6|6a|9|p01)?$/.test(base) || /^stud2?-logo\d?$/.test(base)) {
    return { kind: 'stud', axisIndex: 1 };
  }
  return null;
}

/** Files that never contain connectors: generic curved/flat primitives and connector detail parts. */
function isLeafPrimitive(base: string): boolean {
  return (
    /^\d+-\d+/.test(base) ||
    /^(rect|box|tri|stud|stu2|logo|empty|npeghol|peghole|beamhole|connhol|connect|confric|bush|axle|axl\d|wpin|tooth|joint8|steerend|clip\d|finger)/.test(
      base
    )
  );
}

interface RawSegment {
  kind: SegmentKind;
  a: V3;
  b: V3;
  source: 'primitive' | 'geometry';
  friction?: boolean;
  collar?: boolean;
}

interface RawTooth {
  name: string;
  o: V3;
  axes: [V3, V3, V3];
}

interface RawCollected {
  segments: RawSegment[];
  holeEnds: Array<{ p: V3; d: V3 }>;
  teeth: RawTooth[];
  balls: Array<{ kind: 'ball_stud' | 'ball_socket'; p: V3; r: number }>;
  studs: Array<{ p: V3; d: V3 }>;
  clips: Array<{ p: V3; d: V3 }>;
  ldcadSnaps: Array<{ kind: ParsedLdcadSnap['kind']; a: V3; b: V3; radius?: number }>;
  /** "Type 2" pins (2025+) are drawn from plain cylinders: these primitives mark their tips... */
  pinTips: V3[];
  /** ...and the radius-8 rings of their centre collar. */
  collarRings: V3[];
  frictionRibs: number;
  missing: Set<string>;
}

const HOLE_RADIUS_LDU = 6;

/**
 * "Type 2" Technic pins carry no connect*.dat shaft primitive: their tips end in
 * connectcollar*.dat and their centre collar is a radius-8 3-16cylo/3-16ring3 band.
 * Each pair of tips on one line becomes two pin_male segments, collar -> tip.
 */
function addType2PinSegments(out: RawCollected): void {
  if (out.pinTips.length < 2 || out.segments.some((s) => s.kind === 'pin_male')) return;
  const tips: V3[] = [];
  for (const p of out.pinTips) if (!tips.some((q) => len(sub(p, q)) < 0.5)) tips.push(p);
  const used = new Set<number>();
  for (let i = 0; i < tips.length; i++) {
    for (let j = i + 1; j < tips.length; j++) {
      if (used.has(i) || used.has(j)) continue;
      const span = sub(tips[j], tips[i]);
      const l = len(span);
      if (l < 20 || l > 200) continue;
      const d = scl(span, 1 / l);
      // The collar: rings lying on the pin axis between the tips; else the middle
      const ts = out.collarRings
        .map((r) => ({ t: dot(sub(r, tips[i]), d), off: len(sub(sub(r, tips[i]), scl(d, dot(sub(r, tips[i]), d)))) }))
        .filter((r) => r.off < 1 && r.t > 4 && r.t < l - 4)
        .map((r) => r.t);
      const tc = ts.length ? (Math.min(...ts) + Math.max(...ts)) / 2 : l / 2;
      const collar = add(tips[i], scl(d, tc));
      const friction = out.frictionRibs > 0;
      out.segments.push({ kind: 'pin_male', a: collar, b: tips[i], source: 'primitive', friction, collar: true });
      out.segments.push({ kind: 'pin_male', a: collar, b: tips[j], source: 'primitive', friction, collar: true });
      used.add(i);
      used.add(j);
    }
  }
}

export interface ConnectorExtractor {
  extract(fileName: string): Promise<PartConnectors>;
}

/**
 * Creates an extractor that caches parsed files and primitive extents across parts.
 */
export function createConnectorExtractor(readFile: LDrawFileReader): ConnectorExtractor {
  const fileCache = new Map<string, Promise<ParsedFile | null>>();
  const boxCache = new Map<string, Promise<number[] | null>>();

  function load(name: string): Promise<ParsedFile | null> {
    const key = normalizeName(name);
    let p = fileCache.get(key);
    if (!p) {
      p = Promise.resolve(readFile(key)).then((text) => (text == null ? null : parseFile(text)));
      fileCache.set(key, p);
    }
    return p;
  }

  /** Bounding box [minX,minY,minZ,maxX,maxY,maxZ] of a file including sub-files. */
  function boundingBox(name: string, depth = 0): Promise<number[] | null> {
    const key = normalizeName(name);
    const cached = boxCache.get(key);
    if (cached) return cached;
    const p = (async () => {
      const file = await load(key);
      if (!file || depth > 12) return null;
      let box = file.ownBox ? file.ownBox.slice() : null;
      for (const ref of file.refs) {
        const child = await boundingBox(ref.name, depth + 1);
        if (!child) continue;
        for (let c = 0; c < 8; c++) {
          const w = tp(ref.m, [child[c & 1 ? 3 : 0], child[c & 2 ? 4 : 1], child[c & 4 ? 5 : 2]]);
          if (!box) box = [w[0], w[1], w[2], w[0], w[1], w[2]];
          else {
            for (let ax = 0; ax < 3; ax++) {
              box[ax] = Math.min(box[ax], w[ax]);
              box[ax + 3] = Math.max(box[ax + 3], w[ax]);
            }
          }
        }
      }
      return box;
    })();
    boxCache.set(key, p);
    return p;
  }

  /** Exact bounding box of every vertex of `name`, all sub-files transformed. */
  /** Exact box of the part's vertices (LDU); with `cloud`, also collects every polygon / edge into it. */
  async function vertexBox(name: string, cloud?: number[][]): Promise<number[] | null> {
    let box: number[] | null = null;
    const visit = async (n: string, M: Mat, depth: number): Promise<void> => {
      const file = await load(n);
      if (!file || depth > 12) return;
      for (let v = 0; v < file.verts.length; v += 3) {
        const w = tp(M, [file.verts[v], file.verts[v + 1], file.verts[v + 2]]);
        if (!box) box = [w[0], w[1], w[2], w[0], w[1], w[2]];
        else {
          for (let ax = 0; ax < 3; ax++) {
            box[ax] = Math.min(box[ax], w[ax]);
            box[ax + 3] = Math.max(box[ax + 3], w[ax]);
          }
        }
      }
      if (cloud) {
        for (const [start, count] of file.polys) {
          const poly: number[] = [];
          for (let k = 0; k < count; k++) {
            const v = (start + k) * 3;
            poly.push(...tp(M, [file.verts[v], file.verts[v + 1], file.verts[v + 2]]));
          }
          cloud.push(poly);
        }
      }
      for (const ref of file.refs) await visit(ref.name, mul(M, ref.m), depth + 1);
    };
    await visit(name, IDENTITY, 0);
    return box;
  }

  async function emitPrimitive(
    spec: PrimitiveSpec,
    refName: string,
    W: Mat,
    out: RawCollected
  ): Promise<void> {
    const origin = tp(W, [0, 0, 0]);
    const unit: V3 = spec.axisIndex === 1 ? [0, 1, 0] : [0, 0, 1];

    if (spec.kind === 'tooth') {
      out.teeth.push({
        name: baseName(refName),
        o: origin,
        axes: [norm(td(W, [1, 0, 0])), norm(td(W, [0, 1, 0])), norm(td(W, [0, 0, 1]))],
      });
      return;
    }
    if (spec.kind === 'ball_stud' || spec.kind === 'ball_socket') {
      const scale = len(td(W, [1, 0, 0]));
      out.balls.push({ kind: spec.kind, p: origin, r: (spec.radius ?? 8) * scale });
      return;
    }
    if (spec.kind === 'clip') {
      out.clips.push({ p: origin, d: norm(td(W, unit)) });
      return;
    }
    if (spec.kind === 'stud') {
      // Studs rise towards local -Y from their base at the origin
      out.studs.push({ p: origin, d: norm(td(W, [0, -1, 0])) });
      return;
    }
    if (spec.holeEnd) {
      out.holeEnds.push({ p: origin, d: norm(td(W, unit)) });
      return;
    }
    if (baseName(refName) === 'axlehol0') {
      out.segments.push({
        kind: 'axle_bore',
        a: tp(W, [0, 0, 0]),
        b: tp(W, [0, 1, 0]),
        source: 'primitive',
      });
      return;
    }

    const box = await boundingBox(refName);
    if (!box) {
      out.missing.add(normalizeName(refName));
      return;
    }
    let lo = box[spec.axisIndex];
    let hi = box[spec.axisIndex + 3];
    if (spec.kind === 'axle_shaft') {
      // End caps start slightly off their origin; the shaft really reaches the origin plane
      lo = Math.min(lo, 0);
      hi = Math.max(hi, 0);
    }
    const pLo = tp(W, scl(unit, lo));
    const pHi = tp(W, scl(unit, hi));

    if (spec.kind === 'pin_male') {
      // The base (collar side) is the end at the primitive origin; the tip is the far end
      const baseIsHi = Math.abs(hi) <= Math.abs(lo);
      const file = await load(refName);
      const desc = file?.description ?? '';
      out.segments.push({
        kind: 'pin_male',
        a: baseIsHi ? pHi : pLo,
        b: baseIsHi ? pLo : pHi,
        source: 'primitive',
        friction: spec.friction,
        collar: /collar/i.test(desc) && !/without\s+base\s+collar/i.test(desc),
      });
      return;
    }
    out.segments.push({ kind: spec.kind, a: pLo, b: pHi, source: 'primitive' });
  }

  async function walk(
    name: string,
    M: Mat,
    inverted: boolean,
    depth: number,
    out: RawCollected
  ): Promise<void> {
    const file = await load(name);
    if (!file) {
      out.missing.add(normalizeName(name));
      return;
    }
    if (depth > 16) return;

    for (const snap of file.ldcadSnaps) {
      const W = mul(M, snap.m);
      out.ldcadSnaps.push({
        kind: snap.kind,
        a: tp(W, snap.a),
        b: tp(W, snap.b),
        ...(snap.radius ? { radius: snap.radius } : {}),
      });
    }

    for (const ref of file.refs) {
      const base = baseName(ref.name);
      const inv = inverted !== ref.invert;
      const W = mul(M, ref.m);

      const spec = classifyPrimitive(base, inv);
      if (spec) {
        await emitPrimitive(spec, ref.name, W, out);
        continue;
      }

      // Geometric fallback: an inverted closed or open cylinder of pin radius is a round hole
      if ((base === '4-4cyli' || base === '4-4cylo') && inv) {
        const rx = len(td(W, [1, 0, 0]));
        const rz = len(td(W, [0, 0, 1]));
        if (Math.abs(rx - HOLE_RADIUS_LDU) < 0.3 && Math.abs(rz - HOLE_RADIUS_LDU) < 0.3) {
          out.segments.push({
            kind: 'pin_hole',
            a: tp(W, [0, 0, 0]),
            b: tp(W, [0, 1, 0]),
            source: 'geometry',
          });
        }
        continue;
      }
      // Towballs are modelled as a plain sphere of radius ~8 LDU
      if (base === '8-8sphe' && !inv) {
        const r = len(td(W, [1, 0, 0]));
        if (r > 7.4 && r < 8.7) out.balls.push({ kind: 'ball_stud', p: tp(W, [0, 0, 0]), r });
        continue;
      }

      if (/^connectcollar\d*$/.test(base)) out.pinTips.push(tp(W, [0, 0, 0]));
      else if (base === '3-16cylo' || base === '3-16ring3') out.collarRings.push(tp(W, [0, 0, 0]));
      else if (/^confricrib\d*$/.test(base)) out.frictionRibs++;

      if (isLeafPrimitive(base)) continue;
      await walk(ref.name, W, inv, depth + 1, out);
    }
  }

  return {
    async extract(fileName: string): Promise<PartConnectors> {
      const out: RawCollected = {
        segments: [],
        holeEnds: [],
        teeth: [],
        balls: [],
        studs: [],
        clips: [],
        ldcadSnaps: [],
        pinTips: [],
        collarRings: [],
        frictionRibs: 0,
        missing: new Set(),
      };
      const root = await load(fileName);
      if (!root) {
        return { description: '', connectors: [], missing: [normalizeName(fileName)] };
      }
      // Follow LDraw "~Moved to" aliases so extracted description matches the canonical part
      let description = root.description;
      let cur: ParsedFile | null = root;
      for (let hop = 0; hop < 4 && cur && /^~?Moved to\b/i.test(description) && cur.refs.length > 0; hop++) {
        cur = await load(cur.refs[0].name);
        if (cur?.description) description = cur.description;
      }
      await walk(fileName, IDENTITY, false, 0, out);
      addType2PinSegments(out);
      const partBox = await boundingBox(fileName);
      // Footprints and tyre seats need the exact box: transformed child boxes over-estimate it
      const cloud: number[][] = [];
      const exactBox = NEEDS_EXACT_BOX_RE.test(description) ? await vertexBox(fileName, cloud) : null;
      return {
        description,
        connectors: buildConnectors(out, description, partBox, exactBox, cloud),
        missing: Array.from(out.missing).sort(),
      };
    },
  };
}

/** Convenience wrapper for a single part. */
export function extractConnectors(
  fileName: string,
  readFile: LDrawFileReader
): Promise<PartConnectors> {
  return createConnectorExtractor(readFile).extract(fileName);
}

// ---------------------------------------------------------------------------
// Post-processing (all in LDU, part frame) and conversion to Studio units
// ---------------------------------------------------------------------------

/** Pairs facing hole-end primitives into through-hole segments. */
function pairHoleEnds(ends: RawCollected['holeEnds']): RawSegment[] {
  const segments: RawSegment[] = [];
  const used = new Array<boolean>(ends.length).fill(false);
  for (let i = 0; i < ends.length; i++) {
    if (used[i]) continue;
    let best = -1;
    let bestT = Infinity;
    for (let j = 0; j < ends.length; j++) {
      if (j === i || used[j]) continue;
      if (dot(ends[i].d, ends[j].d) > -0.99) continue;
      const v = sub(ends[j].p, ends[i].p);
      const t = dot(v, ends[i].d);
      if (t <= 2 || t > 50) continue;
      if (len(sub(v, scl(ends[i].d, t))) > 0.5) continue;
      if (t < bestT) {
        bestT = t;
        best = j;
      }
    }
    used[i] = true;
    if (best >= 0) {
      used[best] = true;
      segments.push({ kind: 'pin_hole', a: ends[i].p, b: ends[best].p, source: 'primitive' });
    } else {
      // Unpaired end: keep a shallow stub so an adjoining cylinder can extend it
      segments.push({
        kind: 'pin_hole',
        a: ends[i].p,
        b: add(ends[i].p, scl(ends[i].d, 2)),
        source: 'primitive',
      });
    }
  }
  return segments;
}

interface MergedSegment {
  kind: SegmentKind;
  a: V3;
  b: V3;
  source: 'primitive' | 'geometry';
}

/** Merges collinear segments of one kind whose intervals touch or overlap. */
function mergeCollinear(segments: RawSegment[], kind: SegmentKind, gapTol: number): MergedSegment[] {
  interface Line {
    p: V3;
    d: V3;
    spans: Array<{ t0: number; t1: number; source: 'primitive' | 'geometry' }>;
  }
  const lines: Line[] = [];

  for (const s of segments) {
    if (s.kind !== kind) continue;
    const v = sub(s.b, s.a);
    if (len(v) < 1e-6) continue;
    const d = norm(v);
    let line = lines.find((l) => {
      if (Math.abs(dot(l.d, d)) < 0.9995) return false;
      const w = sub(s.a, l.p);
      return len(sub(w, scl(l.d, dot(w, l.d)))) < 0.6;
    });
    if (!line) {
      line = { p: s.a, d, spans: [] };
      lines.push(line);
    }
    const ta = dot(sub(s.a, line.p), line.d);
    const tb = dot(sub(s.b, line.p), line.d);
    line.spans.push({ t0: Math.min(ta, tb), t1: Math.max(ta, tb), source: s.source });
  }

  const merged: MergedSegment[] = [];
  for (const line of lines) {
    line.spans.sort((x, y) => x.t0 - y.t0);
    let cur = { ...line.spans[0] };
    const flush = () =>
      merged.push({
        kind,
        a: add(line.p, scl(line.d, cur.t0)),
        b: add(line.p, scl(line.d, cur.t1)),
        source: cur.source,
      });
    for (let i = 1; i < line.spans.length; i++) {
      const next = line.spans[i];
      if (next.t0 <= cur.t1 + gapTol) {
        cur.t1 = Math.max(cur.t1, next.t1);
        if (next.source === 'primitive') cur.source = 'primitive';
      } else {
        flush();
        cur = { ...next };
      }
    }
    flush();
  }
  return merged;
}

/**
 * Teeth per stud of pitch diameter x2 (pitch radius = teeth / divisor). Classic Technic gears
 * are module 1 mm (teeth / 16); the 2023+ 14T and 22T bevels (69762, 69761) are cut coarser:
 * meshed at 90 degrees their centres sit 1.25 and 2 studs from the partner's axis.
 */
function gearModuleDivisor(description: string): number {
  return /^Technic Gear (14|22) Tooth Bevel\b/i.test(description) ? 11.2 : 16;
}

function gearTypeFromDescription(description: string, toothName: string): GearType {
  if (/rack/i.test(description) || toothName === 'toothr') return 'rack';
  if (/worm/i.test(description)) return 'worm';
  if (/double\s+bevel/i.test(description) || /^tooth\d*db/i.test(toothName)) return 'double_bevel';
  if (/bevel/i.test(description) || /^tooth\d*b/i.test(toothName)) return 'bevel';
  if (/crown/i.test(description) || /^tooth24[abc]$/.test(toothName)) return 'crown';
  return 'spur';
}

interface RawGear {
  center: V3;
  axis: V3;
  teeth: number;
  type: GearType;
  up?: V3;
}

/** Groups single-tooth primitives into gear rings (or racks). */
function buildGears(teeth: RawTooth[], description: string): RawGear[] {
  const gears: RawGear[] = [];
  const byName = new Map<string, RawTooth[]>();
  for (const t of teeth) {
    const list = byName.get(t.name) ?? [];
    list.push(t);
    byName.set(t.name, list);
  }

  for (const [name, group] of byName) {
    if (group.length < 3) continue;
    const type = gearTypeFromDescription(description, name);

    const far = group.reduce((m, t) => (len(sub(t.o, group[0].o)) > len(sub(m.o, group[0].o)) ? t : m));
    // Whole-ring tooth primitives (toothb14 on 4143, the 65413 double bevel) are each placed at
    // the gear centre and rotated about the gear axis: the axis is the one they all share.
    if (len(sub(far.o, group[0].o)) < 1e-3) {
      const shared = group[0].axes.find((a) => group.every((t) => t.axes.some((b) => Math.abs(dot(a, b)) > 0.999)));
      if (shared) {
        gears.push({ center: group[0].o, axis: shared, teeth: group.length, type: type === 'rack' ? 'spur' : type });
        continue;
      }
    }

    // Rack: all tooth origins on one line
    const u = norm(sub(far.o, group[0].o));
    const collinear = group.every((t) => {
      const w = sub(t.o, group[0].o);
      return len(sub(w, scl(u, dot(w, u)))) < 0.5;
    });
    if (collinear) {
      const c = scl(
        group.reduce<V3>((acc, t) => add(acc, t.o), [0, 0, 0]),
        1 / group.length
      );
      gears.push({ center: c, axis: u, teeth: group.length, type: 'rack', up: group[0].axes[1] });
      continue;
    }

    // Ring: try each local axis of the tooth primitive as the gear axis
    let rings: RawGear[] | null = null;
    for (const candidate of [group[0].axes[2], group[0].axes[1], group[0].axes[0]]) {
      const sorted = group
        .map((t) => ({ t, h: dot(t.o, candidate) }))
        .sort((x, y) => x.h - y.h);
      const clusters: RawTooth[][] = [];
      let lastH = -Infinity;
      for (const item of sorted) {
        if (item.h - lastH > 0.75) clusters.push([]);
        clusters[clusters.length - 1].push(item.t);
        lastH = item.h;
      }
      const found: RawGear[] = [];
      let valid = true;
      for (const cluster of clusters) {
        if (cluster.length < 3) {
          valid = false;
          break;
        }
        const c = scl(
          cluster.reduce<V3>((acc, t) => add(acc, t.o), [0, 0, 0]),
          1 / cluster.length
        );
        const radii = cluster.map((t) => len(sub(t.o, c)));
        const rMean = radii.reduce((s, r) => s + r, 0) / radii.length;
        if (rMean < 1 || radii.some((r) => Math.abs(r - rMean) > rMean * 0.05 + 0.2)) {
          valid = false;
          break;
        }
        found.push({ center: c, axis: candidate, teeth: cluster.length, type });
      }
      if (valid && found.length > 0) {
        rings = found;
        break;
      }
    }
    if (rings) gears.push(...rings);
  }
  return gears;
}

const round = (v: number): number => {
  const r = Math.round(v * 1e4) / 1e4;
  return r === 0 ? 0 : r;
};

/** LDraw (Y down, LDU) -> Studio (Y up, stud pitch): same transform as the geometry loader. */
const toStudioPoint = (p: V3): Vec3T => [
  round(p[0] * LDU_TO_STUD),
  round(-p[1] * LDU_TO_STUD),
  round(-p[2] * LDU_TO_STUD),
];
const toStudioDir = (d: V3): Vec3T => {
  const n = norm([d[0], -d[1], -d[2]]);
  return [round(n[0]), round(n[1]), round(n[2])];
};

/** Makes the sign of an undirected axis deterministic (first non-zero component positive). */
function canonicalAxis(a: Vec3T): Vec3T {
  for (const c of a) {
    if (Math.abs(c) > 1e-6) return c < 0 ? [round(-a[0]), round(-a[1]), round(-a[2])] : a;
  }
  return a;
}

const KIND_ORDER: ExtractedConnectorKind[] = [
  'pin_hole',
  'axle_bore',
  'pin_male',
  'axle_shaft',
  'ball_stud',
  'ball_socket',
  'stud',
  'gear',
  'slider',
  'slider_bore',
];

/**
 * System parts (plates, tiles, bricks, slopes, panels, Technic bricks and plates) take studs
 * under every cell of their footprint. The footprint is read from the part's bounding box,
 * so it does not depend on how the description words the size: one receptacle per 20 LDU
 * cell on the bottom face, facing down. Parts whose bottom is not their full footprint
 * (inverted slopes, brackets, hinges) or whose box is not whole studs are skipped.
 */
const NEEDS_EXACT_BOX_RE = /^~?(?:Technic\s+)?(?:Plate|Tile|Brick|Slope|Panel|Wedge|Tyre|Wheel|Bar|Gear Rack)\b/i;
const SYSTEM_FAMILY_RE = /^~?(?:Technic\s+(?:Brick|Plate|Tile|Gear Rack)|Plate|Tile|Brick|Slope Brick|Panel|Wedge Plate|Wedge)\b/i;
function footprintAntiStuds(
  description: string,
  box: number[],
  cloud: number[][] = []
): Array<Omit<ExtractedConnector, 'id'>> {
  if (!SYSTEM_FAMILY_RE.test(description)) return [];
  if (/Inverted|Bracket|Hinge|Turntable|Rotation|Swivel/i.test(description)) return [];
  // A cut-out or notch may trim one side (a curved slope "with Cutout"): anchor the grid on
  // the side that still lies on the 10 LDU stud grid
  const grid = (lo: number, hi: number): [number, number] | null => {
    const n = Math.round((hi - lo) / 20);
    if (n < 1 || Math.abs(hi - lo - n * 20) > 4) return null;
    const onGrid = (v: number) => Math.abs(v - Math.round(v / 10) * 10) < 0.5;
    if (Math.abs(hi - lo - n * 20) <= 1.5) return [lo, n];
    if (onGrid(lo)) return [lo, n];
    if (onGrid(hi)) return [hi - n * 20, n];
    return null;
  };
  const gx = grid(box[0], box[3]);
  const gz = grid(box[2], box[5]);
  if (!gx || !gz || gx[1] * gz[1] > 64) return [];
  const [x0, nx] = gx;
  const [z0, nz] = gz;
  const bottom = box[4];
  const out: Array<Omit<ExtractedConnector, 'id'>> = [];
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < nz; j++) {
      out.push({
        kind: 'anti_stud',
        origin: toStudioPoint([x0 + 10 + 20 * i, cellBottom(cloud, x0, z0, nx, nz, i, j) ?? bottom, z0 + 10 + 20 * j]),
        axis: [0, -1, 0],
        length: 0,
        source: 'geometry',
      });
    }
  }
  return out;
}

/**
 * Underside level (LDraw y, LDU) of one footprint cell: the lowest vertex of the walls on the
 * cell's outer edges. A shallow or curved slope steps its underside up by a plate at the thin
 * end, so a plate slides under it there; that cell's studs meet the step, not the part's lowest
 * face. Vertices within a wall's thickness of a boundary shared with another cell (where the
 * step's riser stands) do not count. Null when the cell has no outer wall (an inner cell of a
 * large plate): the part's bottom then applies.
 */
function cellBottom(cloud: number[][], x0: number, z0: number, nx: number, nz: number, i: number, j: number): number | null {
  if (cloud.length === 0) return null;
  const WALL = 4.5;
  const lx = x0 + 20 * i + (i > 0 ? WALL : -0.5);
  const hx = x0 + 20 * (i + 1) - (i < nx - 1 ? WALL : -0.5);
  const lz = z0 + 20 * j + (j > 0 ? WALL : -0.5);
  const hz = z0 + 20 * (j + 1) - (j < nz - 1 ? WALL : -0.5);
  let level: number | null = null;
  for (const poly of cloud) {
    // the polygon's part over the cell's column (x, z), and its lowest point there
    let pts = clipPoly(poly, 0, lx, 1);
    pts = clipPoly(pts, 0, hx, -1);
    pts = clipPoly(pts, 2, lz, 1);
    pts = clipPoly(pts, 2, hz, -1);
    for (let v = 1; v < pts.length; v += 3) if (level === null || pts[v] > level) level = pts[v];
  }
  return level;
}

/** The part of a polygon (flat x,y,z; two points = a segment) where sign * (p[axis] - at) >= 0. */
function clipPoly(pts: number[], axis: number, at: number, sign: number): number[] {
  const n = pts.length / 3;
  if (n === 0) return pts;
  const inside = (k: number) => sign * (pts[k * 3 + axis] - at) >= -1e-6;
  if (n === 1) return inside(0) ? pts : [];
  const out: number[] = [];
  const lerp = (k: number, m: number) => {
    const t = (at - pts[k * 3 + axis]) / (pts[m * 3 + axis] - pts[k * 3 + axis]);
    out.push(
      pts[k * 3] + t * (pts[m * 3] - pts[k * 3]),
      pts[k * 3 + 1] + t * (pts[m * 3 + 1] - pts[k * 3 + 1]),
      pts[k * 3 + 2] + t * (pts[m * 3 + 2] - pts[k * 3 + 2])
    );
  };
  if (n === 2) {
    if (inside(0)) out.push(pts[0], pts[1], pts[2]);
    if (inside(0) !== inside(1)) lerp(0, 1);
    if (inside(1)) out.push(pts[3], pts[4], pts[5]);
    return out;
  }
  for (let k = 0; k < n; k++) {
    const m = (k + 1) % n;
    if (inside(k)) out.push(pts[k * 3], pts[k * 3 + 1], pts[k * 3 + 2]);
    if (inside(k) !== inside(m)) lerp(k, m);
  }
  return out;
}

/**
 * A tyre sits on a wheel rim: both get one seat at the centre of their box, on the axis
 * of their thinnest extent (a tyre is always wider across than it is thick).
 */
function tyreSeat(description: string, box: number[]): Array<Omit<ExtractedConnector, 'id'>> {
  const isTyre = /^~?(?:Technic\s+)?Tyre\b/i.test(description);
  const isRim = !isTyre && /^~?(?:Technic\s+)?(?:Wheel|Wheel Rim)\b/i.test(description) && !/Hub|Tread|Arch|Cover|Holder|Bearing/i.test(description);
  if (!isTyre && !isRim) return [];
  const ext = [box[3] - box[0], box[4] - box[1], box[5] - box[2]];
  const ax = ext.indexOf(Math.min(...ext));
  const others = ext.filter((_, i) => i !== ax);
  if (Math.abs(others[0] - others[1]) > 2 || others[0] < ext[ax] * 1.2) return [];
  const c: V3 = [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2];
  const dir: V3 = [0, 0, 0];
  dir[ax] = 1;
  return [
    {
      kind: isTyre ? 'tyre' : 'rim',
      origin: toStudioPoint(c),
      axis: canonicalAxis(toStudioDir(dir)),
      length: round(ext[ax] * LDU_TO_STUD),
      radius: round((others[0] / 2) * LDU_TO_STUD),
      source: 'geometry',
    },
  ];
}

/**
 * A plain bar (3.2 mm) plugs into the same receptacles as a stud (the hollow under a round
 * plate or a headlight): each end becomes a stud, pointing outwards along the bar.
 */
function barEnds(description: string, box: number[]): Array<Omit<ExtractedConnector, 'id'>> {
  if (!/^~?Bar\s+[\d.]+L\b/i.test(description) || /Clip|Tube|Holder|Handle/i.test(description)) return [];
  const ext = [box[3] - box[0], box[4] - box[1], box[5] - box[2]];
  const ax = ext.indexOf(Math.max(...ext));
  if (ext[ax] < 20) return [];
  const c: V3 = [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2];
  const out: Array<Omit<ExtractedConnector, 'id'>> = [];
  for (const sign of [-1, 1]) {
    const d: V3 = [0, 0, 0];
    d[ax] = sign;
    const end: V3 = [c[0], c[1], c[2]];
    end[ax] = sign < 0 ? box[ax] : box[ax + 3];
    out.push({
      kind: 'stud',
      origin: toStudioPoint(sub(end, scl(d, 2))),
      axis: toStudioDir(d),
      length: round(4 * LDU_TO_STUD),
      source: 'geometry',
    });
  }
  return out;
}

/**
 * 42232's wheel hub (7168) turns on a round collar of its steering bearing (7169): no pin or
 * hole primitive draws that bearing (other bearings and hubs of that family meet elsewhere), so it is given as a smooth pin on the bearing and a round
 * hole in the hub, on the hub's spin axis (LDraw z), where the two meet.
 */
function wheelHubBearing(description: string): Array<Omit<ExtractedConnector, 'id'>> {
  const shaft: V3 = [0, 0, 1];
  if (/^Technic Steering Wheel Bearing with 2 Towballs and 2 Axleholes\b/i.test(description)) {
    return [
      {
        kind: 'pin_male',
        origin: toStudioPoint([0, 0, -15]),
        axis: toStudioDir(shaft),
        length: round(10 * LDU_TO_STUD),
        friction: false,
        source: 'geometry',
      },
    ];
  }
  if (/^Technic Steering Wheel Hub with Brake Disc and\s+3 Pegholes and Constant Velocity\b/i.test(description)) {
    return [
      {
        kind: 'pin_hole',
        origin: toStudioPoint([0, 0, 15]),
        axis: canonicalAxis(toStudioDir(shaft)),
        length: round(10 * LDU_TO_STUD),
        source: 'geometry',
      },
    ];
  }
  return [];
}

function buildConnectors(
  raw: RawCollected,
  description: string,
  partBox: number[] | null,
  exactBox: number[] | null = null,
  cloud: number[][] = []
): ExtractedConnector[] {
  const all: Array<Omit<ExtractedConnector, 'id'>> = [];
  const segments = raw.segments.concat(pairHoleEnds(raw.holeEnds));

  const pushSegment = (s: MergedSegment, minLen: number) => {
    const l = len(sub(s.b, s.a));
    if (l < minLen) return;
    all.push({
      kind: s.kind,
      origin: toStudioPoint(scl(add(s.a, s.b), 0.5)),
      axis: canonicalAxis(toStudioDir(sub(s.b, s.a))),
      length: round(l * LDU_TO_STUD),
      source: s.source,
    });
  };
  // Minimum lengths drop shallow recesses that cannot hold a pin or an axle
  for (const s of mergeCollinear(segments, 'pin_hole', 1)) pushSegment(s, 8);
  for (const s of mergeCollinear(segments, 'axle_bore', 1)) pushSegment(s, 4);
  for (const s of mergeCollinear(segments, 'axle_shaft', 4)) pushSegment(s, 8);

  // Pins are never merged: each half enters a different part
  for (const s of segments) {
    if (s.kind !== 'pin_male') continue;
    const l = len(sub(s.b, s.a));
    if (l < 4) continue;
    all.push({
      kind: 'pin_male',
      origin: toStudioPoint(scl(add(s.a, s.b), 0.5)),
      axis: toStudioDir(sub(s.b, s.a)),
      length: round(l * LDU_TO_STUD),
      friction: Boolean(s.friction),
      stops: { neg: Boolean(s.collar), pos: false },
      source: 'primitive',
    });
  }

  if (/Steering Arm 3H with Towball Sockets/i.test(description)) {
    raw.balls.push({ kind: 'ball_socket', p: [0, -20, 0], r: 8 });
    raw.balls.push({ kind: 'ball_socket', p: [0, 20, 0], r: 8 });
  }
  // 42232: the 7 x 7 suspension arms hold the steering bearing's towballs in a socket at their
  // tip drawn from plain polygons (no joint8socket primitive)
  if (/^Technic Suspension Arm\s+7\s+x\s+7\b/i.test(description)) {
    raw.balls.push({ kind: 'ball_socket', p: [0, 0, -120], r: 8 });
  }
  if (/Technic Engine Piston/i.test(description) && !/with Stud/i.test(description)) {
    raw.balls.push({ kind: 'ball_socket', p: [0, 0, 0], r: 8 });
  }

  const seenBalls: V3[] = [];
  for (const b of raw.balls) {
    if (seenBalls.some((p) => len(sub(p, b.p)) < 0.5)) continue;
    seenBalls.push(b.p);
    all.push({
      kind: b.kind,
      origin: toStudioPoint(b.p),
      axis: [0, 1, 0],
      length: 0,
      radius: round(b.r * LDU_TO_STUD),
      source: 'primitive',
    });
  }

  const seenClips: V3[] = [];
  for (const c of raw.clips) {
    if (seenClips.some((p) => len(sub(p, c.p)) < 0.5)) continue;
    seenClips.push(c.p);
    all.push({
      kind: 'clip',
      origin: toStudioPoint(c.p),
      axis: canonicalAxis(toStudioDir(c.d)),
      length: round(8 * LDU_TO_STUD),
      source: 'primitive',
    });
  }

  for (const s of raw.studs) {
    all.push({
      kind: 'stud',
      origin: toStudioPoint(add(s.p, scl(s.d, 2))),
      axis: toStudioDir(s.d),
      length: round(4 * LDU_TO_STUD),
      source: 'primitive',
    });
  }

  if (exactBox) all.push(...footprintAntiStuds(description, exactBox, cloud));
  if (exactBox) all.push(...tyreSeat(description, exactBox));
  if (exactBox) all.push(...barEnds(description, exactBox));
  all.push(...wheelHubBearing(description));

  const gears = buildGears(raw.teeth, description);
  for (const g of gears) {
    const isRack = g.type === 'rack';
    all.push({
      kind: 'gear',
      origin: toStudioPoint(g.center),
      axis: canonicalAxis(toStudioDir(g.axis)),
      length: 0,
      gear: { teeth: g.teeth, type: g.type, pitchRadius: isRack ? 0 : round(g.teeth / 16) },
      ...(isRack && g.up ? { up: toStudioDir(g.up) } : {}),
      source: 'primitive',
    });
  }

  // Gear wheels whose hub is modelled with raw polygons have no bore primitive. A plain
  // gear always sits on an axle, so synthesise the bore on the gear axis.
  if (/\bgear\b/i.test(description) && !/turntable|differential|rack/i.test(description)) {
    for (const g of gears) {
      if (g.type === 'rack') continue;
      const hasCoaxialHole = raw.segments.concat(pairHoleEnds(raw.holeEnds)).some((s) => {
        if (s.kind !== 'axle_bore' && s.kind !== 'pin_hole') return false;
        const d = norm(sub(s.b, s.a));
        if (Math.abs(dot(d, g.axis)) < 0.999) return false;
        const w = sub(s.a, g.center);
        return len(sub(w, scl(g.axis, dot(w, g.axis)))) < 0.6;
      });
      if (hasCoaxialHole) continue;
      // Hub thickness: the part's extent along the gear axis when it is axis-aligned
      let half = 10;
      let mid = g.center;
      const ax = g.axis.findIndex((c) => Math.abs(c) > 0.999);
      if (partBox && ax >= 0) {
        half = (partBox[ax + 3] - partBox[ax]) / 2;
        mid = [g.center[0], g.center[1], g.center[2]];
        mid[ax] = (partBox[ax + 3] + partBox[ax]) / 2;
      }
      all.push({
        kind: 'axle_bore',
        origin: toStudioPoint(mid),
        axis: canonicalAxis(toStudioDir(g.axis)),
        length: round(2 * half * LDU_TO_STUD),
        source: 'description',
      });
      break;
    }
  }

  // Gears whose teeth are not modelled with tooth primitives: use the description
  if (gears.length === 0 && /\bgear\b/i.test(description) && !/rack/i.test(description)) {
    const isWorm = /worm/i.test(description);
    const match = description.match(/gear\s+(\d+)\s+tooth/i);
    const teeth = isWorm ? 1 : match ? parseInt(match[1], 10) : 0;
    const bore = all
      .filter((c) => c.kind === 'axle_bore' || c.kind === 'pin_hole')
      .sort((x, y) => y.length - x.length)[0];
    if (teeth > 0 && bore) {
      const type = isWorm ? 'worm' : gearTypeFromDescription(description, '');
      all.push({
        kind: 'gear',
        origin: bore.origin,
        axis: bore.axis,
        length: 0,
        gear: { teeth, type, pitchRadius: isWorm ? 0 : round(teeth / gearModuleDivisor(description)) },
        source: 'description',
      });
    }
  }

  // Merge non-duplicate LDCad !LDCAD SNAP_* entries (either embedded in parts or shadow library)
  const compatKind = (k: ExtractedConnectorKind, other: ExtractedConnectorKind): boolean =>
    k === other ||
    ((k === 'pin_hole' || k === 'axle_bore') && (other === 'pin_hole' || other === 'axle_bore')) ||
    ((k === 'pin_male' || k === 'axle_shaft') && (other === 'pin_male' || other === 'axle_shaft'));
  for (const snap of raw.ldcadSnaps) {
    if (snap.kind === 'ball_stud' || snap.kind === 'ball_socket') {
      const origin = toStudioPoint(snap.a);
      const dup = all.some(
        (c) =>
          c.kind === snap.kind &&
          Math.hypot(c.origin[0] - origin[0], c.origin[1] - origin[1], c.origin[2] - origin[2]) < 0.15
      );
      if (!dup) {
        all.push({
          kind: snap.kind,
          origin,
          axis: [0, 1, 0],
          length: 0,
          ...(snap.radius ? { radius: round(snap.radius * LDU_TO_STUD) } : {}),
          source: 'primitive',
        });
      }
      continue;
    }
    const diff = sub(snap.b, snap.a);
    const l = len(diff);
    if (l < 4) continue;
    const origin = toStudioPoint(scl(add(snap.a, snap.b), 0.5));
    const axis = snap.kind === 'pin_male' ? toStudioDir(diff) : canonicalAxis(toStudioDir(diff));
    const dup = all.some((c) => {
      if (!compatKind(snap.kind, c.kind)) return false;
      if (Math.abs(dot(axis, c.axis)) < 0.98) return false;
      const w = sub(origin, c.origin);
      const along = dot(w, c.axis);
      const radial = len(sub(w, scl(c.axis, along)));
      return radial < 0.15 && Math.abs(along) <= c.length * 0.5 + 0.15;
    });
    if (!dup) {
      all.push({
        kind: snap.kind,
        origin,
        axis,
        length: round(l * LDU_TO_STUD),
        source: 'primitive',
      });
    }
  }

  all.sort(
    (x, y) =>
      KIND_ORDER.indexOf(x.kind) - KIND_ORDER.indexOf(y.kind) ||
      x.origin[0] - y.origin[0] ||
      x.origin[1] - y.origin[1] ||
      x.origin[2] - y.origin[2]
  );
  const counters = new Map<string, number>();
  return all.map((c) => {
    const n = counters.get(c.kind) ?? 0;
    counters.set(c.kind, n + 1);
    return { id: `${c.kind}-${n}`, ...c };
  });
}
