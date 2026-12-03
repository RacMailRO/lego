/**
 * Builds src/simulation/shiftDrumProfiles.json: the cam groove of every changeover drum
 * ("Technic Changeover Cylinder with Groove ...") in the local LDraw library.
 *
 *   npm run extract:drums
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractShiftDrumProfile, type ShiftDrumProfile } from '../src/simulation/shiftDrumProfile.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ldrawRoot = path.join(projectRoot, 'public', 'ldraw');
const outPath = path.join(projectRoot, 'src', 'simulation', 'shiftDrumProfiles.json');

const out: Record<string, ShiftDrumProfile> = {};
for (const dir of [path.join(ldrawRoot, 'parts'), path.join(ldrawRoot, 'unofficial', 'parts')]) {
  if (!fs.existsSync(dir)) continue;
  for (const file of fs.readdirSync(dir)) {
    if (!file.toLowerCase().endsWith('.dat')) continue;
    const text = fs.readFileSync(path.join(dir, file), 'latin1');
    if (!/^0\s+Technic Changeover Cylinder with Groove\b/i.test(text)) continue;
    const profile = extractShiftDrumProfile(text);
    if (!profile) {
      console.warn(`${file}: no groove found`);
      continue;
    }
    const id = file.replace(/\.dat$/i, '').toLowerCase();
    out[id] = profile;
    console.log(`${id}: groove ${Math.min(...profile.samples).toFixed(2)}..${Math.max(...profile.samples).toFixed(2)} studs`);
  }
}
fs.writeFileSync(outPath, `${JSON.stringify(out)}\n`);
console.log(`wrote ${Object.keys(out).length} drum profiles to ${path.relative(projectRoot, outPath)}`);
