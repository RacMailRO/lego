import { describe, expect, it } from 'vitest';
import type { ExtractedConnector, GearType } from '../ldraw/connectorExtractor';
import { detectMates, rotateByQuaternion, type MatePart } from './mateDetector';

type V3 = [number, number, number];
const IDENTITY: [number, number, number, number] = [0, 0, 0, 1];
/** 90 degrees about +Y: local +Z becomes world +X. */
const ROT_Y90: [number, number, number, number] = [0, Math.SQRT1_2, 0, Math.SQRT1_2];

function segment(
  kind: ExtractedConnector['kind'],
  origin: V3,
  axis: V3,
  length: number,
  extra: Partial<ExtractedConnector> = {}
): ExtractedConnector {
  return { id: `${kind}-0`, kind, origin, axis, length, source: 'primitive', ...extra };
}

function gear(teeth: number, type: GearType, origin: V3 = [0, 0, 0], axis: V3 = [0, 0, 1]): ExtractedConnector {
  const pitchRadius = type === 'rack' || type === 'worm' ? 0 : teeth / 16;
  return {
    id: 'gear-0',
    kind: 'gear',
    origin,
    axis,
    length: 0,
    gear: { teeth, type, pitchRadius },
    ...(type === 'rack' ? { up: [0, 1, 0] as V3 } : {}),
    source: 'primitive',
  };
}

function part(id: string, position: V3, connectors: ExtractedConnector[], quaternion = IDENTITY): MatePart {
  return { id, position, quaternion, connectors };
}

/** A beam with holes along X at the given positions, hole axis Z. */
const beam = (id: string, position: V3, holesX: number[], quaternion = IDENTITY) =>
  part(
    id,
    position,
    holesX.map((x, i) => ({ ...segment('pin_hole', [x, 0, 0], [0, 0, 1], 1), id: `pin_hole-${i}` })),
    quaternion
  );

/** A 2L friction pin along Z centred on its collar. */
const pin = (id: string, position: V3, friction = true) =>
  part(id, position, [
    { ...segment('pin_male', [0, 0, -0.5], [0, 0, -1], 1, { friction }), id: 'pin_male-0' },
    { ...segment('pin_male', [0, 0, 0.5], [0, 0, 1], 1, { friction }), id: 'pin_male-1' },
  ]);

describe('rotateByQuaternion', () => {
  it('rotates +Z to +X for a 90 degree turn about Y', () => {
    const v = rotateByQuaternion(ROT_Y90, [0, 0, 1]);
    expect(v[0]).toBeCloseTo(1);
    expect(v[1]).toBeCloseTo(0);
    expect(v[2]).toBeCloseTo(0);
  });
});

describe('detectMates: pins and axles', () => {
  it('joins two stacked beams through one pin with two revolute mates', () => {
    const { mates } = detectMates([
      beam('lower', [0, 0, -0.5], [0, 1]),
      beam('upper', [0, 0, 0.5], [0, 1]),
      pin('p', [0, 0, 0]),
    ]);
    expect(mates).toHaveLength(2);
    expect(mates.every((m) => m.joint === 'revolute' && m.partAId === 'p' && m.friction)).toBe(true);
    expect(mates.map((m) => m.partBId).sort()).toEqual(['lower', 'upper']);
    // Each half is fully seated in its beam
    expect(mates.map((m) => m.overlap)).toEqual([1, 1]);
    expect(mates.map((m) => m.point[2]).sort()).toEqual([-0.5, 0.5]);
  });

  it('does not mate a pin that is beside the hole or tilted', () => {
    const shifted = detectMates([beam('b', [0, 0, 0.5], [0]), pin('p', [0.2, 0, 0])]);
    expect(shifted.mates).toHaveLength(0);

    const tilted = part('p', [0, 0, 0], [segment('pin_male', [0, 0, 0.5], [0.1, 0, 0.995], 1)]);
    expect(detectMates([beam('b', [0, 0, 0.5], [0]), tilted]).mates).toHaveLength(0);
  });

  it('does not mate a pin that has only just entered the hole', () => {
    // Pin spans z 0.9..1.9, hole spans z 0..1: 0.1 stud engaged
    const tip = part('p', [0, 0, 0.9], [segment('pin_male', [0, 0, 0.5], [0, 0, 1], 1)]);
    expect(detectMates([beam('b', [0, 0, 0.5], [0]), tip]).mates).toHaveLength(0);

    // Pushed in a further 0.2 stud it holds
    const seated = { ...tip, position: [0, 0, 0.7] as V3 };
    expect(detectMates([beam('b', [0, 0, 0.5], [0]), seated]).mates).toHaveLength(1);
  });

  it('follows part rotation', () => {
    // Beam turned so its hole axis is world X; pin along X made by rotating the same pin
    const b = beam('b', [0.5, 0, 0], [0], ROT_Y90);
    const p = { ...pin('p', [0, 0, 0]), quaternion: ROT_Y90 };
    const { mates } = detectMates([b, p]);
    expect(mates).toHaveLength(1);
    expect(Math.abs(mates[0].axis[0])).toBeCloseTo(1);
  });

  it('names the joint from the connector pair', () => {
    const axle = (id: string) => part(id, [0, 0, 0], [segment('axle_shaft', [0, 0, 0], [0, 0, 1], 4)]);
    const round = part('round', [0, 0, 1], [segment('pin_hole', [0, 0, 0], [0, 0, 1], 1)]);
    const crossHole = part('cross', [0, 0, -1], [segment('axle_bore', [0, 0, 0], [0, 0, 1], 1)]);

    const { mates } = detectMates([axle('axle'), round, crossHole]);
    const byPart = Object.fromEntries(mates.map((m) => [m.partBId, m.joint]));
    expect(byPart).toEqual({ round: 'cylindrical', cross: 'prismatic' });

    // A round pin in a cross hole still turns freely
    const pinInCross = detectMates([pin('p', [0, 0, -1.5]), crossHole]);
    expect(pinInCross.mates.map((m) => m.joint)).toEqual(['revolute']);
  });

  it('never mates two connectors of the same part', () => {
    const selfMated = part('one', [0, 0, 0], [
      segment('pin_male', [0, 0, 0], [0, 0, 1], 1),
      segment('pin_hole', [0, 0, 0], [0, 0, 1], 1),
    ]);
    expect(detectMates([selfMated]).mates).toHaveLength(0);
  });

  it('finds a long axle in a hole far from the axle centre', () => {
    const axle = part('axle', [0, 0, 0], [segment('axle_shaft', [0, 0, 0], [0, 0, 1], 12)]);
    const far = part('far', [0, 0, 5.5], [segment('pin_hole', [0, 0, 0], [0, 0, 1], 1)]);
    expect(detectMates([axle, far]).mates).toHaveLength(1);
  });

  it('mates a ball with a socket at the same centre', () => {
    const ball = part('ball', [1, 2, 3], [segment('ball_stud', [0, 0, 0], [0, 1, 0], 0, { radius: 0.4 })]);
    const socket = part('socket', [1, 2, 3.05], [segment('ball_socket', [0, 0, 0], [0, 1, 0], 0, { radius: 0.4 })]);
    expect(detectMates([ball, socket]).mates.map((m) => m.joint)).toEqual(['spherical']);
  });
});

describe('detectMates: gears', () => {
  it('meshes 8T with 24T at exactly 2 studs and puts the pitch point between them', () => {
    const { mates, warnings } = detectMates([
      part('small', [0, 0, 0], [gear(8, 'spur')]),
      part('big', [2, 0, 0], [gear(24, 'spur')]),
    ]);
    expect(warnings).toHaveLength(0);
    expect(mates).toHaveLength(1);
    expect(mates[0].gear).toMatchObject({ kind: 'parallel', teethA: 8, teethB: 24 });
    // The pitch surfaces move along Y where the gears touch
    expect(mates[0].gear?.tangent.map(Math.abs)).toEqual([0, 1, 0]);
    expect(mates[0].point).toEqual([0.5, 0, 0]);
  });

  it('warns instead of meshing when the gears are a quarter stud too far apart', () => {
    const { mates, warnings } = detectMates([
      part('small', [0, 0, 0], [gear(8, 'spur')]),
      part('big', [2.25, 0, 0], [gear(24, 'spur')]),
    ]);
    expect(mates).toHaveLength(0);
    expect(warnings.map((w) => w.kind)).toEqual(['gear_distance']);
  });

  it('ignores gears that are far apart or in different planes', () => {
    const far = detectMates([
      part('a', [0, 0, 0], [gear(8, 'spur')]),
      part('b', [4, 0, 0], [gear(24, 'spur')]),
    ]);
    expect(far.mates).toHaveLength(0);
    expect(far.warnings).toHaveLength(0);

    const offPlane = detectMates([
      part('a', [0, 0, 0], [gear(8, 'spur')]),
      part('b', [2, 0, 1], [gear(24, 'spur')]),
    ]);
    expect(offPlane.mates).toHaveLength(0);
  });

  it('meshes two double-bevel gears at 90 degrees (12T and 20T)', () => {
    // 12T on the Z axis, 1 stud from the X axis; 20T on the X axis, 0.5 stud from the Z axis
    const { mates } = detectMates([
      part('g12', [0, 0, 1], [gear(12, 'double_bevel', [0, 0, 0], [0, 0, 1])]),
      part('g20', [0.5, 0, 0], [gear(20, 'double_bevel', [0, 0, 0], [1, 0, 0])]),
    ]);
    expect(mates.map((m) => m.gear?.kind)).toEqual(['perpendicular']);
    // Distances from the pitch point to the two axes are in the tooth ratio 12:20
    expect(mates[0].point[0]).toBeCloseTo(0.6);
    expect(mates[0].point[2]).toBeCloseTo(1);
  });

  it('does not mesh plain spur gears at 90 degrees', () => {
    const { mates } = detectMates([
      part('a', [0, 0, 1], [gear(8, 'spur', [0, 0, 0], [0, 0, 1])]),
      part('b', [0.5, 0, 0], [gear(24, 'spur', [0, 0, 0], [1, 0, 0])]),
    ]);
    expect(mates).toHaveLength(0);
  });

  it('meshes a pinion with a rack one pitch radius above the pitch line', () => {
    const rack = part('rack', [0, 0, 0], [gear(10, 'rack', [0, 0, 0], [1, 0, 0])]);
    const pinion = part('pinion', [0.4, 0.5 + 0.125, 0], [gear(8, 'spur')]);
    const { mates } = detectMates([pinion, rack]);
    expect(mates.map((m) => m.gear?.kind)).toEqual(['rack']);
  });

  it('meshes a worm with a 24T gear at 2 studs', () => {
    const worm = part('worm', [0, 0, 0], [gear(1, 'worm', [0, 0, 0], [1, 0, 0])]);
    const wheel = part('wheel', [0, 2, 0], [gear(24, 'spur')]);
    const { mates } = detectMates([worm, wheel]);
    expect(mates.map((m) => m.gear?.kind)).toEqual(['worm']);
  });
});
