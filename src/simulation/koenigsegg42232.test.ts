import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { getPartConnectors } from '../ldraw/connectorRegistry';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import type { PartInstance } from '../core/types';
import { buildCollisionContext, findMotionLimits } from './collision';
import { composePreviewPosesWithMeta, getAssemblyModes } from './kinematicSolver';
import { analyzeMechanisms } from './mechanismGraph';
import { analyzeSceneMobility } from './sceneMobility';
import { discoverRemoteControls } from './remoteControl';

async function load42232(): Promise<PartInstance[]> {
  const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', 'omr', '42232 - Koenigsegg Sadairs Spear.mpd');
  const project = await importMPDNode(fs.readFileSync(mpdPath, 'utf8'), '42232 - Koenigsegg Sadairs Spear');
  await preloadNodeProjectGeometries(project.scene.parts);
  return project.scene.parts;
}

function measureModeMotion(
  analysis: ReturnType<typeof analyzeMechanisms>,
  rest: Map<string, { position: PartInstance['position']; quaternion: PartInstance['quaternion'] }>,
  modeId: string,
  parts: PartInstance[],
  ctx: ReturnType<typeof buildCollisionContext>,
  refPart: PartInstance,
  otherModes: Record<string, number> = {}
) {
  const modeById = new Map(analysis.assemblies.flatMap(getAssemblyModes).map((m) => [m.id, m]));
  const movedIds = new Set(modeById.get(modeId)?.members.map((m) => m.partId) ?? []);
  for (const k of Object.keys(otherModes)) {
    for (const m of modeById.get(k)?.members ?? []) movedIds.add(m.partId);
  }
  const stationaryIds = new Set(parts.filter((p) => !movedIds.has(p.id)).map((p) => p.id));
  let lastFeasible = true;
  const evalMode = (rad: number) => {
    const res = composePreviewPosesWithMeta(analysis, rest, { ...otherModes, [modeId]: rad });
    lastFeasible = res.feasible;
    return res.updates.filter((u) => movedIds.has(u.id));
  };
  const limits = findMotionLimits(
    evalMode,
    parts,
    ctx,
    stationaryIds,
    Math.PI,
    () => lastFeasible
  );
  const rotDegAt = (rad: number) => {
    const u = evalMode(rad).find((x) => x.id === refPart.id);
    if (!u) return 0;
    const dq = new THREE.Quaternion(...u.quaternion).multiply(
      new THREE.Quaternion(...refPart.quaternion).invert()
    );
    return (2 * Math.acos(Math.min(1, Math.abs(dq.w))) * 180) / Math.PI;
  };
  const minDeg = rotDegAt(limits.minRad);
  const maxDeg = rotDegAt(limits.maxRad);
  const bestRad = maxDeg >= minDeg ? limits.maxRad : limits.minRad;
  return { minDeg, maxDeg, bestRad, limits, updatesAtExtreme: evalMode(bestRad) };
}

describe('42232 Koenigsegg Sadair Spear mechanical simulation', () => {
  it('registers 4-knob gear on 5405 and preserves friction-only pins on 42924 and 61332', () => {
    const knob5405 = getPartConnectors('5405');
    expect(knob5405.some((c) => c.kind === 'gear' && c.gear?.type === 'knob' && c.gear.teeth === 4)).toBe(true);

    const pin42924 = getPartConnectors('42924').filter((c) => c.kind === 'pin_male');
    expect(pin42924.length).toBeGreaterThan(0);
    expect(pin42924.every((c) => c.friction === true)).toBe(true);

    const pin61332 = getPartConnectors('61332').filter((c) => c.kind === 'pin_male');
    expect(pin61332.length).toBeGreaterThan(0);
    expect(pin61332.every((c) => c.friction === true)).toBe(true);
  });

  it('opens the front hood, both dihedral synchro-helix doors, and the rear engine clamshell deterministically without warnings', async () => {
    const parts = await load42232();
    const partById = new Map(parts.map((p) => [p.id, p]));
    const report = analyzeSceneMobility(parts);
    expect(report.mobility.warnings).toEqual([]);

    const analysis = report.analysis;
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const ctx = buildCollisionContext(parts, analysis.mates ?? [], { checkRestOverlaps: false });

    // 1. Front hood: 1 DOF assembly containing 5426 & 59443, opens >= 35 degrees
    const hoodAsm = analysis.assemblies.find(
      (a) =>
        a.partIds.some((id) => partById.get(id)?.partId === 'ldraw-5426') &&
        a.partIds.some((id) => partById.get(id)?.partId === 'ldraw-59443')
    );
    expect(hoodAsm).toBeDefined();
    expect(hoodAsm!.dof).toBe(1);
    const hoodModeId = getAssemblyModes(hoodAsm!)[0].id;
    const hoodRef = parts.find((p) => p.partId === 'ldraw-5426' && hoodAsm!.partIds.includes(p.id))!;
    const hoodMotion = measureModeMotion(analysis, rest, hoodModeId, parts, ctx, hoodRef);
    expect(Math.max(hoodMotion.minDeg, hoodMotion.maxDeg)).toBeGreaterThanOrEqual(35);

    // 2. Dihedral synchro-helix doors (left & right): both 186p, rotate >= 70 degrees & swing outward in |X| >= 3 studs
    const doorAsms = analysis.assemblies.filter(
      (a) =>
        a.partIds.some((id) => partById.get(id)?.partId === 'ldraw-99009') &&
        a.partIds.some((id) => partById.get(id)?.partId === 'ldraw-24119')
    );
    expect(doorAsms).toHaveLength(2);
    const openDoorModes: Record<string, number> = {};
    for (const doorAsm of doorAsms) {
      expect(doorAsm.partIds).toHaveLength(186);
      const modes = getAssemblyModes(doorAsm);
      const mainMode = modes.reduce((best, m) => (m.members.length > best.members.length ? m : best));
      const panelRef = parts.find((p) => p.partId === 'ldraw-24119' && doorAsm.partIds.includes(p.id))!;
      const turntableRef = parts.find((p) => p.partId === 'ldraw-99009' && doorAsm.partIds.includes(p.id))!;
      const doorMotion = measureModeMotion(analysis, rest, mainMode.id, parts, ctx, panelRef);
      expect(Math.max(doorMotion.minDeg, doorMotion.maxDeg)).toBeGreaterThanOrEqual(70);
      const posedTurntable = doorMotion.updatesAtExtreme.find((u) => u.id === turntableRef.id);
      expect(posedTurntable).toBeDefined();
      const outwardDeltaX = Math.abs(posedTurntable!.position[0]) - Math.abs(turntableRef.position[0]);
      expect(outwardDeltaX).toBeGreaterThanOrEqual(3);
      openDoorModes[mainMode.id] = doorMotion.bestRad;
    }

    // 3. Rear engine clamshell (with hood & doors opened in Autoskin pose): lifts 4427 >= 35 degrees
    const rearAsm = analysis.assemblies.find((a) =>
      a.partIds.some((id) => partById.get(id)?.partId === 'ldraw-4427')
    );
    expect(rearAsm).toBeDefined();
    const rearMainMode = getAssemblyModes(rearAsm!).reduce((best, m) =>
      m.members.length > best.members.length ? m : best
    );
    const mudRef = parts.find((p) => p.partId === 'ldraw-4427' && rearAsm!.partIds.includes(p.id))!;
    const rearMotion = measureModeMotion(analysis, rest, rearMainMode.id, parts, ctx, mudRef, {
      [hoodModeId]: hoodMotion.bestRad,
      ...openDoorModes,
    });
    expect(Math.max(rearMotion.minDeg, rearMotion.maxDeg)).toBeGreaterThanOrEqual(35);

    // 4. Determinism check: re-running with fresh UUIDs yields identical door counts & zero warnings
    const parts2 = await load42232();
    const byId2 = new Map(parts2.map((p) => [p.id, p]));
    const report2 = analyzeSceneMobility(parts2);
    expect(report2.mobility.warnings).toEqual([]);
    const doorAsms2 = report2.analysis.assemblies.filter(
      (a) =>
        a.partIds.some((id) => byId2.get(id)?.partId === 'ldraw-99009') &&
        a.partIds.some((id) => byId2.get(id)?.partId === 'ldraw-24119')
    );
    expect(doorAsms2.map((d) => d.partIds.length)).toEqual([186, 186]);
  }, 120000);

  it('drives the rear wheels from the differential through the CV half-shafts (52730/7659, 52731, 7168)', async () => {
    const parts = await load42232();
    const analysis = analyzeMechanisms(parts, []);
    const modes = analysis.assemblies.flatMap(getAssemblyModes);
    const casing = parts.find((p) => /Differential Casing/.test(p.name))!;
    const rearTyres = parts.filter((p) => /Tyre/.test(p.name) && p.position[2] < -15);
    expect(rearTyres).toHaveLength(2);
    const turns = (m: (typeof modes)[number], id: string) => Math.abs(m.members.find((x) => x.partId === id)?.ratio ?? 0) > 1e-3;
    // One motion turns the differential and both rear wheels: the drive reaches the road
    expect(modes.some((m) => turns(m, casing.id) && rearTyres.every((t) => turns(m, t.id)))).toBe(true);
    // The main drive runs the piston engine, so the gear engaged sets how fast the wheels turn
    const selectors = analysis.gearboxSelectors ?? [];
    const asBuilt: Record<string, -1 | 0 | 1> = Object.fromEntries(selectors.map((sel) => [sel.id, sel.restState ?? 0]));
    const layout = discoverRemoteControls(analysis, parts, selectors, asBuilt);
    const drive = layout.channels.find((c) => c.role === 'drive')!;
    const cranks = new Set((analysis.sliderCranks ?? []).map((sc) => sc.crankPartId));
    expect(modes.find((m) => m.id === drive.modeId)!.members.some((m) => cranks.has(m.partId))).toBe(true);
  }, 120000);
});
