import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import type { Connect } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';
import { buildOmrCatalog, OMR_MODELS_DIR } from './scripts/modelIndex.ts';
import {
  buildPartsIndex,
  LDRAW_OFFICIAL_PARTS_DIR,
  LDRAW_UNOFFICIAL_PARTS_DIR,
} from './scripts/partsIndex.ts';

function getGitBranch(): string {
  try {
    return (
      execSync('git rev-parse --abbrev-ref HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim() || 'main'
    );
  } catch {
    return 'main';
  }
}

const customPort = Number(process.env.PORT) || 4720;

const ldrawRoot = path.resolve(process.cwd(), 'public', 'ldraw');
const ldrawFileCache = new Map<string, string | null>();
let pFilesSetCache: Set<string> | null = null;

function getPFilesSet(): Set<string> {
  if (pFilesSetCache) return pFilesSetCache;
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'src', 'ldraw', 'pFiles.json'), 'utf8');
    pFilesSetCache = new Set<string>(JSON.parse(raw) as string[]);
  } catch {
    pFilesSetCache = new Set<string>();
  }
  return pFilesSetCache;
}

function normalizeLDrawKey(rawName: string): string {
  const cleaned = rawName.trim().replace(/\\/g, '/').toLowerCase();
  const rel = cleaned.replace(/^(?:(?:parts|p|models)\/)+/, '');
  if (!rel || rel.includes('..')) return '';
  if (rel.endsWith('.dat') || rel.endsWith('.ldr')) return rel;
  return `${rel}.dat`;
}

function readLDrawDatCached(key: string): string | null {
  const hit = ldrawFileCache.get(key);
  if (hit !== undefined) return hit;

  let candidates: string[];
  if (key === 'ldconfig.ldr') {
    candidates = [path.join(ldrawRoot, 'LDConfig.ldr')];
  } else if (key.startsWith('s/')) {
    candidates = [path.join(ldrawRoot, 'parts', key)];
  } else if (key.startsWith('48/') || key.startsWith('8/')) {
    candidates = [
      path.join(ldrawRoot, 'p', key),
      path.join(ldrawRoot, 'p', key.replace(/^(48|8)\//, '')),
    ];
  } else if (getPFilesSet().has(key)) {
    candidates = [
      path.join(ldrawRoot, 'p', key),
      path.join(ldrawRoot, 'p', '48', key),
      path.join(ldrawRoot, 'parts', key),
    ];
  } else {
    candidates = [
      path.join(ldrawRoot, 'parts', key),
      path.join(ldrawRoot, 'parts', 's', key),
      path.join(ldrawRoot, 'p', key),
      path.join(ldrawRoot, 'p', '48', key),
    ];
  }

  // Fallback: the LDraw unofficial library (parts not released officially yet)
  if (key !== 'ldconfig.ldr') {
    candidates = [
      ...candidates,
      ...candidates.map((c) => path.join(ldrawRoot, 'unofficial', path.relative(ldrawRoot, c))),
    ];
  }

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!resolved.startsWith(ldrawRoot + path.sep)) continue;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const text = fs.readFileSync(resolved, 'utf8');
        ldrawFileCache.set(key, text);
        return text;
      }
    } catch {
      // Try next candidate
    }
  }

  ldrawFileCache.set(key, null);
  return null;
}

function collectLDrawBatch(ids: string[]): { files: Record<string, string>; missing: string[] } {
  const files: Record<string, string> = {};
  const missing: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const raw of ids) {
    const k = normalizeLDrawKey(raw);
    if (k && !visited.has(k)) {
      visited.add(k);
      queue.push(k);
    }
  }

  for (let head = 0; head < queue.length; head++) {
    const key = queue[head];
    const content = readLDrawDatCached(key);
    if (content === null) {
      missing.push(key);
      continue;
    }
    files[key] = content;
    if (key.endsWith('.ldr')) continue;

    const lines = content.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      const trimmed = lines[li].trimStart();
      if (!trimmed.startsWith('1 ')) continue;
      const tokens = trimmed.split(/\s+/);
      if (tokens.length < 15) continue;
      const subKey = normalizeLDrawKey(tokens.slice(14).join(' '));
      if (subKey && !visited.has(subKey)) {
        visited.add(subKey);
        queue.push(subKey);
      }
    }
  }

  return { files, missing };
}

function attachLDrawMiddlewares(middlewares: Connect.Server): void {
  middlewares.use('/ldraw', (req, res, next) => {
    let cleanUrl = (req.url || '/').split('?')[0].replace(/^\/+/, '');
    try {
      // "42232 - Koenigsegg.mpd" arrives as "42232%20-%20Koenigsegg.mpd"
      cleanUrl = decodeURIComponent(cleanUrl);
    } catch {
      // Malformed escape: look the name up as it came
    }
    const filePath = path.resolve(ldrawRoot, cleanUrl);
    if (!filePath.startsWith(ldrawRoot + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    next();
  });

  middlewares.use('/__api/ldraw-batch', (req, res) => {
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end('Method not allowed');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ids?: unknown };
        const ids = Array.isArray(parsed.ids)
          ? parsed.ids.filter((x): x is string => typeof x === 'string')
          : [];
        const result = collectLDrawBatch(ids);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
      } catch (err) {
        res.statusCode = 400;
        res.end(String(err));
      }
    });
  });

  middlewares.use('/__api/save-thumbnail', (req, res) => {
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end('Method not allowed');
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        const { dir = 'thumbnails', filename, dataUrl } = JSON.parse(body);
        const base64 = dataUrl.split(',')[1];
        const outDir = path.resolve(process.cwd(), 'public', dir);
        fs.mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, filename);
        fs.writeFileSync(outPath, Buffer.from(base64, 'base64'));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, bytes: Buffer.byteLength(base64, 'base64') }));
      } catch (err) {
        res.statusCode = 400;
        res.end(String(err));
      }
    });
  });
}

/**
 * Ensures missing /ldraw/* probe requests return a real 404 instead of Vite's SPA index.html,
 * and serves recursive LDraw .dat batches in one round trip via /__api/ldraw-batch.
 */
function ldrawStrict404Plugin(): Plugin {
  return {
    name: 'ldraw-strict-404',
    configureServer(server) {
      attachLDrawMiddlewares(server.middlewares);
    },
    configurePreviewServer(server) {
      attachLDrawMiddlewares(server.middlewares);
    },
  };
}

/**
 * Keeps src/models/omrCatalog.generated.json in sync with public/ldraw/models/** at dev start,
 * on build, and live in dev whenever a .mpd/.ldr is added, removed or changed.
 */
function omrModelIndexPlugin(): Plugin {
  const run = (log: (msg: string) => void) => {
    try {
      const res = buildOmrCatalog();
      if (res.written) log(`[omr-index] ${res.count} modele indexate`);
    } catch (err) {
      log(`[omr-index] eroare: ${String(err)}`);
    }
  };
  return {
    name: 'omr-model-index',
    buildStart() {
      run((m) => this.info(m));
    },
    configureServer(server) {
      server.watcher.add(OMR_MODELS_DIR);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onFs = (file: string) => {
        if (!/\.(mpd|ldr)$/i.test(file) || !path.resolve(file).startsWith(OMR_MODELS_DIR)) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => run((m) => server.config.logger.info(m)), 300);
      };
      server.watcher.on('add', onFs);
      server.watcher.on('unlink', onFs);
      server.watcher.on('change', onFs);
    },
  };
}

/**
 * Keeps src/ldraw/technicPartsIndex.json and public/ldraw/allPartsIndex.json in sync with
 * public/ldraw/parts/ and public/ldraw/unofficial/parts/ at startup, build, and live in dev.
 */
function ldrawPartsIndexPlugin(): Plugin {
  const run = (log: (msg: string) => void, force = false) => {
    try {
      const res = buildPartsIndex({ force });
      if (res.technicWritten || res.allWritten) {
        log(`[parts-index] ${res.technicCount} Technic + ${res.allCount} piese indexate`);
      }
      return res;
    } catch (err) {
      log(`[parts-index] eroare: ${String(err)}`);
      return null;
    }
  };
  return {
    name: 'ldraw-parts-index',
    buildStart() {
      run((m) => this.info(m));
    },
    configureServer(server) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const watchers: fs.FSWatcher[] = [];
      const onDatChange = (_event: string, filename: string | Buffer | null) => {
        if (filename && !filename.toString().toLowerCase().endsWith('.dat')) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          ldrawFileCache.clear();
          const res = run((m) => server.config.logger.info(m), true);
          if (res?.allWritten) {
            server.ws.send({ type: 'custom', event: 'ldraw:parts-index-updated' });
          }
        }, 300);
      };
      for (const dir of [LDRAW_OFFICIAL_PARTS_DIR, LDRAW_UNOFFICIAL_PARTS_DIR]) {
        if (!fs.existsSync(dir)) continue;
        try {
          watchers.push(fs.watch(dir, { persistent: false }, onDatChange));
        } catch {
          // Ignore watch errors on unsupported filesystems
        }
      }
      server.httpServer?.once('close', () => {
        if (timer) clearTimeout(timer);
        for (const w of watchers) w.close();
      });
    },
  };
}

export default defineConfig({
  define: {
    __GIT_BRANCH__: JSON.stringify(getGitBranch()),
  },
  plugins: [react(), tailwindcss(), ldrawStrict404Plugin(), omrModelIndexPlugin(), ldrawPartsIndexPlugin()],
  server: {
    port: customPort,
    strictPort: true,
    host: '127.0.0.1',
    proxy: {
      // Local PDF service (pdf_service/server.py) for PDF Assisted Build
      '/__pdf': {
        target: `http://127.0.0.1:${Number(process.env.PDF_SERVICE_PORT) || 4790}`,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/__pdf/, ''),
      },
    },
  },
  preview: {
    port: customPort + 1,
    strictPort: true,
    host: '127.0.0.1',
  },
});
