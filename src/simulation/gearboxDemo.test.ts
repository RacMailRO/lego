import { describe, it, expect } from 'vitest';
import { buildTwoSpeedGearboxProject, GEARBOX_SLIDING_PART_IDS } from './gearboxDemo';
import { analyzeMechanisms } from './mechanismGraph';
import { getAssemblyModes } from './kinematicSolver';
import { buildCollisionContext } from './collision';
import type { PartInstance, Vec3 } from '../core/types';

function shiftSlidingShaft(parts: PartInstance[], slideX: number): PartInstance[] {
  const slidingSet = new Set<string>(GEARBOX_SLIDING_PART_IDS);
  return parts.map((p) =>
    slidingSet.has(p.id)
      ? { ...p, position: [p.position[0] + slideX, p.position[1], p.position[2]] as Vec3 }
      : p
  );
}

function getOutputToInputRatio(parts: PartInstance[]): number | null {
  const analysis = analyzeMechanisms(parts, []);
  const modes = analysis.assemblies.flatMap(getAssemblyModes);
  const mode = modes.find(
    (m) =>
      m.members.some((r) => r.partId === 'gb-axle-bot' && r.mode === 'rotate') &&
      m.members.some((r) => r.partId === 'gb-knob-top' && r.mode === 'rotate')
  );
  if (!mode) return null;
  const bot = mode.members.find((r) => r.partId === 'gb-axle-bot')?.ratio ?? 0;
  const top = mode.members.find((r) => r.partId === 'gb-knob-top')?.ratio ?? 0;
  if (Math.abs(bot) < 1e-6) return null;
  return Math.abs(top / bot);
}

describe('2-Speed Sliding-Shaft Gearbox + M-Motor', () => {
  it('keeps motor housing and frame beams anchored (never rotates motor body)', () => {
    const project = buildTwoSpeedGearboxProject();
    for (const p of project.scene.parts) {
      expect(p.color).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
    const analysis = analyzeMechanisms(project.scene.parts, []);
    expect(analysis.anchoredIds.has('gb-motor')).toBe(true);
    expect(analysis.anchoredIds.has('gb-beam-left')).toBe(true);
    expect(analysis.anchoredIds.has('gb-beam-right')).toBe(true);
    expect(analysis.movableIds.has('gb-motor')).toBe(false);
  });

  it('couples bottom motor shaft to top knob wheel at 1:1 in position 1 (slideX = 0)', () => {
    const project = buildTwoSpeedGearboxProject();
    const ratio = getOutputToInputRatio(project.scene.parts);
    expect(ratio).not.toBeNull();
    expect(ratio!).toBeCloseTo(1.0, 2);
  });

  it('decouples top knob wheel in neutral (slideX = 1.0)', () => {
    const project = buildTwoSpeedGearboxProject();
    const shifted = shiftSlidingShaft(project.scene.parts, 1.0);
    const ratio = getOutputToInputRatio(shifted);
    expect(ratio).toBeNull();
  });

  it('couples bottom motor shaft to top knob wheel at 1:3 (~0.333x) in position 2 (slideX = 2.0)', () => {
    const project = buildTwoSpeedGearboxProject();
    const shifted = shiftSlidingShaft(project.scene.parts, 2.0);
    const ratio = getOutputToInputRatio(shifted);
    expect(ratio).not.toBeNull();
    expect(ratio!).toBeCloseTo(1 / 3, 2);

    const analysis = analyzeMechanisms(shifted, []);
    const ctx = buildCollisionContext(shifted, analysis.mates ?? []);
    expect(ctx.restOverlaps.size).toBe(0);
  });
});
