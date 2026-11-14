import fs from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

const customPort = Number(process.env.PORT) || 4720;

/**
 * Ensures missing /ldraw/* probe requests return a real 404 instead of Vite's SPA index.html,
 * so Three.js LDrawLoader can fall back cleanly between parts/, p/, and models/.
 */
function ldrawStrict404Plugin(): Plugin {
  return {
    name: 'ldraw-strict-404',
    configureServer(server) {
      server.middlewares.use('/ldraw', (req, res, next) => {
        const cleanUrl = (req.url || '/').split('?')[0].replace(/^\/+/, '');
        const filePath = path.resolve(process.cwd(), 'public', 'ldraw', cleanUrl);
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          res.statusCode = 404;
          res.end('Not found');
          return;
        }
        next();
      });

      server.middlewares.use('/__api/save-thumbnail', (req, res) => {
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
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), ldrawStrict404Plugin()],
  server: {
    port: customPort,
    strictPort: true,
    host: '127.0.0.1',
  },
  preview: {
    port: customPort + 1,
    strictPort: true,
    host: '127.0.0.1',
  },
});
