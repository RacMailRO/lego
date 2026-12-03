import type { PartInstance } from '../core/types';
import { computeBuildSteps, submodelLabel } from '../core/buildSteps';
import { exportPartsToSteppedMPD, ldrawFileForPart } from '../pdf/mpdExport';
import { findLDrawColorCodeByHex, getEmbeddedLDrawFile } from './ldrawLoader';

export interface SceneMpdExport {
  text: string;
  /** Parts written to the file */
  written: number;
  /** Parts with no LDraw file (procedural built-in shapes), left out */
  skipped: number;
}

/**
 * The scene as an LDraw .mpd: one `0 STEP` per build step (the steps of an imported model, or
 * one per part added in the editor), each part in its LDraw colour. Custom part files that came
 * inside an imported .mpd are written into the file too, so it opens in other LDraw programs.
 */
export async function exportSceneToMPD(parts: PartInstance[], title: string): Promise<SceneMpdExport> {
  const codes = new Map<string, string>();
  for (const p of parts) codes.set(p.id, await findLDrawColorCodeByHex(p.color));
  const steps = computeBuildSteps(parts).map((st, i) => ({
    label: st.submodel ? `${submodelLabel(st.submodel)} · pas ${i + 1}` : `pas ${i + 1}`,
    partIds: parts.slice(st.start, st.end).map((p) => p.id),
  }));
  const written = parts.filter((p) => ldrawFileForPart(p) !== null).length;
  const text = exportPartsToSteppedMPD(parts, {
    title,
    steps,
    colorCodeFor: (p) => codes.get(p.id) ?? 16,
    includeUnassigned: false,
    embeddedFile: getEmbeddedLDrawFile,
  });
  return { text, written, skipped: parts.length - written };
}

/** Saves the scene as `<title>.mpd` through the browser's download. */
export async function downloadSceneMPD(parts: PartInstance[], title: string): Promise<SceneMpdExport> {
  const result = await exportSceneToMPD(parts, title);
  const blob = new Blob([result.text], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${title.replace(/[^\w.-]+/g, '_') || 'model'}.mpd`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return result;
}
