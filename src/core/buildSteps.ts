import type { PartInstance } from './types';

/** One instruction step: parts [start, end) of the scene's part list. */
export interface BuildStepRange {
  start: number;
  end: number;
  /** Submodel file the step's parts belong to (LDraw import), if known */
  submodel?: string;
}

/**
 * Groups the scene's parts (kept in instruction order) into instruction steps: runs of consecutive
 * parts sharing an imported `buildStep`. Parts without one (added in the editor) are a step each.
 */
export function computeBuildSteps(parts: ReadonlyArray<Pick<PartInstance, 'buildStep' | 'submodel'>>): BuildStepRange[] {
  const steps: BuildStepRange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const last = steps[steps.length - 1];
    if (last && p.buildStep !== undefined && parts[i - 1].buildStep === p.buildStep) {
      last.end = i + 1;
      continue;
    }
    steps.push({ start: i, end: i + 1, ...(p.submodel ? { submodel: p.submodel } : {}) });
  }
  return steps;
}

/** Index of the step whose last part is the `count`-th part shown (-1 when none is shown). */
export function stepIndexForCount(steps: BuildStepRange[], count: number): number {
  if (count <= 0 || steps.length === 0) return -1;
  let lo = 0;
  let hi = steps.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (steps[mid].end < count) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Readable submodel name: drops the "8466 - " set prefix and the file extension. */
export function submodelLabel(submodel: string | undefined): string {
  if (!submodel) return '';
  return submodel.replace(/^\S+\s+-\s+/, '').replace(/\.(ldr|mpd|dat)$/i, '');
}
