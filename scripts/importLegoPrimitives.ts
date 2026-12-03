/**
 * Imports extracted <LEGOPrimitive versionMajor="2" versionMinor="0"> XML files
 * (from LEGO Builder BrickGeometryAsset bundles) and aligns their coordinates to
 * LDraw/Studio space using Studio 2.0's ldraw.xml <Transformation> table.
 *
 * Outputs src/ldraw/legoPrimitives.json (one part per line for clean diffs).
 *
 *   npm run import:primitives
 *   npm run import:primitives -- --xml-dir <dir> --ldraw-xml <path>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtractedConnector, GearType, Vec3T } from '../src/ldraw/connectorExtractor.ts';

export type StoredLegoPrimitiveConnector = Omit<ExtractedConnector, 'id' | 'source'>;

export interface LegoPrimitiveEntry {
  designName: string;
  revision?: string;
  modifiedDate?: string;
  massGrams?: number;
  aliases?: string[];
  hasLDrawTransform: boolean;
  connectors?: StoredLegoPrimitiveConnector[];
}

interface LDrawXmlTransform {
  R: [number, number, number, number, number, number, number, number, number];
  t: Vec3T;
}

const CM_TO_STUD = 1 / 0.8;
const STUD_HEIGHT_CM = 0.16; // 4 LDU = 0.2 stud = 0.16 cm

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_XML_DIR = 'C:\\temp\\ai\\lego3dinstructions\\extracted_xml';
const DEFAULT_LDRAW_XML = 'C:\\Program Files\\Studio 2.0\\data\\ldraw.xml';
const OUT_PATH = path.join(projectRoot, 'src', 'ldraw', 'legoPrimitives.json');

function parseCliArgs(argv: string[]): { xmlDir: string; ldrawXmlPath: string } {
  let xmlDir = DEFAULT_XML_DIR;
  let ldrawXmlPath = DEFAULT_LDRAW_XML;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--xml-dir' && argv[i + 1]) {
      xmlDir = argv[++i];
    } else if (argv[i] === '--ldraw-xml' && argv[i + 1]) {
      ldrawXmlPath = argv[++i];
    }
  }
  return { xmlDir, ldrawXmlPath };
}

function parseAttrs(tagText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /(\w+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagText)) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function round4(n: number): number {
  const r = Math.round(n * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

function roundVec(v: Vec3T): Vec3T {
  return [round4(v[0]), round4(v[1]), round4(v[2])];
}

function normalizeVec(v: Vec3T): Vec3T {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l > 1e-12 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 1, 0];
}

function rotAxisAngle(
  ax: number,
  ay: number,
  az: number,
  angle: number
): [number, number, number, number, number, number, number, number, number] {
  const l = Math.hypot(ax, ay, az);
  if (l < 1e-12 || Math.abs(angle) < 1e-12) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const x = ax / l;
  const y = ay / l;
  const z = az / l;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  return [
    t * x * x + c,
    t * x * y - s * z,
    t * x * z + s * y,
    t * x * y + s * z,
    t * y * y + c,
    t * y * z - s * x,
    t * x * z - s * y,
    t * y * z + s * x,
    t * z * z + c,
  ];
}

function mulMatVec(
  R: [number, number, number, number, number, number, number, number, number],
  v: Vec3T
): Vec3T {
  return [
    R[0] * v[0] + R[1] * v[1] + R[2] * v[2],
    R[3] * v[0] + R[4] * v[1] + R[5] * v[2],
    R[6] * v[0] + R[7] * v[1] + R[8] * v[2],
  ];
}

function toStudioPos(tr: LDrawXmlTransform, pLddCm: Vec3T): Vec3T {
  const r = mulMatVec(tr.R, pLddCm);
  return roundVec([
    (r[0] + tr.t[0]) * CM_TO_STUD,
    (r[1] + tr.t[1]) * CM_TO_STUD,
    (r[2] + tr.t[2]) * CM_TO_STUD,
  ]);
}

function toStudioDir(tr: LDrawXmlTransform, dirLdd: Vec3T): Vec3T {
  return roundVec(normalizeVec(mulMatVec(tr.R, dirLdd)));
}

function loadLDrawXmlTransforms(ldrawXmlPath: string): Map<string, LDrawXmlTransform> {
  const map = new Map<string, LDrawXmlTransform>();
  const text = fs.readFileSync(ldrawXmlPath, 'utf8');
  const re = /<Transformation\s+([^>]+?)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const a = parseAttrs(m[1]);
    if (!a.ldraw) continue;
    const ax = Number(a.ax ?? 0);
    const ay = Number(a.ay ?? 1);
    const az = Number(a.az ?? 0);
    const angle = Number(a.angle ?? 0);
    const tx = Number(a.tx ?? 0);
    const ty = Number(a.ty ?? 0);
    const tz = Number(a.tz ?? 0);
    if (![ax, ay, az, angle, tx, ty, tz].every(Number.isFinite)) continue;
    const tr: LDrawXmlTransform = {
      R: rotAxisAngle(ax, ay, az, angle),
      t: [tx, ty, tz],
    };
    const ldrawKey = a.ldraw.trim().toLowerCase().replace(/\.dat$/i, '');
    if (ldrawKey && !map.has(ldrawKey)) {
      map.set(ldrawKey, tr);
    }
    const legoKey = (a.lego ?? '').trim().toLowerCase();
    if (legoKey && !map.has(legoKey)) {
      map.set(legoKey, tr);
    }
  }
  return map;
}

function parseTransform12(attr: string | undefined): {
  localX: Vec3T;
  localY: Vec3T;
  localZ: Vec3T;
  origin: Vec3T;
} | null {
  if (!attr) return null;
  const vals = attr.split(',').map(Number);
  if (vals.length < 12 || !vals.every(Number.isFinite)) return null;
  return {
    localX: [vals[0], vals[1], vals[2]],
    localY: [vals[3], vals[4], vals[5]],
    localZ: [vals[6], vals[7], vals[8]],
    origin: [vals[9], vals[10], vals[11]],
  };
}

function deduplicateConnectors(
  connectors: StoredLegoPrimitiveConnector[]
): StoredLegoPrimitiveConnector[] {
  const out: StoredLegoPrimitiveConnector[] = [];
  for (const c of connectors) {
    const dup = out.some((prev) => {
      if (prev.kind !== c.kind) return false;
      if (Math.abs(prev.length - c.length) > 0.01) return false;
      const dist = Math.hypot(
        prev.origin[0] - c.origin[0],
        prev.origin[1] - c.origin[1],
        prev.origin[2] - c.origin[2]
      );
      if (dist > 0.01) return false;
      const dotAbs = Math.abs(
        prev.axis[0] * c.axis[0] + prev.axis[1] * c.axis[1] + prev.axis[2] * c.axis[2]
      );
      return dotAbs >= 0.99;
    });
    if (!dup) out.push(c);
  }
  return out;
}

function parseLegoPrimitiveXml(
  designId: string,
  xmlText: string,
  transforms: Map<string, LDrawXmlTransform>
): LegoPrimitiveEntry {
  let designName = '';
  let revision: string | undefined;
  let modifiedDate: string | undefined;
  const aliasSet = new Set<string>();

  const annRe = /<Annotation\s+([^>]+?)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = annRe.exec(xmlText)) !== null) {
    const a = parseAttrs(m[1]);
    if (a.designname !== undefined) designName = a.designname.trim();
    if (a.revision !== undefined) revision = a.revision.trim();
    if (a.modifiedDate !== undefined) modifiedDate = a.modifiedDate.trim().slice(0, 10);
    if (a.aliases !== undefined) {
      for (const raw of a.aliases.split(';')) {
        const clean = raw.trim().toLowerCase();
        if (clean && clean !== designId) aliasSet.add(clean);
      }
    }
  }

  let massGrams: number | undefined;
  const physMatch = /<PhysicsAttributes\s+([^>]+?)\/>/.exec(xmlText);
  if (physMatch) {
    const a = parseAttrs(physMatch[1]);
    const mass = Number(a.mass);
    if (Number.isFinite(mass) && mass > 0) {
      massGrams = round4(mass);
    }
  }

  const aliases = Array.from(aliasSet);
  const tr =
    transforms.get(designId) ??
    aliases.map((al) => transforms.get(al)).find((x): x is LDrawXmlTransform => x !== undefined);

  const entry: LegoPrimitiveEntry = {
    designName,
    ...(revision ? { revision } : {}),
    ...(modifiedDate ? { modifiedDate } : {}),
    ...(massGrams !== undefined ? { massGrams } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    hasLDrawTransform: tr !== undefined,
  };

  if (!tr) return entry;

  const rawConnectors: StoredLegoPrimitiveConnector[] = [];

  // 1. <Axel>
  const axelRe = /<Axel\s+([^>]+?)\/>/g;
  while ((m = axelRe.exec(xmlText)) !== null) {
    const a = parseAttrs(m[1]);
    const t = a.type ?? '';
    const xf = parseTransform12(a.transformation);
    if (!xf) continue;
    const lenCm = Number(a.length ?? 0);
    if (!Number.isFinite(lenCm) || lenCm <= 0) continue;

    let mapped: Pick<StoredLegoPrimitiveConnector, 'kind' | 'friction'> | null = null;
    if (t === '2') mapped = { kind: 'pin_hole' };
    else if (t === '3') mapped = { kind: 'pin_male', friction: false };
    else if (t === '19') mapped = { kind: 'pin_male', friction: true };
    else if (t === '4') mapped = { kind: 'axle_bore' };
    else if (t === '5' || t === '13' || t === '17') mapped = { kind: 'axle_shaft' };
    if (!mapped) continue;

    const midLdd: Vec3T = [
      xf.origin[0] + 0.5 * lenCm * xf.localY[0],
      xf.origin[1] + 0.5 * lenCm * xf.localY[1],
      xf.origin[2] + 0.5 * lenCm * xf.localY[2],
    ];
    rawConnectors.push({
      kind: mapped.kind,
      origin: toStudioPos(tr, midLdd),
      axis: toStudioDir(tr, xf.localY),
      length: round4(lenCm * CM_TO_STUD),
      ...(mapped.friction !== undefined ? { friction: mapped.friction } : {}),
    });
  }

  // 2. <Ball>
  const ballRe = /<Ball\s+([^>]+?)\/>/g;
  while ((m = ballRe.exec(xmlText)) !== null) {
    const a = parseAttrs(m[1]);
    const t = a.type ?? '';
    const xf = parseTransform12(a.transformation);
    if (!xf) continue;

    if (t === '2') {
      rawConnectors.push({
        kind: 'ball_socket',
        origin: toStudioPos(tr, xf.origin),
        axis: toStudioDir(tr, xf.localY),
        length: 0,
        radius: 0.4,
      });
    } else if (t === '3') {
      rawConnectors.push({
        kind: 'ball_stud',
        origin: toStudioPos(tr, xf.origin),
        axis: toStudioDir(tr, xf.localY),
        length: 0,
        radius: 0.4,
      });
    } else if (t === '22') {
      rawConnectors.push({
        kind: 'ball_socket',
        origin: toStudioPos(tr, xf.origin),
        axis: toStudioDir(tr, xf.localY),
        length: 0,
        radius: 0.3,
        cv: true,
      });
    } else if (t === '23') {
      rawConnectors.push({
        kind: 'ball_stud',
        origin: toStudioPos(tr, xf.origin),
        axis: toStudioDir(tr, xf.localY),
        length: 0,
        radius: 0.3,
        cv: true,
      });
    }
  }

  // 3. <Gear>
  const gearRe = /<Gear\s+([^>]+?)\/>/g;
  while ((m = gearRe.exec(xmlText)) !== null) {
    const a = parseAttrs(m[1]);
    const t = a.type ?? '';
    const xf = parseTransform12(a.transformation);
    if (!xf) continue;

    let gearType: GearType | null = null;
    if (t === '3') gearType = 'spur';
    else if (t === '13') gearType = 'bevel';
    else if (t === '15') gearType = 'knob';
    if (!gearType) continue;

    const teeth = Number.parseInt(a.toothCount ?? '0', 10);
    const radiusCm = Number(a.radius ?? 0);
    if (!(teeth > 0)) continue;
    const pitchRadius = gearType === 'knob' ? 1 : round4(radiusCm * CM_TO_STUD);

    rawConnectors.push({
      kind: 'gear',
      origin: toStudioPos(tr, xf.origin),
      axis: toStudioDir(tr, xf.localZ),
      length: 0,
      gear: {
        teeth,
        type: gearType,
        pitchRadius,
      },
    });
  }

  // 4. <Custom2DField> (System studs & anti-studs)
  const fields: Array<{ type: string; width: number; height: number; xf: NonNullable<ReturnType<typeof parseTransform12>>; tokens: string[] }> = [];
  const fieldRe = /<Custom2DField\s+([^>]+?)>([\s\S]*?)<\/Custom2DField>/g;
  while ((m = fieldRe.exec(xmlText)) !== null) {
    const a = parseAttrs(m[1]);
    const xf = parseTransform12(a.transformation);
    if (!xf) continue;
    const width = Number.parseInt(a.width ?? '0', 10);
    const height = Number.parseInt(a.height ?? '0', 10);
    const tokens = m[2]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    fields.push({ type: a.type ?? '', width, height, xf, tokens });
  }

  const hasStudField = fields.some((f) => f.type === '23');
  const isSystemPart =
    hasStudField || /^(PLATE|TILE|BRICK|SLOPE|ROOF|ARCH|WEDGE|CORNER|MODIFIED)\b/i.test(designName);

  for (const field of fields) {
    if (field.type !== '23' && !(field.type === '22' && isSystemPart)) continue;
    const cols = field.width + 1;
    const rows = field.height + 1;
    if (cols <= 0 || rows <= 0 || field.tokens.length < cols * rows) continue;

    const { localX, localY, localZ, origin } = field.xf;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (r % 2 !== 1 || c % 2 !== 1) continue;
        const tok = field.tokens[r * cols + c];
        const baseLdd: Vec3T = [
          origin[0] + c * 0.4 * localX[0] + r * 0.4 * localZ[0],
          origin[1] + c * 0.4 * localX[1] + r * 0.4 * localZ[1],
          origin[2] + c * 0.4 * localX[2] + r * 0.4 * localZ[2],
        ];
        if (field.type === '23') {
          if (/^(0|1|2):4(?::|$)/.test(tok)) {
            const studCenterLdd: Vec3T = [
              baseLdd[0] + 0.5 * STUD_HEIGHT_CM * localY[0],
              baseLdd[1] + 0.5 * STUD_HEIGHT_CM * localY[1],
              baseLdd[2] + 0.5 * STUD_HEIGHT_CM * localY[2],
            ];
            rawConnectors.push({
              kind: 'stud',
              origin: toStudioPos(tr, studCenterLdd),
              axis: toStudioDir(tr, localY),
              length: 0.2,
            });
          }
        } else if (field.type === '22') {
          if (/^(15|17):4(?::|$)/.test(tok)) {
            rawConnectors.push({
              kind: 'anti_stud',
              origin: toStudioPos(tr, baseLdd),
              axis: toStudioDir(tr, [-localY[0], -localY[1], -localY[2]]),
              length: 0,
            });
          }
        }
      }
    }
  }

  const connectors = deduplicateConnectors(rawConnectors);
  if (connectors.length > 0) {
    entry.connectors = connectors;
  }
  return entry;
}

function main(): void {
  const { xmlDir, ldrawXmlPath } = parseCliArgs(process.argv.slice(2));
  if (!fs.existsSync(xmlDir)) {
    console.error(`XML directory not found: ${xmlDir}`);
    process.exit(1);
  }
  if (!fs.existsSync(ldrawXmlPath)) {
    console.error(`ldraw.xml not found: ${ldrawXmlPath}`);
    process.exit(1);
  }

  const transforms = loadLDrawXmlTransforms(ldrawXmlPath);
  const xmlFiles = fs
    .readdirSync(xmlDir)
    .filter((f) => f.toLowerCase().endsWith('.xml'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const lines: string[] = [];
  let withMass = 0;
  let withAliases = 0;
  let withTransform = 0;
  let withConnectors = 0;
  const kindTotals = new Map<string, number>();

  for (const file of xmlFiles) {
    const designId = file.replace(/\.xml$/i, '').toLowerCase();
    const xmlText = fs.readFileSync(path.join(xmlDir, file), 'utf8');
    const entry = parseLegoPrimitiveXml(designId, xmlText, transforms);
    if (entry.massGrams !== undefined) withMass++;
    if (entry.aliases && entry.aliases.length > 0) withAliases++;
    if (entry.hasLDrawTransform) withTransform++;
    if (entry.connectors && entry.connectors.length > 0) {
      withConnectors++;
      for (const c of entry.connectors) {
        kindTotals.set(c.kind, (kindTotals.get(c.kind) ?? 0) + 1);
      }
    }
    lines.push(`${JSON.stringify(designId)}:${JSON.stringify(entry)}`);
  }

  fs.writeFileSync(OUT_PATH, `{\n${lines.join(',\n')}\n}\n`, 'utf8');
  const sizeKb = Math.round(fs.statSync(OUT_PATH).size / 1024);

  console.log(`Wrote ${path.relative(projectRoot, OUT_PATH)} (${sizeKb} kB)`);
  console.log(`Total primitives imported: ${xmlFiles.length}`);
  console.log(`  With PhysicsAttributes mass: ${withMass}`);
  console.log(`  With Design ID aliases:      ${withAliases}`);
  console.log(`  With ldraw.xml transform:    ${withTransform}`);
  console.log(`  With converted connectors:   ${withConnectors}`);
  console.log(
    '  Connectors by kind:',
    Array.from(kindTotals)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}=${n}`)
      .join('  ')
  );
}

main();
