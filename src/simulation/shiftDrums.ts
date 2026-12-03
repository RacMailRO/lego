/**
 * Changeover drums (shift drums): a cylinder with a cam groove round its surface. A towball pin
 * rides in the groove and drags a changeover fork along its rails; the fork slides a driving
 * ring onto one clutch gear or the other (42232 sequential gearbox: drums 7445 / 7446 turned
 * together by the gear lever).
 *
 * The groove profile is measured once from the LDraw mesh (scripts/extractShiftDrums.ts) and
 * kept in shiftDrumProfiles.json: the groove centre, along the drum axis, every few degrees.
 */
import profileData from './shiftDrumProfiles.json';

import type { ShiftDrumProfile } from './shiftDrumProfile';

export { extractShiftDrumProfile, type ShiftDrumProfile } from './shiftDrumProfile';

const profiles = profileData as Record<string, ShiftDrumProfile>;

/** The stored groove profile of a drum part, by LDraw id (`7445`, `ldraw-7445`, `7445.dat`). */
export function getShiftDrumProfile(partId: string): ShiftDrumProfile | null {
  const id = partId.replace(/^ldraw-/, '').replace(/\.dat$/i, '').toLowerCase();
  return profiles[id] ?? null;
}

/** Groove centre (studs along local +Z) at a local angle, interpolated between samples. */
export function grooveOffsetAt(profile: ShiftDrumProfile, angleRad: number): number {
  const n = profile.samples.length;
  // Samples are the middle of each bin
  const f = ((((angleRad / (2 * Math.PI)) * n - 0.5) % n) + n) % n;
  const i = Math.floor(f);
  const t = f - i;
  return profile.samples[i] * (1 - t) + profile.samples[(i + 1) % n] * t;
}
