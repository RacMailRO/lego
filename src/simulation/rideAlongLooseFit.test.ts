import { describe, expect, it } from 'vitest';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { detectMates, type MatePart } from './mateDetector';
import { analyzeSceneMobility, axleTipLinks } from './sceneMobility';
import { detectSceneMatesCached } from './sceneMates';

const part = (
  id: string,
  ldrawId: string,
  position: Vec3,
  quaternion: Quat = [0, 0, 0, 1],
  extras: { fixed?: boolean; submodel?: string } = {}
): PartInstance => ({
  id,
  partId: `ldraw-${ldrawId}`,
  name: id,
  position,
  quaternion,
  color: '#cbd5e1',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
  ...(extras.submodel ? { submodel: extras.submodel } : {}),
  ...(extras.fixed ? { mechanical: { fixed: true } } : {}),
});

describe('looseFits second-chance mate detection', () => {
  it('rescues a 2-LDU misaligned pin/hole pair for an unmated part while rejecting 1-stud neighbors', () => {
    const baseBeam: MatePart = {
      id: 'beam',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'pin_hole-0', kind: 'pin_hole', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, source: 'primitive' },
        { id: 'pin_hole-1', kind: 'pin_hole', origin: [1, 0, 0], axis: [0, 0, 1], length: 1, source: 'primitive' },
      ],
    };
    // 0.09 studs = 1.8 LDU radial offset (beyond 0.055 strict tolerance, inside 0.11 looseFits)
    const offsetPin: MatePart = {
      id: 'pin',
      position: [0.09, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'pin_male-0', kind: 'pin_male', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, source: 'primitive' },
      ],
    };
    expect(detectMates([baseBeam, offsetPin]).mates).toHaveLength(0);
    const res = detectMates([baseBeam, offsetPin], { looseFits: true });
    expect(res.mates).toHaveLength(1);
    expect(res.mates[0].connectorBId).toBe('pin_hole-0');

    // A 1-stud offset must still not mate
    const farPin: MatePart = {
      id: 'far',
      position: [0, 0.35, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'pin_male-0', kind: 'pin_male', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, source: 'primitive' },
      ],
    };
    expect(detectMates([baseBeam, farPin], { looseFits: true }).mates).toHaveLength(0);
  });

  it('rescues a 4-LDU misaligned ball/socket when unmated', () => {
    const cup: MatePart = {
      id: 'cup',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'bs-0', kind: 'ball_socket', origin: [0, 0, 0], axis: [0, 1, 0], length: 0, source: 'primitive' },
      ],
    };
    const ball: MatePart = {
      id: 'ball',
      position: [0.19, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'b-0', kind: 'ball_stud', origin: [0, 0, 0], axis: [0, 1, 0], length: 0, source: 'primitive' },
      ],
    };
    expect(detectMates([cup, ball]).mates).toHaveLength(0);
    expect(detectMates([cup, ball], { looseFits: true }).mates).toHaveLength(1);
  });
});

describe('submodel-aware rideAlong & axleTipLinks', () => {
  it('attaches an unlinked trim part to the hinged door sharing its submodel instead of closer chassis', () => {
    const qPinY: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    const parts: PartInstance[] = [
      part('chassis-1', '32524', [0, 0, 0], [0, 0, 0, 1], { fixed: true, submodel: 'main.ldr' }),
      part('chassis-2', '32524', [1, 0, 0], [0, 0, 0, 1], { fixed: true, submodel: 'main.ldr' }),
      part('chassis-3', '32524', [2, 0, 0], [0, 0, 0, 1], { fixed: true, submodel: 'main.ldr' }),
      part('chassis-4', '32524', [3, 0, 0], [0, 0, 0, 1], { fixed: true, submodel: 'main.ldr' }),
      part('hinge-pin', '3673', [0, 0.5, 0], qPinY, { submodel: 'main.ldr' }),
      // Door assembly sits in dedicated submodel 'door.ldr'
      part('door-beam', '32316', [0, 1, 0], [0, 0, 0, 1], { submodel: 'door.ldr' }),
      // Unmated trim at [0.1, 0.5, 0.4] is closer to chassis-1 center [0,0,0] (d=0.648) than door-beam [0,1,0] (d=0.648)
      // Give trim [0.05, 0.4, 0] -> closer to chassis-1 center (0.403) than door-beam center (0.602), yet shares submodel 'door.ldr'
      part('door-trim', '3069b', [0.05, 0.4, 0], [0, 0, 0, 1], { submodel: 'door.ldr' }),
    ];

    const report = analyzeSceneMobility(parts);
    expect(report.analysis.movableIds.has('door-beam')).toBe(true);
    expect(report.analysis.movableIds.has('door-trim')).toBe(true);
    const bodyWithTrim = report.mobility.bodies.find((b) => b.includes('door-trim'));
    expect(bodyWithTrim).toContain('door-beam');
    expect(bodyWithTrim).not.toContain('chassis-1');
  });

  it('attaches an unmated small part seated coaxially on an exposed axle tip via axleTipLinks', () => {
    const qAxisX: Quat = [0, 0, 0, 1];
    // 32524 beam has hole along Y; rotate so hole runs along X ([0, 0, SQRT1_2, SQRT1_2])
    const qBeamHoleX: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    const parts: PartInstance[] = [
      part('frame', '32524', [0, 0, 0], qBeamHoleX, { fixed: true }),
      // 3705 = 4M axle along X, spanning x = -2..+2
      part('axle4', '3705', [0, 0, 0], qAxisX),
      // Small 1x1 plate seated flush on the +X tip of axle4 (at x = +2.05) with anti-stud/center at tip
      part('tipCap', '6141', [2.1, 0, 0], qBeamHoleX),
    ];

    const { mateParts, mates } = detectSceneMatesCached(parts);
    const byId = new Map(mateParts.map((mp) => [mp.id, mp]));
    const tips = axleTipLinks(parts, byId, mates);
    expect(tips).toContainEqual(['axle4', 'tipCap']);
  });
});
