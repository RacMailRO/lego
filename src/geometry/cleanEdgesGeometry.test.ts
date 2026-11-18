import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildCleanEdgesGeometry, getCleanEdgesGeometry } from './cleanEdgesGeometry';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';

function edgeCount(geom: THREE.BufferGeometry): number {
  return (geom.getAttribute('position')?.count ?? 0) / 2;
}

describe('cleanEdgesGeometry', () => {
  it('suppresses coplanar T-junction seams inside flat faces while keeping real 90° corner contours', () => {
    // Flat face on z=0 split into 3 coplanar triangles forming a T-junction along x=0, y in [0, 2]:
    // Left half: (0,0,0)->(0,2,0)->(-1,1,0)  (single long edge along x=0)
    // Right half: (0,0,0)->(0,1,0)->(1,0,0) and (0,1,0)->(0,2,0)->(1,2,0) (two short edges along x=0)
    // Plus a 90° vertical wall on the bottom edge (-1,1,0)->(0,0,0) extruded to z=-1
    const positions = new Float32Array([
      // T1: left triangle
      0, 0, 0,  0, 2, 0,  -1, 1, 0,
      // T2: right-bottom triangle sharing (0,0)->(0,1)
      0, 0, 0,  1, 0, 0,  0, 1, 0,
      // T3: right-top triangle sharing (0,1)->(0,2)
      0, 1, 0,  1, 2, 0,  0, 2, 0,
      // T4: middle-right filler so x=0, y in [0, 2] is completely covered on the right side
      0, 1, 0,  1, 0, 0,  1, 2, 0,
      // T5: 90° vertical wall along (-1,1,0)->(0,0,0)
      -1, 1, 0,  0, 0, 0,  0, 0, -1,
    ]);
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const clean = buildCleanEdgesGeometry(geom, 28);
    const cleanPos = clean.getAttribute('position');

    // Inspect all emitted segments: NONE should sit internally along x=0 in z=0
    const internalTJunctionSegments: Array<[number, number, number, number]> = [];
    let hasWallCorner = false;
    for (let i = 0; i < cleanPos.count; i += 2) {
      const x0 = cleanPos.getX(i), y0 = cleanPos.getY(i), z0 = cleanPos.getZ(i);
      const x1 = cleanPos.getX(i + 1), y1 = cleanPos.getY(i + 1), z1 = cleanPos.getZ(i + 1);
      if (Math.abs(x0) < 1e-4 && Math.abs(x1) < 1e-4 && Math.abs(z0) < 1e-4 && Math.abs(z1) < 1e-4) {
        internalTJunctionSegments.push([x0, y0, x1, y1]);
      }
      const onCorner =
        Math.hypot(x0 - -1, y0 - 1, z0) + Math.hypot(x1, y1, z1) < 1e-3 ||
        Math.hypot(x1 - -1, y1 - 1, z1) + Math.hypot(x0, y0, z0) < 1e-3;
      if (onCorner) hasWallCorner = true;
    }

    expect(internalTJunctionSegments).toEqual([]);
    expect(hasWallCorner).toBe(true);
  });

  it('removes internal flat-face LDraw seams on 32072 (blue knob wheel) and 32269 (20T bevel gear) in < 50ms', async () => {
    await preloadNodeProjectGeometries([
      { partId: 'ldraw-32072' } as never,
      { partId: 'ldraw-32269' } as never,
    ]);

    for (const partId of ['32072', '32269']) {
      const geom = getCachedLDrawGeometry(partId)!;
      expect(geom).toBeDefined();

      const legacyEdges = new THREE.EdgesGeometry(geom, 28);
      const legacyCount = edgeCount(legacyEdges);

      const t0 = performance.now();
      const cleanEdges = getCleanEdgesGeometry(geom, 28);
      const elapsedMs = performance.now() - t0;
      const cleanCount = edgeCount(cleanEdges);

      expect(elapsedMs).toBeLessThan(50);
      expect(cleanCount).toBeLessThan(legacyCount * 0.82);
      expect(cleanCount).toBeGreaterThan(20);
      legacyEdges.dispose();
    }

    // Verify zero internal coplanar edges remain inside flat annular / web surfaces of 32072 & 32269:
    const countInteriorFlatEdges = (
      id: string,
      targetZ: number,
      predicate: (x0: number, y0: number, x1: number, y1: number) => boolean
    ): number => {
      const clean = getCleanEdgesGeometry(getCachedLDrawGeometry(id)!, 28);
      const p = clean.getAttribute('position');
      let count = 0;
      for (let i = 0; i < p.count; i += 2) {
        const x0 = p.getX(i), y0 = p.getY(i), z0 = p.getZ(i);
        const x1 = p.getX(i + 1), y1 = p.getY(i + 1), z1 = p.getZ(i + 1);
        if (Math.abs(Math.abs(z0) - targetZ) < 0.01 && Math.abs(z0 - z1) < 0.005) {
          if (predicate(x0, y0, x1, y1)) count++;
        }
      }
      return count;
    };

    // 32072 hub flat front/back annular ring between cross-hole (r=0.28) and outer hub rim (r=0.45): 0 internal edges
    // 32072 hub flat front/back annular quadrants (excluding the 90° slot walls near x=±0.05 / y=±0.05): 0 internal edges
    expect(
      countInteriorFlatEdges('32072', 0.5, (x0, y0, x1, y1) => {
        const mx = (x0 + x1) * 0.5;
        const my = (y0 + y1) * 0.5;
        const rm = Math.hypot(mx, my);
        return rm > 0.30 && rm < 0.43 && Math.abs(mx) > 0.06 && Math.abs(my) > 0.06;
      })
    ).toBe(0);

    // 32072 flat inner web (|z|=0.10) outside the 90° raised rib walls (|x|,|y| != 0.075): 0 internal seams
    expect(
      countInteriorFlatEdges('32072', 0.1, (x0, y0, x1, y1) => {
        const mx = (x0 + x1) * 0.5;
        const my = (y0 + y1) * 0.5;
        return Math.abs(mx) > 0.46 && Math.abs(mx) < 0.69 && Math.abs(my) > 0.085 && Math.abs(my) < 0.25;
      })
    ).toBe(0);

    // 32269 bevel gear outer solid flat ring (|z|=0.50, r in [0.86, 0.98]) has no walls: 0 internal spoke seams
    expect(
      countInteriorFlatEdges('32269', 0.5, (x0, y0, x1, y1) => {
        const rm = Math.hypot((x0 + x1) * 0.5, (y0 + y1) * 0.5);
        return rm > 0.86 && rm < 0.98;
      })
    ).toBe(0);
    // And total z=±0.50 inner edges (r in [0.28, 0.95]) dropped by > 40% vs legacy THREE.EdgesGeometry
    const legacy32269 = new THREE.EdgesGeometry(getCachedLDrawGeometry('32269')!, 28);
    const legacyPos = legacy32269.getAttribute('position');
    let legacyZ50Count = 0;
    for (let i = 0; i < legacyPos.count; i += 2) {
      const z0 = legacyPos.getZ(i), z1 = legacyPos.getZ(i + 1);
      if (Math.abs(Math.abs(z0) - 0.5) < 0.01 && Math.abs(z0 - z1) < 0.005) {
        const rm = Math.hypot(
          (legacyPos.getX(i) + legacyPos.getX(i + 1)) * 0.5,
          (legacyPos.getY(i) + legacyPos.getY(i + 1)) * 0.5
        );
        if (rm > 0.28 && rm < 0.95) legacyZ50Count++;
      }
    }
    legacy32269.dispose();
    const cleanZ50Count = countInteriorFlatEdges('32269', 0.5, (x0, y0, x1, y1) => {
      const rm = Math.hypot((x0 + x1) * 0.5, (y0 + y1) * 0.5);
      return rm > 0.28 && rm < 0.95;
    });
    expect(cleanZ50Count).toBeLessThan(legacyZ50Count * 0.6);
  });
});
