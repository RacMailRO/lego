import fs from 'node:fs';
import path from 'node:path';
import type * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadNodeLDrawPartGeometry } from './nodeLDrawLoader';

const LDRAW_ROOT = path.resolve(process.cwd(), 'public', 'ldraw');

function countOuterCurveTris(
  geom: THREE.BufferGeometry,
  minSpanY: number,
  maxSpanY = Infinity
): number {
  const pos = geom.getAttribute('position');
  if (!pos) return 0;
  const idx = geom.getIndex();
  const triCount = idx ? idx.count / 3 : pos.count / 3;
  let count = 0;

  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = pos.getX(i0);
    const x1 = pos.getX(i1);
    const x2 = pos.getX(i2);
    const y0 = pos.getY(i0);
    const y1 = pos.getY(i1);
    const y2 = pos.getY(i2);
    const z0 = pos.getZ(i0);
    const z1 = pos.getZ(i1);
    const z2 = pos.getZ(i2);

    const minX = Math.min(x0, x1, x2);
    const maxZ = Math.max(z0, z1, z2);
    const spanY = Math.max(y0, y1, y2) - Math.min(y0, y1, y2);

    if (minX > 0.3 && maxZ <= 0.001 && spanY >= minSpanY && spanY <= maxSpanY) {
      count++;
    }
  }
  return count;
}

function mockLDrawFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const decoded = decodeURI(url);
      if (!decoded.startsWith('/ldraw/')) {
        return new Response('Not found', { status: 404 });
      }
      const rel = decoded.slice('/ldraw/'.length);
      const filePath = path.join(LDRAW_ROOT, rel);
      if (!filePath.startsWith(LDRAW_ROOT + path.sep) || !fs.existsSync(filePath)) {
        return new Response('Not found', { status: 404 });
      }
      const text = fs.readFileSync(filePath, 'utf8');
      return new Response(text, { status: 200 });
    })
  );
}

describe('LDraw official vs unofficial subpart scoping', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loadNodeLDrawPartGeometry keeps 71708 official and 71708p00 unofficial subparts separate', () => {
    const plain = loadNodeLDrawPartGeometry('71708');
    const patterned = loadNodeLDrawPartGeometry('71708p00');

    expect(plain).toBeDefined();
    expect(patterned).toBeDefined();
    expect(countOuterCurveTris(plain!, 0.9)).toBe(12);
    expect(countOuterCurveTris(patterned!, 0.9)).toBe(0);
  });

  it('loadLDrawPartGeometry avoids Z-fighting on 71708p00 when loaded after 71708', async () => {
    vi.resetModules();
    mockLDrawFetch();
    const freshLoader = await import('./ldrawLoader');

    const plain = await freshLoader.loadLDrawPartGeometry('71708');
    const patterned = await freshLoader.loadLDrawPartGeometry('71708p00');
    const printed = freshLoader.getCachedLDrawPrintedGeometry('71708p00');

    expect(countOuterCurveTris(plain, 0.9)).toBe(12);
    expect(countOuterCurveTris(patterned, 0.9)).toBe(0);
    expect(printed).toBeDefined();
    expect(countOuterCurveTris(printed!, 0.35, 0.45)).toBe(12);
  });

  it('loadLDrawPartGeometry keeps 71708 complete when 71708p00 is loaded first', async () => {
    vi.resetModules();
    mockLDrawFetch();
    const freshLoader = await import('./ldrawLoader');

    const patterned = await freshLoader.loadLDrawPartGeometry('71708p00');
    const plain = await freshLoader.loadLDrawPartGeometry('71708');
    const printed = freshLoader.getCachedLDrawPrintedGeometry('71708p00');

    expect(countOuterCurveTris(patterned, 0.9)).toBe(0);
    expect(countOuterCurveTris(plain, 0.9)).toBe(12);
    expect(printed).toBeDefined();
    expect(countOuterCurveTris(printed!, 0.35, 0.45)).toBe(12);
  });
});
