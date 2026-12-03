import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { PartInstance } from '../core/types';
import { parseMPDText } from '../ldraw/mpdImporter';
import { exportPartsToSteppedMPD } from './mpdExport';

const RX_180 = new THREE.Matrix4().makeRotationX(Math.PI);

function makePart(id: string, partId: string, position: [number, number, number], quat: THREE.Quaternion): PartInstance {
  return {
    id,
    partId,
    name: id,
    position,
    quaternion: [quat.x, quat.y, quat.z, quat.w],
    color: '#000000',
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
  };
}

/** Same conversion importMPDToProject applies to each placement. */
function importPose(matrix: THREE.Matrix4, mirrored: boolean) {
  const sceneMat = RX_180.clone().multiply(matrix).multiply(RX_180);
  const proper = mirrored ? sceneMat.clone().multiply(new THREE.Matrix4().makeScale(-1, 1, 1)) : sceneMat;
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  proper.decompose(pos, quat, scale);
  return { pos: pos.multiplyScalar(0.05), quat: quat.normalize(), det: sceneMat.determinant() };
}

describe('exportPartsToSteppedMPD', () => {
  const q1 = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 1.1, -0.7));
  const q2 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
  const parts = [
    makePart('a', 'ldraw-32523', [1.5, 2, -3], q1),
    makePart('b', 'ldraw-3713', [0, 0.25, 4], q2),
    makePart('c', 'ldraw-32140__mirror_x', [-2, 1, 0.5], q1),
    makePart('d', 'ldraw-2780', [5, 0, 0], q2),
  ];
  const text = exportPartsToSteppedMPD(parts, {
    title: 'Test Model',
    steps: [
      { label: 'PDF step 1', partIds: ['a'] },
      { label: 'PDF step 2', partIds: ['b', 'c'] },
    ],
    colorCodeFor: (p) => (p.id === 'a' ? 72 : 0),
  });

  it('writes one 0 STEP per step plus the unassigned step', () => {
    expect(text.match(/^0 STEP$/gm)?.length).toBe(3);
    expect(text).toContain('0 // PDF step 2');
    expect(text).toContain('0 // unassigned parts');
  });

  it('round-trips poses through the importer math', () => {
    const { placements } = parseMPDText(text);
    expect(placements.map((p) => p.ldrawId)).toEqual(['32523', '3713', '32140', '2780']);
    expect(placements[0].colorCode).toBe('72');
    placements.forEach((pl, i) => {
      const mirrored = parts[i].partId.endsWith('__mirror_x');
      const back = importPose(pl.matrix, mirrored);
      expect(back.det < 0).toBe(mirrored);
      const src = parts[i];
      expect(back.pos.x).toBeCloseTo(src.position[0], 3);
      expect(back.pos.y).toBeCloseTo(src.position[1], 3);
      expect(back.pos.z).toBeCloseTo(src.position[2], 3);
      const srcQ = new THREE.Quaternion(...src.quaternion);
      expect(Math.abs(back.quat.dot(srcQ))).toBeCloseTo(1, 4);
    });
  });
});

describe('Studio-compatible part numbers', () => {
  const q = new THREE.Quaternion();
  const pins = [makePart('p', 'ldraw-61332', [0, 0, 0], q), makePart('n', 'ldraw-3713', [1, 0, 0], q)];
  const opts = { title: 'Pins', steps: [], colorCodeFor: () => 0 };

  it('writes the friction pin remodel 61332 as the original 2780 by default', () => {
    const lines = exportPartsToSteppedMPD(pins, opts).split('\r\n').filter((l) => l.startsWith('1 '));
    expect(lines.map((l) => l.split(' ').pop())).toEqual(['2780.dat', '3713.dat']);
  });

  it('keeps the LDraw remodel when asked to', () => {
    expect(exportPartsToSteppedMPD(pins, { ...opts, legacyPartIds: false })).toContain(' 61332.dat');
  });
});
