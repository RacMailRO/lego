import { describe, expect, it } from 'vitest';
import { composePreviewPoses } from './kinematicSolver';
import type { JointType, Mate } from './mateDetector';
import type { MechanismAnalysis } from './mechanismGraph';
import { analyzeMobility, type Mechanism, type MobilityPart } from './mobility';

type V3 = [number, number, number];
const X: V3 = [1, 0, 0];
const Y: V3 = [0, 1, 0];
const Z: V3 = [0, 0, 1];

let mateCounter = 0;
function mate(joint: JointType, a: string, b: string, point: V3, axis: V3 = Z, gear?: Mate['gear']): Mate {
  return {
    id: `m${mateCounter++}`,
    joint,
    partAId: a,
    connectorAId: 'a',
    partBId: b,
    connectorBId: 'b',
    point,
    axis,
    overlap: 1,
    ...(gear ? { gear } : {}),
  };
}

const part = (id: string, position: V3 = [0, 0, 0], extra: Partial<MobilityPart> = {}): MobilityPart => ({
  id,
  position,
  ...extra,
});

/** Signed angular ratio of a member along a reference axis. */
function signedRatio(mechanism: Mechanism, partId: string, axis: V3): number {
  const m = mechanism.members.find((x) => x.partId === partId);
  if (!m) return 0;
  return m.ratio * (m.axis[0] * axis[0] + m.axis[1] * axis[1] + m.axis[2] * axis[2]);
}

describe('analyzeMobility: pin-jointed beams', () => {
  it('two beams on one pin axis: 1 DOF about that axis', () => {
    const result = analyzeMobility(
      [part('base', [0, 0, 0], { weight: 10 }), part('arm', [1, 0, 0])],
      [mate('revolute', 'arm', 'base', [0, 0, 0])]
    );
    expect(result.dof).toBe(1);
    expect(result.movingPartIds).toEqual(['arm']);
    const member = result.mechanisms[0].members[0];
    expect(member.mode).toBe('rotate');
    expect(Math.abs(member.axis[2])).toBeCloseTo(1);
    // The rotation axis passes through the pin
    expect(Math.hypot(member.pivot[0], member.pivot[1])).toBeCloseTo(0);
  });

  it('two parallel pins: rigid, one body', () => {
    const result = analyzeMobility(
      [part('a'), part('b')],
      [mate('revolute', 'a', 'b', [0, 0, 0]), mate('revolute', 'a', 'b', [1, 0, 0])]
    );
    expect(result.dof).toBe(0);
    expect(result.bodies).toHaveLength(1);
  });

  it('two collinear pins: still 1 DOF (redundant constraints are not double counted)', () => {
    const result = analyzeMobility(
      [part('a', [0, 0, 0], { weight: 5 }), part('b')],
      [mate('revolute', 'a', 'b', [0, 0, 0]), mate('revolute', 'a', 'b', [0, 0, 2])]
    );
    expect(result.dof).toBe(1);
  });

  it('keeps the hinge when the second collinear pin is misaligned by a thousandth of a radian', () => {
    const tilted: V3 = [0.001, 0, 0.9999995];
    const result = analyzeMobility(
      [part('a', [0, 0, 0], { weight: 5 }), part('b')],
      [mate('revolute', 'a', 'b', [0, 0, 0]), mate('revolute', 'a', 'b', [0, 0, 2], tilted)]
    );
    expect(result.dof).toBe(1);
  });

  it('three beams in a triangle: rigid although no pair is rigid on its own', () => {
    const result = analyzeMobility(
      [part('a', [0, 0, 0], { weight: 3 }), part('b'), part('c')],
      [
        mate('revolute', 'a', 'b', [0, 0, 0]),
        mate('revolute', 'b', 'c', [2, 0, 0]),
        mate('revolute', 'c', 'a', [1, 2, 0]),
      ]
    );
    expect(result.bodies).toHaveLength(1);
    expect(result.dof).toBe(0);
    expect(result.anchoredPartIds.sort()).toEqual(['a', 'b', 'c']);
  });

  it('collapses a 3-body rigid triangle into ground while keeping a 4th hinged arm mobile', () => {
    const result = analyzeMobility(
      [part('a', [0, 0, 0], { weight: 3 }), part('b', [2, 0, 0]), part('c', [1, 2, 0]), part('arm', [3, 0, 0])],
      [
        mate('revolute', 'a', 'b', [0, 0, 0]),
        mate('revolute', 'b', 'c', [2, 0, 0]),
        mate('revolute', 'c', 'a', [1, 2, 0]),
        mate('revolute', 'arm', 'b', [2, 0, 0]),
      ]
    );
    expect(result.bodies).toHaveLength(2);
    expect(result.dof).toBe(1);
    expect(result.movingPartIds).toEqual(['arm']);
    expect(result.anchoredPartIds.sort()).toEqual(['a', 'b', 'c']);
  });

  it('four-bar linkage: 1 DOF closed loop moving all three free links', () => {
    const result = analyzeMobility(
      [part('ground', [2, 0, 0], { weight: 10 }), part('crank'), part('coupler'), part('rocker')],
      [
        mate('revolute', 'crank', 'ground', [0, 0, 0]),
        mate('revolute', 'coupler', 'crank', [0, 2, 0]),
        mate('revolute', 'rocker', 'coupler', [4, 2, 0]),
        mate('revolute', 'rocker', 'ground', [4, 0, 0]),
      ]
    );
    expect(result.dof).toBe(1);
    expect(result.movingPartIds.sort()).toEqual(['coupler', 'crank', 'rocker']);
    // Parallelogram: the coupler translates while crank and rocker turn together
    const mech = result.mechanisms[0];
    expect(mech.members.find((m) => m.partId === 'coupler')?.mode).toBe('translate');
    expect(signedRatio(mech, 'crank', Z)).toBeCloseTo(signedRatio(mech, 'rocker', Z));
  });
});

describe('analyzeMobility: pins and axles as parts', () => {
  it('a plain pin joining two beams becomes a hinge between them and stays with one beam', () => {
    const result = analyzeMobility(
      [part('lower', [0, 0, 0], { weight: 5 }), part('upper'), part('pin', [0, 0, 0], { plainPin: true })],
      [mate('revolute', 'pin', 'lower', [0, 0, -0.5]), mate('revolute', 'pin', 'upper', [0, 0, 0.5])]
    );
    expect(result.dof).toBe(1);
    expect(result.passiveDof).toBe(0);
    expect(result.movingPartIds).toEqual(['upper']);
  });

  it('a plain pin sitting in a single hole adds no freedom', () => {
    const result = analyzeMobility(
      [part('beam'), part('pin', [0, 0, 0], { plainPin: true })],
      [mate('revolute', 'pin', 'beam', [0, 0, 0])]
    );
    expect(result.mechanisms).toHaveLength(0);
  });

  it('a bare axle in round holes spins passively; with a gear on it the motion counts', () => {
    const frame = part('frame', [0, 0, 0], { weight: 10 });
    const axle = part('axle', [0, 0, 0], { slender: true });
    const holes = [mate('cylindrical', 'axle', 'frame', [0, 0, -1]), mate('cylindrical', 'axle', 'frame', [0, 0, 1])];

    const bare = analyzeMobility([frame, axle], holes);
    expect(bare.dof).toBe(0);
    expect(bare.passiveDof).toBe(1);
    expect(bare.movingPartIds).toEqual([]);

    const withGear = analyzeMobility([frame, axle, part('gear')], [...holes, mate('prismatic', 'axle', 'gear', [0, 0, 0])]);
    expect(withGear.dof).toBe(1);
    expect(withGear.movingPartIds.sort()).toEqual(['axle', 'gear']);
  });

  it('exposes axial sliding when asked to', () => {
    const result = analyzeMobility(
      [part('frame', [0, 0, 0], { weight: 10 }), part('axle', [0, 0, 0], { slender: true })],
      [mate('cylindrical', 'axle', 'frame', [0, 0, -1]), mate('cylindrical', 'axle', 'frame', [0, 0, 1])],
      { ignoreAxialSliding: false }
    );
    expect(result.passiveDof).toBe(2);
    expect(result.mechanisms.map((m) => m.members[0].mode).sort()).toEqual(['rotate', 'translate']);
  });

  it('rigid links attach parts that have no mate', () => {
    const result = analyzeMobility(
      [part('frame', [0, 0, 0], { weight: 10 }), part('rim'), part('tyre')],
      [mate('revolute', 'rim', 'frame', [0, 0, 0])],
      { rigidLinks: [['rim', 'tyre']] }
    );
    expect(result.movingPartIds.sort()).toEqual(['rim', 'tyre']);
  });
});

describe('analyzeMobility: motions and components', () => {
  it('a two-link arm gives one motion per joint: the shoulder carries the forearm rigidly', () => {
    const result = analyzeMobility(
      [part('base', [0, 0, 0], { weight: 10 }), part('upper', [1, 0, 0], { weight: 2 }), part('fore', [3, 0, 0])],
      [mate('revolute', 'upper', 'base', [0, 0, 0]), mate('revolute', 'fore', 'upper', [2, 0, 0])]
    );
    expect(result.dof).toBe(2);
    const shoulder = result.mechanisms.find((m) => m.partIds.length === 2)!;
    const elbow = result.mechanisms.find((m) => m.partIds.length === 1)!;
    // Shoulder: both links turn together about the shoulder pin, the elbow stays straight
    expect(shoulder.driverPartId).toBe('upper');
    expect(signedRatio(shoulder, 'upper', Z)).toBeCloseTo(signedRatio(shoulder, 'fore', Z));
    for (const m of shoulder.members) expect(Math.hypot(m.pivot[0], m.pivot[1])).toBeCloseTo(0);
    // Elbow: only the forearm moves, about the elbow pin
    expect(elbow.partIds).toEqual(['fore']);
    expect(elbow.members[0].pivot[0]).toBeCloseTo(2);
    // Both motions share the upper arm's chain, so they are one component
    expect(shoulder.componentId).toBe(elbow.componentId);
  });

  it('two doors hinged on parts that never move are separate components', () => {
    // Each door hangs on its own pillar; the pillars are bolted to the frame and never move
    const result = analyzeMobility(
      [
        part('frame', [0, 0, 0], { weight: 20 }),
        part('pillarL', [-3, 0, 0], { weight: 3 }),
        part('pillarR', [3, 0, 0], { weight: 3 }),
        part('doorL', [-4, 0, 0]),
        part('doorR', [4, 0, 0]),
      ],
      [
        mate('revolute', 'pillarL', 'frame', [-3, 0, 0]),
        mate('revolute', 'pillarL', 'frame', [-3, 1, 0]),
        mate('revolute', 'pillarR', 'frame', [3, 0, 0]),
        mate('revolute', 'pillarR', 'frame', [3, 1, 0]),
        mate('revolute', 'doorL', 'pillarL', [-3, 0, 1], Y),
        mate('revolute', 'doorR', 'pillarR', [3, 0, 1], Y),
      ]
    );
    expect(result.dof).toBe(2);
    expect(result.mechanisms.map((m) => m.partIds).sort()).toEqual([['doorL'], ['doorR']]);
    expect(result.mechanisms[0].componentId).not.toBe(result.mechanisms[1].componentId);
  });

  it('does not report a body as moving because of numerical leakage', () => {
    // A second hinge misaligned by a thousandth of a radian leaves an approximate null vector
    const tilted: V3 = [0.001, 0, 0.9999995];
    const result = analyzeMobility(
      [part('base', [0, 0, 0], { weight: 10 }), part('arm', [1, 0, 0], { weight: 2 }), part('bystander', [0, 3, 0])],
      [
        mate('revolute', 'arm', 'base', [0, 0, 0]),
        mate('revolute', 'arm', 'base', [0, 0, 2], tilted),
        mate('revolute', 'bystander', 'base', [0, 3, 0]),
        mate('revolute', 'bystander', 'base', [1, 3, 0]),
      ]
    );
    expect(result.movingPartIds).toEqual(['arm']);
  });
});

describe('analyzeMobility: gears', () => {
  const frame = part('frame', [1, 0, 0], { weight: 10 });

  it('8T driving 24T: 1 DOF, opposite directions, ratio 1/3', () => {
    const result = analyzeMobility(
      [frame, part('small', [0, 0, 0], { weight: 2 }), part('big', [2, 0, 0])],
      [
        mate('revolute', 'small', 'frame', [0, 0, 0]),
        mate('revolute', 'big', 'frame', [2, 0, 0]),
        mate('gear', 'small', 'big', [0.5, 0, 0], Z, { kind: 'parallel', teethA: 8, teethB: 24, tangent: Y }),
      ]
    );
    expect(result.dof).toBe(1);
    const mech = result.mechanisms[0];
    expect(mech.hasGear).toBe(true);
    expect(signedRatio(mech, 'big', Z) / signedRatio(mech, 'small', Z)).toBeCloseTo(-1 / 3);
  });

  it('the same gears without a mesh turn independently: 2 DOF', () => {
    const result = analyzeMobility(
      [frame, part('small'), part('big', [2.5, 0, 0])],
      [mate('revolute', 'small', 'frame', [0, 0, 0]), mate('revolute', 'big', 'frame', [2.5, 0, 0])]
    );
    expect(result.dof).toBe(2);
    expect(result.mechanisms.every((m) => m.partIds.length === 1)).toBe(true);
  });

  it('bevel pair 12T/20T at 90 degrees: ratio 12/20', () => {
    // 12T on the Z axis at z = 1, 20T on the X axis at x = 0.5, pitch point at (0.6, 0, 1)
    const result = analyzeMobility(
      [frame, part('g12', [0, 0, 1], { weight: 2 }), part('g20', [0.5, 0, 0])],
      [
        mate('revolute', 'g12', 'frame', [0, 0, 1], Z),
        mate('revolute', 'g20', 'frame', [0.5, 0, 0], X),
        mate('gear', 'g12', 'g20', [0.6, 0, 1], Z, { kind: 'perpendicular', teethA: 12, teethB: 20, tangent: Y }),
      ]
    );
    expect(result.dof).toBe(1);
    const mech = result.mechanisms[0];
    expect(Math.abs(signedRatio(mech, 'g20', X) / signedRatio(mech, 'g12', Z))).toBeCloseTo(12 / 20);
  });

  it('pinion and rack: the rack travels one pitch radius per radian', () => {
    const result = analyzeMobility(
      [frame, part('pinion', [0, 0.5, 0], { weight: 2 }), part('rack', [0, 0, 0])],
      [
        mate('revolute', 'pinion', 'frame', [0, 0.5, 0], Z),
        mate('prismatic', 'rack', 'frame', [0, 0, 0], X),
        mate('gear', 'pinion', 'rack', [0, 0, 0], Z, { kind: 'rack', teethA: 8, teethB: 10, tangent: X }),
      ],
      { lockAxlesInCrossHoles: false }
    );
    expect(result.dof).toBe(1);
    const rack = result.mechanisms[0].members.find((m) => m.partId === 'rack');
    expect(rack?.mode).toBe('translate');
    expect(rack?.ratio).toBeCloseTo(0.5);
    expect(Math.abs(rack?.axis[0] ?? 0)).toBeCloseTo(1);
  });

  it('worm driving a 24T gear: 24 worm turns per gear turn', () => {
    const result = analyzeMobility(
      [frame, part('worm', [0, 0, 0], { weight: 2 }), part('wheel', [0, 2, 0])],
      [
        mate('revolute', 'worm', 'frame', [0, 0, 0], X),
        mate('revolute', 'wheel', 'frame', [0, 2, 0], Z),
        mate('gear', 'wheel', 'worm', [0, 0.5, 0], Z, {
          kind: 'worm',
          teethA: 24,
          teethB: 1,
          tangent: X,
          wormIsA: false,
          wormAxis: X,
        }),
      ]
    );
    expect(result.dof).toBe(1);
    const mech = result.mechanisms[0];
    expect(Math.abs(signedRatio(mech, 'worm', X) / signedRatio(mech, 'wheel', Z))).toBeCloseTo(24);
  });

  it('differential: 2 DOF, the carrier turns at the mean of the two outputs', () => {
    const result = analyzeMobility(
      [
        frame,
        part('left', [-0.5, 0, 0], { weight: 4 }),
        part('right', [0.5, 0, 0], { weight: 3 }),
        part('carrier', [0, 0, 0], { weight: 2 }),
        part('planet', [0, 0.5, 0]),
      ],
      [
        mate('revolute', 'left', 'frame', [-0.5, 0, 0], X),
        mate('revolute', 'right', 'frame', [0.5, 0, 0], X),
        mate('revolute', 'carrier', 'frame', [0, 0, 0], X),
        mate('revolute', 'planet', 'carrier', [0, 0.5, 0], Y),
        mate('gear', 'left', 'planet', [-0.5, 0.5, 0], X, { kind: 'perpendicular', teethA: 12, teethB: 12, tangent: Z }),
        mate('gear', 'right', 'planet', [0.5, 0.5, 0], X, { kind: 'perpendicular', teethA: 12, teethB: 12, tangent: Z }),
      ]
    );
    expect(result.dof).toBe(2);
    // No special case in the code: each mode drives one output with the other held
    for (const mech of result.mechanisms) {
      const left = signedRatio(mech, 'left', X);
      const right = signedRatio(mech, 'right', X);
      expect(signedRatio(mech, 'carrier', X)).toBeCloseTo((left + right) / 2);
    }
    const drives = result.mechanisms.map((m) => [signedRatio(m, 'left', X), signedRatio(m, 'right', X)]);
    expect(drives.map(([l, r]) => [Math.abs(l) > 0.5, Math.abs(r) > 0.5])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  it('chain loop: advances links along closed polyline proportionally to sprocket angle', () => {
    const idQ = [0, 0, 0, 1] as const;
    const links = [
      { partId: 'c0', position: [0, 0, 0] as V3, quaternion: [...idQ] as [number, number, number, number] },
      { partId: 'c1', position: [1, 0, 0] as V3, quaternion: [...idQ] as [number, number, number, number] },
      { partId: 'c2', position: [1, 1, 0] as V3, quaternion: [...idQ] as [number, number, number, number] },
      { partId: 'c3', position: [0, 1, 0] as V3, quaternion: [...idQ] as [number, number, number, number] },
    ];
    const rest = new Map(links.map((l) => [l.partId, { position: l.position, quaternion: l.quaternion }]));
    const analysis: MechanismAnalysis = {
      anchoredIds: new Set(),
      movableIds: new Set(links.map((l) => l.partId)),
      assemblies: [],
      assemblyByPartId: new Map(),
      chainLoops: [
        {
          id: 'chain-1',
          links,
          arcLengths: [0, 1, 2, 3],
          totalLength: 4,
          modeId: 'mode-sprocket',
          driverPartId: 'sprocket',
          driverRatio: 1,
          pitchRadius: 1,
          directionSign: 1,
        },
      ],
    };

    const poses = composePreviewPoses(analysis, rest, { 'mode-sprocket': 1 });
    const byId = new Map(poses.map((p) => [p.id, p]));
    expect(byId.get('c0')?.position).toEqual([1, 0, 0]);
    expect(byId.get('c1')?.position).toEqual([1, 1, 0]);
    expect(byId.get('c2')?.position).toEqual([0, 1, 0]);
    expect(byId.get('c3')?.position).toEqual([0, 0, 0]);

    // Multi-mode driver summation: driving via a secondary mode in `drivers` also advances the chain
    analysis.chainLoops![0].drivers = [
      { modeId: 'mode-sprocket', ratio: 1 },
      { modeId: 'mode-crank', ratio: 2 },
    ];
    const poses2 = composePreviewPoses(analysis, rest, { 'mode-crank': 1 });
    const byId2 = new Map(poses2.map((p) => [p.id, p]));
    expect(byId2.get('c0')?.position).toEqual([1, 1, 0]);
    expect(byId2.get('c1')?.position).toEqual([0, 1, 0]);
  });

  it('chain coupling mate: two sprockets rotate in the same direction', () => {
    const result = analyzeMobility(
      [frame, part('s1', [0, 0, 0], { weight: 2 }), part('s2', [0, 0, 5])],
      [
        mate('revolute', 's1', 'frame', [0, 0, 0], X),
        mate('revolute', 's2', 'frame', [0, 0, 5], X),
        mate('gear', 's1', 's2', [0, 0, 0], X, { kind: 'chain', teethA: 16, teethB: 16, tangent: X }),
      ]
    );
    expect(result.dof).toBe(1);
    const mech = result.mechanisms[0];
    expect(signedRatio(mech, 's2', X) / signedRatio(mech, 's1', X)).toBeCloseTo(1);
  });

  it('slider-crank: piston slides along cylinder axis and rod stays attached', () => {
    const idQ = [0, 0, 0, 1] as [number, number, number, number];
    const rest = new Map([
      ['rod', { position: [0, 1, 0] as V3, quaternion: [...idQ] as [number, number, number, number] }],
      ['piston', { position: [0, 2, 0] as V3, quaternion: [...idQ] as [number, number, number, number] }],
    ]);
    const analysis: MechanismAnalysis = {
      anchoredIds: new Set(),
      movableIds: new Set(['rod', 'piston']),
      assemblies: [
        {
          id: 'asm-crank',
          name: 'Crank',
          kind: 'hinge',
          partIds: ['rod', 'piston'],
          members: [{ partId: 'rod', name: 'rod', mode: 'rotate', axis: X, pivot: [0, 0, 0], ratio: 1 }],
          gearRatioSummary: '1 DOF',
          dof: 1,
          modes: [
            {
              id: 'mode-crank',
              name: 'Rotire',
              members: [{ partId: 'rod', name: 'rod', mode: 'rotate', axis: X, pivot: [0, 0, 0], ratio: 1 }],
              summary: '1.00x',
            },
          ],
        },
      ],
      assemblyByPartId: new Map(),
      sliderCranks: [
        {
          rodPartId: 'rod',
          pistonPartId: 'piston',
          crankPinRest: [0, 0, 0.5],
          pistonBallRest: [0, 2, 0],
          cylinderAxis: Y,
        },
      ],
    };

    const poses = composePreviewPoses(analysis, rest, { 'mode-crank': Math.PI / 2 });
    const byId = new Map(poses.map((p) => [p.id, p]));
    const pistonPos = byId.get('piston')!.position;
    // Piston only moves along Y (X and Z remain 0)
    expect(pistonPos[0]).toBeCloseTo(0);
    expect(pistonPos[2]).toBeCloseTo(0);
    expect(pistonPos[1]).not.toBeCloseTo(2);
  });

  it('marks self-spin of a 2-ball tie-rod link about its ball-to-ball line as passive', () => {
    const result = analyzeMobility(
      [
        part('frame', [0, 0, 0], { weight: 10 }),
        part('link', [0, 1.5, 0], { weight: 0.25 }),
      ],
      [
        mate('spherical', 'link', 'frame', [0, 0, 0]),
        mate('spherical', 'link', 'frame', [0, 3, 0]),
      ]
    );
    expect(result.passiveDof).toBe(1);
    expect(result.dof).toBe(0);
    expect(result.mechanisms[0].passive).toBe(true);
  });

  it('anchors separate structural frames coupled only by gears/chain without floating DOFs', () => {
    const result = analyzeMobility(
      [
        part('frameA', [0, 0, 0], { weight: 20 }),
        part('shaftA', [0, 1, 0], { weight: 1 }),
        part('frameB', [0, 0, 6], { weight: 15 }),
        part('shaftB', [0, 1, 6], { weight: 1 }),
      ],
      [
        mate('revolute', 'shaftA', 'frameA', [0, 1, 0], X),
        mate('revolute', 'shaftB', 'frameB', [0, 1, 6], X),
        mate('gear', 'shaftA', 'shaftB', [0, 1, 0], X, {
          kind: 'chain',
          teethA: 16,
          teethB: 16,
          tangent: X,
        }),
      ]
    );
    // frameA and frameB are both stationary frames -> only 1 coupled shaft rotation DOF (no 5 floating DOFs)
    expect(result.dof).toBe(1);
    expect(result.mechanisms).toHaveLength(1);
    expect(signedRatio(result.mechanisms[0], 'shaftB', X) / signedRatio(result.mechanisms[0], 'shaftA', X)).toBeCloseTo(1);
  });

  it('decouples independent moving subcomponents joined through a stationary intermediate body', () => {
    const result = analyzeMobility(
      [
        part('base', [0, 0, 0], { weight: 20, fixed: true }),
        // Non-fixed rigid triangle bridge attached to base
        part('bridge', [2, 0, 0], { weight: 5 }),
        part('brace', [1, 2, 0], { weight: 5 }),
        // Two independent swinging levers hung off the stationary bridge
        part('leverA', [2, 2, 0], { weight: 1 }),
        part('leverB', [4, 0, 0], { weight: 1 }),
      ],
      [
        mate('revolute', 'bridge', 'base', [0, 0, 0], Z),
        mate('revolute', 'brace', 'base', [0, 1, 0], Z),
        mate('revolute', 'brace', 'bridge', [2, 1, 0], Z),
        mate('revolute', 'leverA', 'bridge', [2, 1, 0], X),
        mate('revolute', 'leverB', 'bridge', [3, 0, 0], Y),
      ]
    );
    expect(result.dof).toBe(2);
    expect(result.mechanisms).toHaveLength(2);
    expect(result.mechanisms[0].componentId).not.toBe(result.mechanisms[1].componentId);
  });
});
