import type { Connection, PartInstance } from '../core/types';
import { detectSceneMatesCached } from './sceneMates';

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
