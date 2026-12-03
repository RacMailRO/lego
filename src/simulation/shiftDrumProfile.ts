/**
 * Measures the cam groove of a changeover drum from its LDraw mesh (no JSON imports, so the
 * node script scripts/extractShiftDrums.ts can run it). See shiftDrums.ts.
 */

export interface ShiftDrumProfile {
  /** Groove centre along the drum's local +Z (studs), sampled evenly over one turn from local +X towards +Y. */
  samples: number[];
}

/** LDraw units per stud. */
const LDU = 20;
/** The groove floor of the 3-stud drums lies between these radii (LDraw units); the rim is at 29-30. */
const GROOVE_FLOOR_MIN_R = 25;
const GROOVE_FLOOR_MAX_R = 27.5;
const SAMPLE_COUNT = 72;

/**
 * Measures the groove centre line of a drum drawn about LDraw Z: for every angle, the middle of
 * the groove floor's extent along the axis. Returned in stud space (LDraw y and z flipped).
 */
export function extractShiftDrumProfile(ldrawText: string): ShiftDrumProfile | null {
  const lo = new Array<number>(SAMPLE_COUNT).fill(Infinity);
  const hi = new Array<number>(SAMPLE_COUNT).fill(-Infinity);
  let maxZ = 0;
  const points: Array<[number, number, number]> = [];
  for (const line of ldrawText.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] !== '3' && t[0] !== '4') continue;
    const v = t.slice(2).map(Number);
    for (let i = 0; i + 2 < v.length; i += 3) {
      points.push([v[i], v[i + 1], v[i + 2]]);
      maxZ = Math.max(maxZ, Math.abs(v[i + 2]));
    }
  }
  for (const [x, y, z] of points) {
    const r = Math.hypot(x, y);
    // Skip the end faces (engraved numbers) and anything off the groove floor
    if (r < GROOVE_FLOOR_MIN_R || r >= GROOVE_FLOOR_MAX_R || Math.abs(z) > maxZ - 0.5) continue;
    const angle = Math.atan2(-y, x);
    const bin = Math.floor(((((angle / (2 * Math.PI)) * SAMPLE_COUNT) % SAMPLE_COUNT) + SAMPLE_COUNT) % SAMPLE_COUNT);
    lo[bin] = Math.min(lo[bin], z);
    hi[bin] = Math.max(hi[bin], z);
  }
  const raw = lo.map((l, i) => (Number.isFinite(l) ? -((l + hi[i]) / 2) / LDU : NaN));
  const known = raw.map((v, i) => (Number.isNaN(v) ? -1 : i)).filter((i) => i >= 0);
  if (known.length < SAMPLE_COUNT / 4) return null;
  // Fill bins without floor vertices between their known neighbours (round the circle)
  const samples = raw.map((v, i) => {
    if (!Number.isNaN(v)) return v;
    const prev = [...known].reverse().find((k) => k < i) ?? known[known.length - 1];
    const next = known.find((k) => k > i) ?? known[0];
    const span = (next - prev + SAMPLE_COUNT) % SAMPLE_COUNT || SAMPLE_COUNT;
    const f = ((i - prev + SAMPLE_COUNT) % SAMPLE_COUNT) / span;
    return raw[prev] + (raw[next] - raw[prev]) * f;
  });
  // Bins at the ends of a ramp also catch the groove walls: a circular median over 5 bins (25°)
  // keeps the plateaus and ramps and drops those spikes
  const smooth = samples.map((_, i) => {
    const w = [-2, -1, 0, 1, 2].map((k) => samples[(i + k + SAMPLE_COUNT) % SAMPLE_COUNT]).sort((a, b) => a - b);
    return w[2];
  });
  return { samples: smooth.map((s) => Math.round(s * 1000) / 1000) };
}
