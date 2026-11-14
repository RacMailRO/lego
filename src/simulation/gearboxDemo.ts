import * as THREE from 'three';
import type { PartInstance, ProjectData } from '../core/types';

function qEuler(rx: number, ry: number, rz: number): [number, number, number, number] {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'));
  return [q.x, q.y, q.z, q.w];
}

function qGearX(phaseRad = 0): [number, number, number, number] {
  const qAxis = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 2, 0, 'XYZ'));
  if (phaseRad !== 0) {
    const qRoll = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), phaseRad);
    qRoll.multiply(qAxis);
    return [qRoll.x, qRoll.y, qRoll.z, qRoll.w];
  }
  return [qAxis.x, qAxis.y, qAxis.z, qAxis.w];
}

function makePart(
  id: string,
  partId: string,
  name: string,
  color: string,
  position: [number, number, number],
  quaternion: [number, number, number, number],
  mechanical?: PartInstance['mechanical']
): PartInstance {
  return {
    id,
    partId,
    name,
    color,
    position,
    quaternion,
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
    ...(mechanical ? { mechanical } : {}),
  };
}

/**
 * ID-urile pieselor care formează axul culisant din mijloc al cutiei de viteze.
 */
export const GEARBOX_SLIDING_PART_IDS = [
  'gb-axle-mid',
  'gb-gear-mid-16',
  'gb-gear-mid-8',
] as const;

/**
 * Construiește modelul „Cutie de Viteze 2 Trepte (Ax Culisant + Motor M)”:
 * - 2 grinzi galbene 5M (32316) ancorate vertical la x = -2.5 și +2.5 (spațiu liber interior 4M: [-2.0 .. +2.0])
 * - Ax jos (y=1): Motor M (60 RPM) + ax 8 + 2 roți 16T (4019) la -1.5 și +0.5 + bucșă la +1.5
 * - Ax mijloc culisant (y=3): ax 8 + roată 16T (4019) + roată 8T (10928)
 *   - slideX = 0.0 -> Treapta 1 (16T:16T -> 1:1)
 *   - slideX = 1.0 -> Neutru (decuplat -> 0)
 *   - slideX = 2.0 -> Treapta 2 (8T:24T -> 1:3)
 * - Ax sus (y=5): ax 8 + roată 16T (4019) la -1.5 + bucșă la +0.5 + roată 24T (3648b) la +1.5 + roată galbenă cu 4 lobi (32072) la +3.65
 */
export function buildTwoSpeedGearboxProject(): ProjectData {
  const qBeamVert = qEuler(Math.PI / 2, 0, -Math.PI / 2);
  const qAxisX = qGearX(0);
  const qGearMid16 = qGearX(Math.PI / 16); // +11.25 deg: gol la +Y/-Y față de 16T jos și sus
  const qGearMid8 = qGearX(Math.PI / 8); // +22.5 deg: gol la +Y față de dintele la -Y al 24T sus
  const qGearTop24 = qGearX(0); // 0 deg: dinte la -Y intră în golul 8T mijloc
  const qIdentity: [number, number, number, number] = [0, 0, 0, 1];

  const LBG = '#A0A5A9';
  const DBG = '#6C6E68';
  const BLK = '#1B2A34';
  const YEL = '#F2CD37';

  const parts: PartInstance[] = [
    // Cadru fix: 2 grinzi 5M galbene verticale (găuri la y = 1, 2, 3, 4, 5), spațiu liber interior 4.0M ([-2.0 .. +2.0])
    makePart('gb-beam-left', 'ldraw-32316', 'Beam 5M Stânga', YEL, [-2.5, 3.0, 0], qBeamVert, { fixed: true }),
    makePart('gb-beam-right', 'ldraw-32316', 'Beam 5M Dreapta', YEL, [2.5, 3.0, 0], qBeamVert, { fixed: true }),

    // Ax jos (y = 1): Motor M + ax 8 + 2 roți 16T + bucșă (sloturi 1M: -1.5, +0.5, +1.5)
    makePart('gb-motor', 'motor-m', 'Motor M (60 RPM)', DBG, [-5.6, 1.0, 0], qIdentity, {
      fixed: true,
      rpm: 60,
      direction: 1,
    }),
    makePart('gb-axle-bot', 'ldraw-3707', 'Ax 8 Jos (Motor)', BLK, [-0.5, 1.0, 0], qIdentity),
    makePart('gb-gear-bot-1', 'ldraw-4019', 'Roată 16T Jos #1', LBG, [-1.5, 1.0, 0], qAxisX),
    makePart('gb-gear-bot-2', 'ldraw-4019', 'Roată 16T Jos #2', LBG, [0.5, 1.0, 0], qAxisX),
    makePart('gb-bush-bot', 'ldraw-3713', 'Bucșă 1M Jos', LBG, [1.5, 1.0, 0], qAxisX),

    // Ax mijloc culisant (y = 3): ax 8 + roată 16T ([-2.0..-1.0]) + roată 8T ([-1.0..0.0]) la slideX=0
    makePart('gb-axle-mid', 'ldraw-3707', 'Ax 8 Mijloc (Culisant)', BLK, [-1.0, 3.0, 0], qIdentity),
    makePart('gb-gear-mid-16', 'ldraw-4019', 'Roată 16T Mijloc', LBG, [-1.5, 3.0, 0], qGearMid16),
    makePart('gb-gear-mid-8', 'ldraw-10928', 'Roată 8T Mijloc', DBG, [-0.5, 3.0, 0], qGearMid8),

    // Ax sus ieșire (y = 5): ax 8 + roată 16T (-1.5) + bucșă (+0.5) + roată 24T (+1.5) + indicator galben (+3.65)
    makePart('gb-axle-top', 'ldraw-3707', 'Ax 8 Sus (Ieșire)', BLK, [0.5, 5.0, 0], qIdentity),
    makePart('gb-gear-top-16', 'ldraw-4019', 'Roată 16T Sus', LBG, [-1.5, 5.0, 0], qAxisX),
    makePart('gb-bush-top', 'ldraw-3713', 'Bucșă 1M Sus', LBG, [0.5, 5.0, 0], qAxisX),
    makePart('gb-gear-top-24', 'ldraw-3648b', 'Roată 24T Sus', LBG, [1.5, 5.0, 0], qGearTop24),
    makePart('gb-knob-top', 'ldraw-32072', 'Roată Galbenă Ieșire', YEL, [3.65, 5.0, 0], qAxisX),
  ];

  const now = new Date().toISOString();
  return {
    version: '1.0.0',
    id: 'demo-gearbox-2v',
    name: 'Cutie 2 Viteze + Motor M',
    createdAt: now,
    updatedAt: now,
    scene: {
      parts,
      groups: [],
      connections: [],
    },
  };
}
