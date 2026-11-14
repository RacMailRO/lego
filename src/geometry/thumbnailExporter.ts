import { getPartDefinition } from '../parts/library';
import { getPartGeometry } from './partGeometry';
import { loadLDrawPartGeometry } from '../ldraw/ldrawLoader';
import { renderThumbnailFromGeometry } from './thumbnailGenerator';

export interface ProbeResult {
  id: string;
  webpBytes: number;
  pngBytes: number;
}

const PROBE_PART_IDS = [
  'beam-5m',
  'pin-2m',
  'connector-perp-2m',
  'ldraw-10928',
  'ldraw-32526',
  'ldraw-6558',
];

async function saveThumb(dir: string, filename: string, dataUrl: string): Promise<number> {
  const res = await fetch('/__api/save-thumbnail', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir, filename, dataUrl }),
  });
  const json = await res.json();
  return json.bytes ?? 0;
}

export async function runThumbnailProbe(): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (const id of PROBE_PART_IDS) {
    const def = getPartDefinition(id);
    if (!def) continue;

    const geom =
      def.geometrySpec.kind === 'ldraw'
        ? await loadLDrawPartGeometry(def.geometrySpec.ldrawId)
        : getPartGeometry(def.geometrySpec);

    const webpUrl = renderThumbnailFromGeometry(`probe:webp:${id}`, geom, 'image/webp', 0.9);
    const pngUrl = renderThumbnailFromGeometry(`probe:png:${id}`, geom, 'image/png', 1.0);

    const webpBytes = await saveThumb('thumbnails_probe', `${id}.webp`, webpUrl);
    const pngBytes = await saveThumb('thumbnails_probe', `${id}.png`, pngUrl);

    results.push({ id, webpBytes, pngBytes });
  }
  return results;
}
