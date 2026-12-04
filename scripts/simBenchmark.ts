/**
 * Headless simulation benchmark & invariance harness across bundled OMR models.
 *
 * Usage:
 *   npm run bench:sim -- --invariance --limits --save scratch/baseline.json
 *   npm run bench:sim -- --compare scratch/baseline.json
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

async function main(): Promise<void> {
  const server = await createServer({
    root: projectRoot,
    configFile: false,
    server: { middlewareMode: true, watch: null },
    appType: 'custom',
    logLevel: 'error',
  });
  try {
    const mod = (await server.ssrLoadModule('/scripts/simBenchmarkCore.ts')) as {
      runSimBenchmark: (argv: string[]) => Promise<void>;
    };
    await mod.runSimBenchmark(process.argv.slice(2));
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
