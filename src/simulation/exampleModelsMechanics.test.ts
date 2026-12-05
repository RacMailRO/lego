/**
 * Regression tests on built-in library models for stud clutch joints (8855), knob wheels,
 * differentials, steering tie rods (8081) and the gravity rest of a vehicle on the floor (42101).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds, getPartWorldMinY } from '../parts/partBounds';
import type { PartInstance } from '../core/types';
import { analyzeMechanisms } from './mechanismGraph';
import { buildGearboxCouplingTable, engagedDriveTrain } from './gearboxCoupling';
import { composePreviewPosesWithMeta, getAssemblyModes } from './kinematicSolver';
import { toWorldConnectors } from './mateDetector';
import { getPartLocalConnectors } from './sceneMates';
import { discoverRemoteControls } from './remoteControl';
import {
  composeSettledPose,
  computeGroundSettle,
  computeVehicleFootprint,
  computeVehicleGroupTransform,
  ZERO_VEHICLE_POSE,
} from './previewEnvironment';

async function loadOmr(name: string): Promise<PartInstance[]> {
  const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', 'omr', `${name}.mpd`);
  const project = await importMPDNode(fs.readFileSync(mpdPath, 'utf8'), name);
  await preloadNodeProjectGeometries(project.scene.parts);
  return project.scene.parts;
}

const posedParts = (parts: PartInstance[], updates: Array<{ id: string; position: PartInstance['position']; quaternion: PartInstance['quaternion'] }>) => {
  const byId = new Map(updates.map((u) => [u.id, u]));
  return parts.map((p) => {
    const u = byId.get(p.id);
    return u ? { ...p, position: u.position, quaternion: u.quaternion } : p;
  });
};

describe('Library model mechanics', () => {
  it('8855 Combination with 8700: Technic bricks stacked on studs form rigid bodies', async () => {
    const parts = await loadOmr('8855-1_Combination-with-8700');
    const byId = new Map(parts.map((p) => [p.id, p]));
    const analysis = analyzeMechanisms(parts, []);
    const modes = analysis.assemblies.flatMap(getAssemblyModes);
    // Before stud joints, single Technic bricks (1x2 .. 1x12) and plates each turned on their own pins
    const STUD_ONLY = new Set(['ldraw-3700', 'ldraw-3701', 'ldraw-3702', 'ldraw-3894', 'ldraw-3895', 'ldraw-4477', 'ldraw-3021']);
    const brickDriven = modes.filter((m) => STUD_ONLY.has(byId.get(m.driverPartId ?? '')?.partId ?? ''));
    expect(brickDriven.map((m) => m.name)).toEqual([]);
    expect(modes.length).toBeLessThan(45);
  }, 120000);

  it('8081 Extreme Cruiser: knob wheels mesh, differential drives both wheels, tie rods steer both knuckles', async () => {
    const parts = await loadOmr('8081-1');
    const byId = new Map(parts.map((p) => [p.id, p]));
    const analysis = analyzeMechanisms(parts, []);
    const mates = analysis.mates ?? [];
    const kindOf = (id: string) => byId.get(id)?.partId ?? '';

    // 2d. The two yellow 4-knob wheels (32072) mesh at 90 degrees
    const knobMesh = mates.filter(
      (m) => m.joint === 'gear' && kindOf(m.partAId) === 'ldraw-32072' && kindOf(m.partBId) === 'ldraw-32072'
    );
    expect(knobMesh).toHaveLength(1);
    expect(knobMesh[0].gear?.kind).toBe('perpendicular');

    // 2a. Both steering links (32005) hold the rack towballs and the steering-arm towballs
    const tieRodBalls = mates.filter(
      (m) => m.joint === 'spherical' && (kindOf(m.partAId) === 'ldraw-32005' || kindOf(m.partBId) === 'ldraw-32005')
    );
    expect(tieRodBalls).toHaveLength(4);

    const modes = analysis.assemblies.flatMap(getAssemblyModes);
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));

    // Steering: the knob-wheel steering shaft turns both front steering arms (6571) together
    const steering = modes.find(
      (m) =>
        m.members.some((x) => kindOf(x.partId) === 'ldraw-32072') &&
        m.members.filter((x) => kindOf(x.partId) === 'ldraw-6571').length === 2
    );
    expect(steering).toBeDefined();
    const res = composePreviewPosesWithMeta(analysis, rest, { [steering!.id]: 0.4 });
    expect(res.feasible).toBe(true);
    const posed = new Map(posedParts(parts, res.updates).map((p) => [p.id, p]));
    const worldConn = (partId: string, connectorId: string) => {
      const p = posed.get(partId)!;
      return toWorldConnectors({ id: p.id, position: p.position, quaternion: p.quaternion, connectors: getPartLocalConnectors(p) }).find(
        (c) => c.connector.id === connectorId
      )!;
    };
    // The ball joints of the steering linkage stay closed while steering
    for (const m of tieRodBalls) {
      const a = worldConn(m.partAId, m.connectorAId);
      const b = worldConn(m.partBId, m.connectorBId);
      expect(new THREE.Vector3(...a.o).distanceTo(new THREE.Vector3(...b.o))).toBeLessThan(0.1);
    }
    const knuckles = parts.filter((p) => p.partId === 'ldraw-6571');
    for (const k of knuckles) {
      const q = new THREE.Quaternion(...posed.get(k.id)!.quaternion).multiply(new THREE.Quaternion(...k.quaternion).invert());
      expect(2 * Math.acos(Math.min(1, Math.abs(q.w)))).toBeGreaterThan(0.02);
    }

    // 2b. The differential's first mode turns both rear wheels together, same speed and direction
    const rearWheels = parts.filter((p) => p.partId === 'ldraw-56908' && p.position[2] < -15);
    expect(rearWheels).toHaveLength(2);
    const drive = modes.find((m) => rearWheels.every((w) => m.members.some((x) => x.partId === w.id)) && m.members.some((x) => kindOf(x.partId) === 'ldraw-62821'));
    expect(drive).toBeDefined();
    const [w0, w1] = rearWheels.map((w) => drive!.members.find((x) => x.partId === w.id)!);
    const spin0 = w0.ratio * w0.axis[0];
    const spin1 = w1.ratio * w1.axis[0];
    expect(Math.abs(spin0)).toBeGreaterThan(0.1);
    expect(spin1).toBeCloseTo(spin0, 3);
  }, 120000);

  it('42101 Buggy: moving the suspension settles the model on its wheels instead of pushing a wheel through the floor', async () => {
    const parts = await loadOmr('42101-1');
    const analysis = analyzeMechanisms(parts, []);
    const layout = discoverRemoteControls(analysis, parts, analysis.gearboxSelectors ?? [], {}, false);
    const footprint = computeVehicleFootprint(parts, layout, analysis)!;
    const restSettle = computeGroundSettle(parts, footprint);
    // The rest pose already stands on the floor
    expect(Math.abs(restSettle.dy)).toBeLessThan(0.01);
    expect(Math.abs(restSettle.pitch)).toBeLessThan(0.01);
    expect(Math.abs(restSettle.roll)).toBeLessThan(0.01);

    const tyres = parts.filter((p) => /tyre|tire/i.test(p.name));
    expect(tyres.length).toBe(4);
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const suspensionModes = analysis.assemblies
      .flatMap(getAssemblyModes)
      .filter((m) => m.members.filter((x) => tyres.some((t) => t.id === x.partId)).length === 2 && m.members.length > 8);
    expect(suspensionModes.length).toBeGreaterThanOrEqual(1);

    for (const mode of suspensionModes) {
      for (const angle of [-0.4, 0.1]) {
        const res = composePreviewPosesWithMeta(analysis, rest, { [mode.id]: angle });
        const posed = posedParts(parts, res.updates);
        const bottomOf = (p: PartInstance) => getPartWorldMinY(p, getPartDefinition(p.partId));
        // Without settling, a tyre is pushed below the floor or lifted off it
        const unsettledTyreGap = Math.min(...posed.filter((p) => tyres.some((t) => t.id === p.id)).map(bottomOf)) - footprint.baseY;

        const settle = computeGroundSettle(posed, footprint);
        const tf = computeVehicleGroupTransform(composeSettledPose(ZERO_VEHICLE_POSE, settle, restSettle), footprint);
        const q = new THREE.Quaternion(...tf.quaternion);
        const o = new THREE.Vector3(...tf.position);
        const contactHeight = (p: PartInstance) => {
          const position = new THREE.Vector3(...p.position).applyQuaternion(q).add(o).toArray() as PartInstance['position'];
          const quaternion = q.clone().multiply(new THREE.Quaternion(...p.quaternion)).toArray() as PartInstance['quaternion'];
          return getPartWorldMinY({ ...p, position, quaternion }, getPartDefinition(p.partId)) - footprint.baseY;
        };
        const lowest = Math.min(...posed.map(contactHeight));
        const tyreHeights = posed.filter((p) => tyres.some((t) => t.id === p.id)).map(contactHeight);
        // Nothing sinks into the floor, and the model rests on (at least) three tyres
        expect(lowest).toBeGreaterThan(-1e-3);
        expect(tyreHeights.filter((h) => h < 0.02).length).toBeGreaterThanOrEqual(3);
        if (Math.abs(unsettledTyreGap) > 0.05) {
          expect(Math.abs(settle.dy - restSettle.dy) + Math.abs(settle.pitch) + Math.abs(settle.roll)).toBeGreaterThan(1e-3);
        }
      }
    }
  }, 120000);

  it('42101 / 8466: spinning the wheels keeps the model at a steady height (no hopping)', async () => {
    for (const id of ['42101-1', '8466-1']) {
      const parts = await loadOmr(id);
      const analysis = analyzeMechanisms(parts, []);
      const layout = discoverRemoteControls(analysis, parts, analysis.gearboxSelectors ?? [], {}, false);
      const footprint = computeVehicleFootprint(parts, layout, analysis)!;
      const restSettle = computeGroundSettle(parts, footprint);
      const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
      const tyres = parts.filter((p) => /tyre|tire/i.test(p.name));
      expect(tyres.length).toBe(4);
      const centreOf = (p: PartInstance) => getPartWorldBounds(p, getPartDefinition(p.partId)).center;
      // Drive modes: the tyres turn but their centres stay put
      const driveModes = analysis.assemblies.flatMap(getAssemblyModes).filter((m) => {
        if (!tyres.some((t) => m.members.some((x) => x.partId === t.id))) return false;
        const posed = posedParts(parts, composePreviewPosesWithMeta(analysis, rest, { [m.id]: 0.5 }).updates);
        const turned = tyres.filter((t) => {
          const p = posed.find((x) => x.id === t.id)!;
          return new THREE.Quaternion(...p.quaternion).angleTo(new THREE.Quaternion(...t.quaternion)) > 0.1;
        });
        return turned.length > 0 && turned.every((t) => centreOf(posed.find((x) => x.id === t.id)!).distanceTo(centreOf(t)) < 0.05);
      });
      expect(driveModes.length).toBeGreaterThan(0);
      for (const mode of driveModes) {
        const member = mode.members.find((x) => tyres.some((t) => t.id === x.partId))!;
        for (let k = 1; k <= 8; k++) {
          // Sweep a quarter turn of the tyre (where a rotated bounding box dips most)
          const angle = (k * Math.PI) / 16 / Math.max(0.05, Math.abs(member.ratio));
          const posed = posedParts(parts, composePreviewPosesWithMeta(analysis, rest, { [mode.id]: angle }).updates);
          const settle = computeGroundSettle(posed, footprint);
          // Tread blocks may still bob the model a little (< 1 LDU); a rotated bounding box made it jump stud-high
          expect(Math.abs(settle.dy - restSettle.dy)).toBeLessThan(0.06);
          expect(Math.abs(settle.pitch - restSettle.pitch)).toBeLessThan(0.01);
          expect(Math.abs(settle.roll - restSettle.roll)).toBeLessThan(0.01);
        }
      }
    }
  }, 180000);

  it('8466 4x4 Off Roader: old differentials, wheel spindles, steering wheel through two UJs to the rack, gear selectors', async () => {
    const parts = await loadOmr('8466-1');
    const byId = new Map(parts.map((p) => [p.id, p]));
    const analysis = analyzeMechanisms(parts, []);
    const modes = analysis.assemblies.flatMap(getAssemblyModes);
    const kindOf = (id: string) => byId.get(id)?.partId ?? '';
    const ofKind = (kind: string) => parts.filter((p) => p.partId === kind);
    const movesIn = (mode: (typeof modes)[number], id: string) => mode.members.some((m) => m.partId === id);

    // 1. Drive: the 3 old differentials (6573) carry their 12T planets, so the wheels are driven
    // through them (which modes span the drive depends on the basis the solver picks)
    const diffs = ofKind('ldraw-6573');
    expect(diffs).toHaveLength(3);
    const hubs = ofKind('ldraw-32496');
    expect(hubs).toHaveLength(4);
    const driveModes = modes.filter((m) => hubs.some((h) => movesIn(m, h.id)) && diffs.some((d) => movesIn(m, d.id)));
    for (const h of hubs) expect(driveModes.some((m) => movesIn(m, h.id)), `hub @ ${h.position} driven`).toBe(true);
    for (const d of diffs) expect(driveModes.some((m) => movesIn(m, d.id)), `differential @ ${d.position} turns`).toBe(true);
    // Every planet gear turns on its carrier's pin instead of being held still
    for (const d of diffs) {
      const planets = (analysis.mates ?? []).filter(
        (m) =>
          m.joint === 'revolute' &&
          (m.partAId === d.id || m.partBId === d.id) &&
          [m.partAId, m.partBId].some((id) => kindOf(id) === 'ldraw-6589')
      );
      expect(planets.length, `planet on differential @ ${d.position}`).toBe(1);
    }
    // Hubs turn in their knuckles, which do not spin with the wheels
    const knuckles = ofKind('ldraw-32495');
    for (const m of driveModes) expect(knuckles.some((k) => movesIn(m, k.id) && Math.abs(m.members.find((x) => x.partId === k.id)!.ratio) > 0.5)).toBe(false);

    // 2. Steering: the steering wheel drives both UJ crosses, the rack and both front knuckles
    const wheel = ofKind('ldraw-2741')[0];
    const steer = modes.find((m) => movesIn(m, wheel.id));
    expect(steer).toBeDefined();
    for (const cross of ofKind('ldraw-3326b')) expect(movesIn(steer!, cross.id)).toBe(true);
    const rack = ofKind('ldraw-6592').find((p) => p.position[1] < 10)!;
    expect(steer!.members.find((m) => m.partId === rack.id)?.mode).toBe('translate');
    const front = knuckles.filter((k) => k.position[2] > 0);
    expect(front).toHaveLength(2);
    for (const k of front) expect(movesIn(steer!, k.id)).toBe(true);
    for (const k of knuckles.filter((x) => x.position[2] < 0)) expect(analysis.movableIds.has(k.id)).toBe(false);

    // 3. The old clutch gears (6542a) and joiner (6538a) give the 3 driving rings selectors; two of
    // the rings have no hub in the model, so it is implied. Neutral leaves the V8 on its own; any
    // engaged gear couples it to the wheels.
    const selectors = analysis.gearboxSelectors ?? [];
    expect(selectors).toHaveLength(3);
    const crank = ofKind('ldraw-2853').find((p) => modes.some((m) => movesIn(m, p.id) && m.members.length > 20))!;
    expect(crank).toBeDefined();
    // Every ring is analysed in neutral; a shifted ring joins the engine to the wheels through the
    // coupling of its clutch gear
    const table = buildGearboxCouplingTable(analysis);
    const engineMode = modes.find((m) => movesIn(m, crank.id) && m.members.length > 20)!;
    const engineDrivesWheels = (states: Record<string, -1 | 0 | 1>) =>
      [...(engagedDriveTrain(table, states, engineMode.id)?.keys() ?? [])].some((id) => {
        const m = modes.find((x) => x.id === id);
        return m !== undefined && hubs.some((h) => movesIn(m, h.id));
      });
    expect(engineDrivesWheels({})).toBe(false);
    for (const sel of selectors) {
      expect(engineDrivesWheels({ [sel.id]: sel.posGearPartId ? 1 : -1 }), sel.label).toBe(true);
    }
  }, 120000);
});
