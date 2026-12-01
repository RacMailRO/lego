import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { PartInstance, Vec3 } from '../core/types';
import { FLEX_MAX_MEAN_OFFSET, parseMPDText, toSceneFlexPaths } from '../ldraw/mpdImporter';
import { importMPDNode } from '../ldraw/nodeLDrawLoader';
import {
  deformFlexMembers,
  flexLength,
  insertFlexPoint,
  parametrizeFlexMembers,
  removeFlexPoint,
  syncFlexToMembers,
  transformFlex,
} from './flexPath';

const MODELS = path.resolve('public/ldraw/models');
const readModel = (rel: string) => fs.readFileSync(path.join(MODELS, rel), 'utf8');
const RX = new THREE.Matrix4().makeRotationX(Math.PI);

/** Scene transforms of raw placements, the same way the importer computes them (no mirroring). */
function sceneMembers(placements: ReturnType<typeof parseMPDText>['placements'], idx: number[]) {
  return idx.map((i) => {
    const m = RX.clone().multiply(placements[i].matrix).multiply(RX);
    const pos = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    m.decompose(pos, q, s);
    pos.multiplyScalar(0.05);
    const scaled = Math.abs(s.x - 1) > 0.005 || Math.abs(s.y - 1) > 0.005 || Math.abs(s.z - 1) > 0.005;
    return {
      id: String(i),
      position: [pos.x, pos.y, pos.z] as Vec3,
      quaternion: [q.x, q.y, q.z, q.w] as [number, number, number, number],
      ...(scaled ? { scale: [Math.abs(s.x), Math.abs(s.y), Math.abs(s.z)] as Vec3 } : {}),
    };
  });
}

describe('flexible elements (LDCad paths)', () => {
  it('turns the 1972 go-kart hoses into editable groups that reproduce the imported shape', async () => {
    const project = await importMPDNode(readModel('omr/1972-1.mpd'), '1972');
    const flexGroups = project.scene.groups.filter((g) => g.flex);
    expect(flexGroups.length).toBe(2);
    for (const g of flexGroups) {
      const members = project.scene.parts.filter((p) => p.groupId === g.id);
      expect(members.length).toBe(g.partIds.length);
      expect(members.every((m) => m.flexParam)).toBe(true);
      // Unchanged points -> every member stays exactly where it was imported
      const tf = deformFlexMembers(g.flex!, members);
      for (const m of members) {
        const t = tf.get(m.id)!;
        for (let k = 0; k < 3; k++) expect(t.position[k]).toBeCloseTo(m.position[k], 4);
      }
      // The reconstructed curve runs through the hose (segments sit on it)
      const params = parametrizeFlexMembers(g.flex!.points, g.flex!.up, false, members).params;
      const meanOffset =
        params.reduce((a, p) => a + Math.hypot(p.local[12], p.local[13], p.local[14]), 0) / params.length;
      expect(meanOffset).toBeLessThan(0.15);
    }
  });

  it('moves the members when a control point is dragged and stretches skin segments', async () => {
    const project = await importMPDNode(readModel('omr/1972-1.mpd'), '1972');
    const g = project.scene.groups.find((x) => x.flex)!;
    const members = project.scene.parts.filter((p) => p.groupId === g.id);
    const last = g.flex!.points.length - 1;
    const moved = {
      ...g.flex!,
      points: g.flex!.points.map((p, i) =>
        i === last ? { ...p, position: [p.position[0] + 3, p.position[1], p.position[2]] as Vec3 } : p
      ),
    };
    expect(flexLength(moved)).toBeGreaterThan(g.flex!.restLength);
    const tf = deformFlexMembers(moved, members);
    const endMember = members.reduce((a, b) => (a.flexParam!.t > b.flexParam!.t ? a : b));
    expect(tf.get(endMember.id)!.position[0]).toBeGreaterThan(endMember.position[0] + 2.5);
    const seg = members.find((m) => m.scale)!;
    expect(Math.max(...tf.get(seg.id)!.scale!)).toBeGreaterThan(Math.max(...seg.scale!));
  });

  it('re-anchors the path after the whole element was moved rigidly', async () => {
    const project = await importMPDNode(readModel('omr/1972-1.mpd'), '1972');
    const g = project.scene.groups.find((x) => x.flex)!;
    const rigid = new THREE.Matrix4().compose(
      new THREE.Vector3(2, 1, -3),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7),
      new THREE.Vector3(1, 1, 1)
    );
    const members: PartInstance[] = project.scene.parts
      .filter((p) => p.groupId === g.id)
      .map((p) => {
        const m = new THREE.Matrix4()
          .compose(
            new THREE.Vector3(...p.position),
            new THREE.Quaternion(...p.quaternion),
            new THREE.Vector3(...(p.scale ?? [1, 1, 1]))
          )
          .premultiply(rigid);
        const pos = new THREE.Vector3();
        const q = new THREE.Quaternion();
        m.decompose(pos, q, new THREE.Vector3());
        return { ...p, position: [pos.x, pos.y, pos.z], quaternion: [q.x, q.y, q.z, q.w] };
      });
    const synced = syncFlexToMembers(g.flex!, members);
    const expected = transformFlex(g.flex!, rigid);
    for (let i = 0; i < synced.points.length; i++) {
      for (let k = 0; k < 3; k++) {
        expect(synced.points[i].position[k]).toBeCloseTo(expected.points[i].position[k], 3);
      }
    }
    const tf = deformFlexMembers(synced, members);
    for (const m of members) expect(tf.get(m.id)!.position[0]).toBeCloseTo(m.position[0], 3);
  });

  it('inserts and removes interior control points without changing the end points', async () => {
    const project = await importMPDNode(readModel('omr/1972-1.mpd'), '1972');
    const flex = project.scene.groups.find((x) => x.flex)!.flex!;
    const more = insertFlexPoint(flex, 0);
    expect(more.points.length).toBe(flex.points.length + 1);
    expect(more.points[0].position).toEqual(flex.points[0].position);
    expect(more.points[more.points.length - 1].position).toEqual(flex.points[flex.points.length - 1].position);
    expect(Math.abs(flexLength(more) - flexLength(flex))).toBeLessThan(flexLength(flex) * 0.15);
    expect(removeFlexPoint(more, 1).points.length).toBe(flex.points.length);
    expect(removeFlexPoint(more, 0)).toBe(more);
  });

  it('keeps inline submodel geometry (spring coils, inline ribbed hoses) as parts', () => {
    const { placements, embeddedDatFiles } = parseMPDText(readModel('omr/8466-1.mpd'));
    const inline = placements.filter((p) => p.ldrawId.endsWith('__inline'));
    expect(inline.some((p) => /springmesh/i.test(p.ldrawId))).toBe(true);
    expect(inline.some((p) => /ribbedhose/i.test(p.ldrawId))).toBe(true);
    for (const p of inline) expect(embeddedDatFiles.has(`${p.ldrawId}.dat`)).toBe(true);
  });

  it('resolves submodel references whose inner spacing differs from the FILE line', () => {
    const { placements } = parseMPDText(readModel('omr/8840-1_B-Model.mpd'));
    expect(placements.some((p) => /\.ldr$/i.test(p.ldrawId))).toBe(false);
  });

  it('accepts most LDCad paths across the bundled models as editable', () => {
    const files = fs
      .readdirSync(path.join(MODELS, 'omr'))
      .filter((f) => f.endsWith('.mpd'))
      .map((f) => `omr/${f}`);
    let total = 0;
    let accepted = 0;
    for (const f of files) {
      const { placements, flexPaths } = parseMPDText(readModel(f));
      for (const fp of toSceneFlexPaths(flexPaths)) {
        total++;
        const members = sceneMembers(placements, fp.memberIndices);
        const { params } = parametrizeFlexMembers(fp.points, fp.up, fp.looped, members);
        const mean =
          params.reduce((a, p) => a + Math.hypot(p.local[12], p.local[13], p.local[14]), 0) / params.length;
        if (mean <= FLEX_MAX_MEAN_OFFSET) accepted++;
      }
    }
    console.log(`LDCad paths editable: ${accepted}/${total}`);
    expect(total).toBeGreaterThan(100);
    expect(accepted / total).toBeGreaterThan(0.8);
  }, 120_000);
});
