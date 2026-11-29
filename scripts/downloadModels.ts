/**
 * Downloads all LDraw OMR model files (.mpd) for a given theme search query
 * from https://library.ldraw.org/omr/sets into a target folder (default: public/ldraw/models/omr/,
 * where they are auto-indexed into the Modele tab by scripts/modelIndex.ts).
 *
 *   npm run download:models                       download all "technic" models into public/ldraw/models/omr/
 *   npm run download:models -- star-wars          download all "star-wars" models into public/ldraw/models/omr/
 *   npm run download:models -- technic modele_tech download into a custom folder
 *   npm run download:models -- --force            re-download files that already exist on disk
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE_URL = 'https://library.ldraw.org';
const SETS_URL = `${BASE_URL}/omr/sets`;
const USER_AGENT = 'Mozilla/5.0 (compatible; LDraw-OMR-Downloader/1.0)';
const CONCURRENCY = 5;
const MAX_RETRIES = 3;

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface CliOptions {
  theme: string;
  outDir: string;
  force: boolean;
}

interface ModelLink {
  modelId: string;
  url: string;
  filename: string;
}

interface FailureRecord {
  context: string;
  url: string;
  error: string;
}

interface LivewireResponse {
  components?: Array<{
    snapshot?: string;
    effects?: {
      html?: string;
    };
  }>;
}

function parseCliArgs(argv: string[]): CliOptions {
  const force = argv.includes('--force');
  const positional = argv.filter((arg) => arg !== '--force');
  const theme = positional[0]?.trim() || 'technic';
  const outDirArg = positional[1]?.trim() || 'public/ldraw/models/omr';
  const outDir = path.isAbsolute(outDirArg) ? outDirArg : path.resolve(projectRoot, outDirArg);
  return { theme, outDir, force };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchResponseWithRetry(
  url: string,
  init: RequestInit = {}
): Promise<{ headers: Headers; bytes: Uint8Array }> {
  let lastError: Error | null = null;
  const headers = new Headers(init.headers);
  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', USER_AGENT);
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'text/html,application/xhtml+xml,application/octet-stream,*/*;q=0.8');
  }

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(url, { ...init, headers });

      if (response.ok) {
        const buffer = await response.arrayBuffer();
        return { headers: response.headers, bytes: new Uint8Array(buffer) };
      }

      const message = `HTTP ${response.status} ${response.statusText}`;
      // Fail immediately on non-transient client errors other than rate-limiting
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new Error(message);
      }
      lastError = new Error(message);

      if (attempt + 1 < MAX_RETRIES) {
        const retryAfterSec = Number(response.headers.get('retry-after'));
        const delayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec * 1000
            : 500 * 2 ** attempt;
        await sleep(delayMs);
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt + 1 < MAX_RETRIES) {
        await sleep(500 * 2 ** attempt);
      }
    }
  }

  throw lastError ?? new Error(`Failed to fetch ${url}`);
}

async function fetchBufferWithRetry(url: string): Promise<Uint8Array> {
  const { bytes } = await fetchResponseWithRetry(url);
  return bytes;
}

async function fetchTextWithRetry(url: string): Promise<string> {
  const bytes = await fetchBufferWithRetry(url);
  return new TextDecoder('utf-8').decode(bytes);
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function updateCookieJar(cookieJar: Map<string, string>, headers: Headers): void {
  for (const rawCookie of headers.getSetCookie()) {
    const pair = rawCookie.split(';', 1)[0];
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) {
      cookieJar.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
    }
  }
}

function formatCookieHeader(cookieJar: Map<string, string>): string {
  return Array.from(cookieJar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function extractLivewireBootstrap(html: string): {
  csrf: string;
  updateUri: string;
  tableSnapshot: string;
} {
  const csrf =
    html.match(/data-csrf=["']([^"']+)["']/i)?.[1] ??
    html.match(/name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i)?.[1];
  if (!csrf) {
    throw new Error('Could not find Livewire CSRF token on OMR sets page.');
  }

  const rawUpdateUri = html.match(/data-update-uri=["']([^"']+)["']/i)?.[1];
  if (!rawUpdateUri) {
    throw new Error('Could not find Livewire data-update-uri on OMR sets page.');
  }
  const updateUri = new URL(decodeHtmlEntities(rawUpdateUri), BASE_URL).toString();

  let tableSnapshot: string | null = null;
  for (const match of html.matchAll(/wire:snapshot=["']([^"']+)["']/gi)) {
    const decoded = decodeHtmlEntities(match[1]);
    if (decoded.includes('"tableRecordsPerPage"')) {
      tableSnapshot = decoded;
      break;
    }
  }
  if (!tableSnapshot) {
    throw new Error('Could not find Filament table wire:snapshot on OMR sets page.');
  }

  return { csrf, updateUri, tableSnapshot };
}

function extractSetIds(html: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const regex = /href=["'](?:https?:\/\/library\.ldraw\.org)?\/omr\/sets\/(\d+)["']/gi;

  for (const match of html.matchAll(regex)) {
    const id = match[1];
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }

  return ids;
}

function extractPaginationProgress(html: string): { upTo: number; total: number } | null {
  const match = html.match(/Showing\s+[\d,]+\s+to\s+([\d,]+)\s+of\s+([\d,]+)\s+results/i);
  if (!match) return null;
  const upTo = Number(match[1].replace(/,/g, ''));
  const total = Number(match[2].replace(/,/g, ''));
  if (!Number.isFinite(upTo) || !Number.isFinite(total)) return null;
  return { upTo, total };
}

function sanitizeFilename(rawName: string): string {
  let decoded = rawName;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    // Keep original string if percent-encoding is malformed
  }
  const base = path.posix.basename(decoded);
  const cleaned = base.replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '');
  return cleaned || 'model.mpd';
}

function extractModelLinks(html: string): ModelLink[] {
  const links: ModelLink[] = [];
  const seenUrls = new Set<string>();
  const regex =
    /href=["']((?:https?:\/\/library\.ldraw\.org)?\/media\/omr_models\/(\d+)\/([^"'?#]+)(?:\?[^"']*)?)["']/gi;

  for (const match of html.matchAll(regex)) {
    const rawHref = match[1];
    const modelId = match[2];
    const rawFilename = match[3];
    const fullUrl = new URL(rawHref, BASE_URL).toString();
    const dedupeKey = `${modelId}/${rawFilename}`;
    if (seenUrls.has(dedupeKey)) continue;
    seenUrls.add(dedupeKey);

    links.push({
      modelId,
      url: fullUrl,
      filename: sanitizeFilename(rawFilename),
    });
  }

  return links;
}

async function postLivewireUpdate(
  updateUri: string,
  csrf: string,
  cookieJar: Map<string, string>,
  snapshot: string,
  updates: Record<string, unknown>,
  calls: Array<{ path: string; method: string; params: unknown[] }>
): Promise<{ snapshot: string; html: string }> {
  const { headers, bytes } = await fetchResponseWithRetry(updateUri, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'X-Livewire': 'true',
      Cookie: formatCookieHeader(cookieJar),
    },
    body: JSON.stringify({
      _token: csrf,
      components: [{ snapshot, updates, calls }],
    }),
  });

  updateCookieJar(cookieJar, headers);

  const payload = JSON.parse(new TextDecoder('utf-8').decode(bytes)) as LivewireResponse;
  const component = payload.components?.[0];
  if (!component?.snapshot || typeof component.effects?.html !== 'string') {
    throw new Error('Unexpected Livewire response structure.');
  }

  return { snapshot: component.snapshot, html: component.effects.html };
}

async function discoverSetIds(theme: string): Promise<{ setIds: string[]; totalReported: number | null }> {
  const cookieJar = new Map<string, string>();
  const initialRes = await fetchResponseWithRetry(SETS_URL);
  updateCookieJar(cookieJar, initialRes.headers);

  const initialHtml = new TextDecoder('utf-8').decode(initialRes.bytes);
  const { csrf, updateUri, tableSnapshot } = extractLivewireBootstrap(initialHtml);

  const discovered = new Set<string>();
  const orderedIds: string[] = [];
  let totalReported: number | null = null;
  let currentSnapshot = tableSnapshot;
  let page = 1;

  while (true) {
    const updateResult =
      page === 1
        ? await postLivewireUpdate(
            updateUri,
            csrf,
            cookieJar,
            currentSnapshot,
            { tableSearch: theme, tableRecordsPerPage: 100 },
            []
          )
        : await postLivewireUpdate(
            updateUri,
            csrf,
            cookieJar,
            currentSnapshot,
            {},
            [{ path: '', method: 'gotoPage', params: [page, 'page'] }]
          );

    currentSnapshot = updateResult.snapshot;
    const html = updateResult.html;
    const pageIds = extractSetIds(html);
    const progress = extractPaginationProgress(html);

    if (progress && totalReported === null) {
      totalReported = progress.total;
    }

    let newCount = 0;
    for (const id of pageIds) {
      if (!discovered.has(id)) {
        discovered.add(id);
        orderedIds.push(id);
        newCount++;
      }
    }

    const totalSuffix = progress ? ` (${progress.upTo}/${progress.total})` : '';
    console.log(`Page ${page}: found ${pageIds.length} sets (${newCount} new)${totalSuffix}`);

    if (newCount === 0) break;
    if (progress && progress.upTo >= progress.total) break;

    page++;
  }

  return { setIds: orderedIds, totalReported };
}

function allocateFilename(
  filename: string,
  modelId: string,
  seenFilenames: Map<string, string>
): string {
  const key = filename.toLowerCase();
  const existingModelId = seenFilenames.get(key);
  if (!existingModelId) {
    seenFilenames.set(key, modelId);
    return filename;
  }
  if (existingModelId === modelId) {
    return filename;
  }

  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  const uniqueName = `${stem}_${modelId}${ext}`;
  seenFilenames.set(uniqueName.toLowerCase(), modelId);
  return uniqueName;
}

async function main(): Promise<void> {
  const { theme, outDir, force } = parseCliArgs(process.argv.slice(2));

  console.log(`Searching OMR sets for theme "${theme}"...`);
  const { setIds, totalReported } = await discoverSetIds(theme);

  if (setIds.length === 0) {
    console.log(`No sets found for "${theme}". Nothing to download.`);
    return;
  }

  console.log(
    `Discovered ${setIds.length} unique sets${totalReported !== null ? ` (site reported ${totalReported})` : ''}.`
  );
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`Output directory: ${outDir}`);

  const seenFilenames = new Map<string, string>();
  const emptySets: string[] = [];
  const failures: FailureRecord[] = [];
  let downloadedCount = 0;
  let skippedCount = 0;
  let nextIndex = 0;

  async function processSet(setId: string, index: number): Promise<void> {
    const setUrl = `${SETS_URL}/${setId}`;
    let html: string;
    try {
      html = await fetchTextWithRetry(setUrl);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failures.push({ context: `Set ${setId}`, url: setUrl, error: msg });
      console.error(`[${index + 1}/${setIds.length}] Set ${setId}: FAILED (${msg})`);
      return;
    }

    const models = extractModelLinks(html);
    if (models.length === 0) {
      emptySets.push(setId);
      console.warn(`[${index + 1}/${setIds.length}] Set ${setId}: WARNING no /media/omr_models/ links found`);
      return;
    }

    for (const model of models) {
      const targetFilename = allocateFilename(model.filename, model.modelId, seenFilenames);
      const destPath = path.join(outDir, targetFilename);

      if (!force && fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
        skippedCount++;
        console.log(
          `[${index + 1}/${setIds.length}] Set ${setId}: skipped ${targetFilename} (already exists)`
        );
        continue;
      }

      try {
        const bytes = await fetchBufferWithRetry(model.url);
        const tempPath = `${destPath}.part`;
        fs.writeFileSync(tempPath, bytes);
        fs.renameSync(tempPath, destPath);
        downloadedCount++;
        const kb = (bytes.byteLength / 1024).toFixed(1);
        console.log(
          `[${index + 1}/${setIds.length}] Set ${setId}: downloaded ${targetFilename} (${kb} kB)`
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        failures.push({ context: `Set ${setId} (${targetFilename})`, url: model.url, error: msg });
        console.error(
          `[${index + 1}/${setIds.length}] Set ${setId}: FAILED ${targetFilename} (${msg})`
        );
      }
    }
  }

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= setIds.length) return;
      await processSet(setIds[idx], idx);
    }
  }

  const workerCount = Math.min(CONCURRENCY, setIds.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  console.log('\n--- Summary ---');
  console.log(`Theme searched:      ${theme}`);
  console.log(`Output directory:    ${outDir}`);
  console.log(`Sets inspected:      ${setIds.length}`);
  console.log(`Models downloaded:   ${downloadedCount}`);
  console.log(`Models skipped:      ${skippedCount}`);
  console.log(`Sets with 0 links:   ${emptySets.length}`);
  if (emptySets.length > 0) {
    console.log(`  Set IDs with 0 links: ${emptySets.join(', ')}`);
  }
  console.log(`Failures:            ${failures.length}`);
  for (const f of failures) {
    console.log(`  - ${f.context}: ${f.url} -> ${f.error}`);
  }

  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
