import type { PartInstance } from '../core/types';
import type { Mate, MatePart } from './mateDetector';
import { isRotaryMotorPart } from './sceneMobility';

export type FrictionPinPolicy = 'auto' | 'none' | 'all';

export interface FrictionPinOptions {
  /** Locking strategy: 'auto' locks decorative trim leaves (<= maxTrimLeafParts); 'all' locks all non-freed; 'none' locks none. */
  policy?: FrictionPinPolicy;
  /** Pin part IDs, attached part IDs, or mate IDs explicitly freed on demand by the user or caller. */
  freeFrictionPinIds?: ReadonlySet<string>;
  /** Maximum leaf part count for decorative friction-pin locking in 'auto' mode (default 2). */
  maxTrimLeafParts?: number;
}

class SmallUF {
  private parent = new Map<string, string>();
  find(x: string): string {
    let root = x;
    for (let p = this.parent.get(root); p !== undefined && p !== root; p = this.parent.get(root)) {
      root = p;
    }
    for (let cur = x; cur !== root; ) {
      const next = this.parent.get(cur) ?? root;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    this.parent.set(rb, ra);
  }
}

function isFunctionalPart(
  part: PartInstance,
  matePart: MatePart | undefined
): boolean {
  if (part.mechanical?.fixed || part.mechanical?.rpm !== undefined) return false;
  const conns = matePart?.connectors ?? [];
  if (isRotaryMotorPart(part, conns)) return true;
  return conns.some(
    (c) =>
      c.kind === 'gear' ||
      c.kind === 'slider' ||
      c.kind === 'slider_bore' ||
      c.kind === 'lead_screw' ||
      c.kind === 'screw_nut' ||
      c.kind === 'clutch_male' ||
      c.kind === 'clutch_female'
  );
}

/**
 * Selectively locks redundant or decorative friction-pin revolute joints while keeping real
 * articulated assemblies (multi-part doors, closed linkages, actuators, gears) and any pins
 * in `freeFrictionPinIds` movable.
 */
export function selectiveFrictionPinLinks(
  parts: PartInstance[],
  mates: Mate[],
  baseRigidLinks: Array<[string, string]>,
  matePartById?: Map<string, MatePart>,
  options: FrictionPinOptions = {}
): Array<[string, string]> {
  const policy = options.policy ?? 'auto';
  if (policy === 'none' || parts.length <= 6) return [];

  const freeIds = options.freeFrictionPinIds;
  const isFreed = (m: Mate): boolean =>
    Boolean(
      freeIds &&
        (freeIds.has(m.id) || freeIds.has(m.partAId) || freeIds.has(m.partBId))
    );

  if (policy === 'all') {
    const links: Array<[string, string]> = [];
    for (const m of mates) {
      if (m.joint === 'revolute' && m.friction && !isFreed(m)) {
        links.push([m.partAId, m.partBId]);
      }
    }
    return links;
  }

  const maxTrimLeafParts = options.maxTrimLeafParts ?? 2;
  const partById = new Map(parts.map((p) => [p.id, p]));
  const cmpPartId = (a: string, b: string): number => {
    const pa = partById.get(a);
    const pb = partById.get(b);
    if (!pa || !pb) return 0;
    return (
      Math.round(pa.position[0] * 1e4) - Math.round(pb.position[0] * 1e4) ||
      Math.round(pa.position[1] * 1e4) - Math.round(pb.position[1] * 1e4) ||
      Math.round(pa.position[2] * 1e4) - Math.round(pb.position[2] * 1e4) ||
      (pa.mechanical?.fixed ? 0 : 1) - (pb.mechanical?.fixed ? 0 : 1) ||
      pa.partId.localeCompare(pb.partId)
    );
  };
  const partWeight = (id: string): number => {
    const p = partById.get(id);
    if (!p) return 1;
    const conns = matePartById?.get(id)?.connectors ?? [];
    if (conns.some((c) => c.kind === 'gear')) return 0.25;
    return Math.max(1, conns.length);
  };
  const cmpPinHost = (a: string, b: string): number => {
    const fa = partById.get(a)?.mechanical?.fixed ? 0 : 1;
    const fb = partById.get(b)?.mechanical?.fixed ? 0 : 1;
    return fa - fb || partWeight(b) - partWeight(a) || cmpPartId(a, b);
  };
  const uf = new SmallUF();
  const unionCanon = (a: string, b: string): void => {
    const ra = uf.find(a);
    const rb = uf.find(b);
    if (ra === rb) return;
    if (cmpPartId(ra, rb) <= 0) uf.union(ra, rb);
    else uf.union(rb, ra);
  };
  for (const [a, b] of baseRigidLinks) {
    if (partById.has(a) && partById.has(b)) unionCanon(a, b);
  }
  for (const m of mates) {
    if (m.joint === 'prismatic' && !m.freeSlide) {
      unionCanon(m.partAId, m.partBId);
    }
  }

  // Track which host a plain pin merges into (matching mobility.ts host preference: fixed -> heaviest -> spatial)
  const pinFirstHost = new Map<string, string>();
  const matesByPart = new Map<string, Mate[]>();
  for (const m of mates) {
    (matesByPart.get(m.partAId) ?? (matesByPart.set(m.partAId, []), matesByPart.get(m.partAId)!)).push(m);
    (matesByPart.get(m.partBId) ?? (matesByPart.set(m.partBId, []), matesByPart.get(m.partBId)!)).push(m);
  }
  for (const p of parts) {
    const conns = matePartById?.get(p.id)?.connectors ?? [];
    if (conns.length === 0 || !conns.every((c) => c.kind === 'pin_male')) continue;
    const list = matesByPart.get(p.id) ?? [];
    const revHosts = list
      .filter((m) => m.joint === 'revolute')
      .map((m) => (m.partAId === p.id ? m.partBId : m.partAId))
      .sort(cmpPinHost);
    if (revHosts.length > 0 && !isFreed({ ...list[0], partAId: p.id, partBId: revHosts[0] })) {
      pinFirstHost.set(p.id, revHosts[0]);
      unionCanon(p.id, revHosts[0]);
    }
  }

  const bodyPartCount = new Map<string, number>();
  const bodyHasFunctional = new Map<string, boolean>();
  for (const p of parts) {
    const r = uf.find(p.id);
    bodyPartCount.set(r, (bodyPartCount.get(r) ?? 0) + 1);
    if (p.mechanical?.fixed || isFunctionalPart(p, matePartById?.get(p.id))) {
      bodyHasFunctional.set(r, true);
    }
  }

  interface Edge {
    u: string;
    v: string;
    key: string;
    isPureFrictionRev: boolean;
    hasSphericalOrGear: boolean;
    mates: Mate[];
  }

  // Collapse multiedges between identical body pairs so Tarjan detects true cut edges (even when coaxial pins double up)
  const edgeMap = new Map<string, Edge>();
  const bodyFreeInternal = new Set<string>();
  const adj = new Map<string, Edge[]>();

  for (const m of mates) {
    const u = uf.find(m.partAId);
    const v = uf.find(m.partBId);
    if (u === v) {
      if ((m.joint === 'revolute' && !m.friction) || m.joint === 'cylindrical' || m.joint === 'spherical' || m.joint === 'gear') {
        bodyFreeInternal.add(u);
      }
      continue;
    }
    if (m.joint === 'spherical' || m.joint === 'gear') {
      bodyHasFunctional.set(u, true);
      bodyHasFunctional.set(v, true);
    }
    const key = u < v ? `${u}|${v}` : `${v}|${u}`;
    let e = edgeMap.get(key);
    const frictionRev = m.joint === 'revolute' && Boolean(m.friction) && !isFreed(m);
    if (!e) {
      e = {
        u: u < v ? u : v,
        v: u < v ? v : u,
        key,
        isPureFrictionRev: frictionRev,
        hasSphericalOrGear: m.joint === 'spherical' || m.joint === 'gear',
        mates: [m],
      };
      edgeMap.set(key, e);
      (adj.get(e.u) ?? (adj.set(e.u, []), adj.get(e.u)!)).push(e);
      (adj.get(e.v) ?? (adj.set(e.v, []), adj.get(e.v)!)).push(e);
    } else {
      e.mates.push(m);
      if (!frictionRev) e.isPureFrictionRev = false;
      if (m.joint === 'spherical' || m.joint === 'gear') e.hasSphericalOrGear = true;
    }
  }

  // Tarjan's bridge finding over the body graph
  let timer = 0;
  const tin = new Map<string, number>();
  const low = new Map<string, number>();
  const subParts = new Map<string, number>();
  const subFunc = new Map<string, boolean>();
  const bridges: Array<{ edge: Edge; childRoot: string }> = [];

  const totalPartsByComp = new Map<string, number>();
  const funcByComp = new Map<string, boolean>();
  const compIdOfNode = new Map<string, string>();

  const dfs = (node: string, parentEdgeKey: string | null, compRoot: string): void => {
    tin.set(node, timer);
    low.set(node, timer);
    timer++;
    compIdOfNode.set(node, compRoot);

    let pSum = bodyPartCount.get(node) ?? 1;
    let fAny = Boolean(bodyHasFunctional.get(node) || bodyFreeInternal.has(node));

    for (const e of adj.get(node) ?? []) {
      if (e.key === parentEdgeKey) continue;
      const other = e.u === node ? e.v : e.u;
      if (tin.has(other)) {
        low.set(node, Math.min(low.get(node)!, tin.get(other)!));
      } else {
        dfs(other, e.key, compRoot);
        low.set(node, Math.min(low.get(node)!, low.get(other)!));
        pSum += subParts.get(other) ?? 0;
        if (subFunc.get(other)) fAny = true;
        if (low.get(other)! > tin.get(node)!) {
          bridges.push({ edge: e, childRoot: other });
        }
      }
    }

    subParts.set(node, pSum);
    subFunc.set(node, fAny);
  };

  // Start DFS from largest rigid bodies first so small decorative leaves are always child subtrees
  const nodesSorted = [...adj.keys()].sort(
    (a, b) => (bodyPartCount.get(b) ?? 0) - (bodyPartCount.get(a) ?? 0) || cmpPartId(a, b)
  );
  for (const node of nodesSorted) {
    if (tin.has(node)) continue;
    dfs(node, null, node);
    totalPartsByComp.set(node, subParts.get(node) ?? 0);
    funcByComp.set(node, Boolean(subFunc.get(node)));
  }

  const coaxialPair = (a: Mate, b: Mate): boolean => {
    const dot = Math.abs(a.axis[0] * b.axis[0] + a.axis[1] * b.axis[1] + a.axis[2] * b.axis[2]);
    if (dot < 0.99) return false;
    const dx = b.point[0] - a.point[0];
    const dy = b.point[1] - a.point[1];
    const dz = b.point[2] - a.point[2];
    const along = dx * a.axis[0] + dy * a.axis[1] + dz * a.axis[2];
    return Math.hypot(dx - a.axis[0] * along, dy - a.axis[1] * along, dz - a.axis[2] * along) < 0.1;
  };

  const links: Array<[string, string]> = [];
  for (const { edge, childRoot } of bridges) {
    if (!edge.isPureFrictionRev || edge.mates.length === 0) continue;
    // Skip bridges carrying multiple non-coaxial pins (already rigid or part of bracket linkage)
    const refMate = edge.mates[0];
    if (edge.mates.some((m) => !coaxialPair(refMate, m))) continue;

    const compRoot = compIdOfNode.get(childRoot)!;
    const compParts = totalPartsByComp.get(compRoot) ?? 0;
    const childParts = subParts.get(childRoot) ?? 0;
    const otherParts = compParts - childParts;
    if (compParts < 4 || compParts <= maxTrimLeafParts) continue;

    // Pick whichever side of the bridge is a small decorative leaf
    let isSmallLeaf = false;
    if (childParts <= maxTrimLeafParts && !subFunc.get(childRoot)) {
      isSmallLeaf = true;
    } else if (otherParts <= maxTrimLeafParts && !funcByComp.get(compRoot)) {
      isSmallLeaf = true;
    }
    if (!isSmallLeaf) continue;

    for (const m of edge.mates) {
      // Weld the actual effective host pair when a plain pin sits on `m`, so locking `m` never alters `pinFirstHost`
      const effA = pinFirstHost.get(m.partAId) ?? m.partAId;
      const effB = pinFirstHost.get(m.partBId) ?? m.partBId;
      if (effA !== effB) links.push([effA, effB]);
    }
  }

  return links;
}
