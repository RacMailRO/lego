import type { Connection, PartInstance } from '../core/types';
import { detectSceneMatesCached } from './sceneMates';
import { addSeatedPointPairs } from './collision';
import { detectRubberBands } from './rubberBands';

export interface MechanicalValidationIssue {
  id: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  partIds: string[];
}

export interface MechanicalSimulator {
  validateAssembly(parts: PartInstance[], connections: Connection[]): MechanicalValidationIssue[];
}

/**
 * Baseline structural validator for Faza 1; designed to be extended by the
 * kinematic & Rapier3D simulation engine in Faza 3/4 without modifying the editor.
 */
export const structuralValidator: MechanicalSimulator = {
  validateAssembly(parts, connections) {
    const issues: MechanicalValidationIssue[] = [];
    if (parts.length <= 1) return issues;

    const connectedPartIds = new Set<string>();
    for (const c of connections) {
      connectedPartIds.add(c.partAId);
      connectedPartIds.add(c.partBId);
    }
    // A part moved into place by hand (no snap) still sits in its partner: count geometric mates
    for (const m of detectSceneMatesCached(parts).mates) {
      connectedPartIds.add(m.partAId);
      connectedPartIds.add(m.partBId);
    }
    // ...and so does a plate pressed on studs or a tyre on its rim (no mechanical joint)
    const seated = new Set<string>();
    addSeatedPointPairs(parts, seated);
    for (const key of seated) for (const id of key.split('|')) connectedPartIds.add(id);
    // ...and a rubber band looped around parts holds on them (as a spring)
    for (const band of detectRubberBands(parts)) connectedPartIds.add(band.bandId);

    const floating = parts.filter((p) => !connectedPartIds.has(p.id));
    if (floating.length > 0 && connections.length > 0) {
      issues.push({
        id: 'floating-parts',
        severity: 'info',
        message: `${floating.length} ${floating.length === 1 ? 'piesă nu este conectată' : 'piese nu sunt conectate'} la ansamblu.`,
        partIds: floating.map((p) => p.id),
      });
    }

    return issues;
  },
};
