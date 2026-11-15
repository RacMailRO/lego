import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { PartInstance } from '../core/types';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { buildCollisionContext } from '../simulation/collision';
import { analyzeSceneMobility } from '../simulation/sceneMobility';
import { getWorldConnectionPoints } from '../snap/snapEngine';
import {
  ANSAMBLU_ROATA_PARTS as P,
  buildAnsambluRoataProject,
  buildAnsambluRoataReferenceProject,
  coupleAnsambluRoataStep35,
} from './ansambluRoata';
import { getModelLibraryEntries } from './modelLibrary';

const FRAME_IDS = [P.frameRail, P.frameTee, 'ar-cadru-pin-a', 'ar-cadru-pin-b', 'ar-lagar-int', 'ar-lagar-ext'];
const pair = (a: string, b: string) => [a, b].sort().join('|');

function byId(parts: PartInstance[], id: string): PartInstance {
  const p = parts.find((x) => x.id === id);
  if (!p) throw new Error(`lipsește piesa ${id}`);
  return p;
}

/** Perechi de piese îmbinate → tipurile de articulație detectate. */
function matePairs(parts: PartInstance[]): Map<string, string[]> {
  const pairs = new Map<string, string[]>();
  for (const m of analyzeSceneMobility(parts).mates) {
    const key = pair(m.partAId, m.partBId);
    pairs.set(key, [...(pairs.get(key) ?? []), m.joint]);
  }
  return pairs;
}

/**
 * Suprapuneri reale. Coliziunile se calculează pe cutii, așa că piesele care doar se ating
 * (brațele lipite de urechile rulmentului 11950, capătul pinului lângă disc) apar cu o adâncime
 * de până la ~0.03 stud; sub acest prag este contact, nu coliziune.
 */
const CONTACT_DEPTH = 0.035;

async function realOverlaps(parts: PartInstance[]): Promise<string[]> {
  await preloadNodeProjectGeometries(parts);
  const ctx = buildCollisionContext(parts, analyzeSceneMobility(parts).mates, { checkRestOverlaps: true });
  return Array.from(ctx.restOverlaps).filter((key) => (ctx.restOverlapDepths.get(key) ?? 1) >= CONTACT_DEPTH);
}

/** Direcția în lume a unei axe locale a piesei. */
function worldDir(part: PartInstance, local: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(...local).applyQuaternion(new THREE.Quaternion(...part.quaternion)).normalize();
}

const degrees = (rad: number) => (rad * 180) / Math.PI;

describe('Ansamblu roată (pașii 26–36)', () => {
  it('apare în lista de modele, împreună cu poziția de referință', () => {
    const entries = getModelLibraryEntries();
    const model = entries.find((m) => m.name === 'Ansamblu roată');
    expect(model).toBeDefined();
    expect(model!.folder).toBe('Teste Cuplare / Aliniere');
    expect(model!.partCount).toBe(17);
    expect(entries.some((m) => m.id === 'builtin-ansamblu-roata-referinta')).toBe(true);
  });

  it('înainte de pasul 35: cadru rigid, brațe articulate, butuc basculat și necuplat, fără coliziuni', async () => {
    const parts = buildAnsambluRoataProject().scene.parts;
    const pairs = matePairs(parts);

    // Cadru rigid: grinda și liftarm-ul T sunt legate prin doi pini pe axe paralele distincte
    for (const pin of ['ar-cadru-pin-a', 'ar-cadru-pin-b']) {
      expect(pairs.get(pair(P.frameRail, pin))).toEqual(['revolute']);
      expect(pairs.get(pair(P.frameTee, pin))).toEqual(['revolute']);
    }
    for (const id of FRAME_IDS) expect(byId(parts, id).mechanical?.fixed).toBe(true);

    // Articulații: brațele pe pivoții cadrului, butucul doar pe pinul brațului superior
    expect(pairs.has(pair(P.upperArm, 'ar-pivot-sup'))).toBe(true);
    expect(pairs.has(pair(P.frameTee, 'ar-pivot-sup'))).toBe(true);
    expect(pairs.has(pair(P.lowerArm, 'ar-pivot-inf'))).toBe(true);
    expect(pairs.has(pair(P.frameTee, 'ar-pivot-inf'))).toBe(true);
    expect(pairs.has(pair(P.upperArm, P.hubUpperPin))).toBe(true);
    expect(pairs.has(pair(P.hubBearing, P.hubUpperPin))).toBe(true);
    expect(pairs.has(pair(P.lowerArm, P.hubBearing))).toBe(false);

    // Butuc: discul se rotește în rulment, fuzeta CV stă pe articulația sferică a discului
    expect(pairs.get(pair(P.hubBearing, P.hubDisc))).toEqual(['revolute']);
    expect(pairs.get(pair(P.hubDisc, P.cvJoint))).toEqual(['spherical']);

    // Arbore: axul de antrenare se rotește în ambele lagăre și intră în cardan, la fel și axul de 3M
    expect(pairs.get(pair(P.driveAxle, 'ar-lagar-int'))).toEqual(['cylindrical']);
    expect(pairs.get(pair(P.driveAxle, 'ar-lagar-ext'))).toEqual(['cylindrical']);
    expect(pairs.has(pair(P.driveAxle, P.universalJoint))).toBe(true);
    expect(pairs.has(pair(P.couplingAxle, P.universalJoint))).toBe(true);

    // Pasul 35 încă nefăcut
    expect(pairs.has(pair(P.couplingAxle, P.cvJoint))).toBe(false);

    expect(await realOverlaps(parts)).toEqual([]);
  });

  it('poziția de referință (după pasul 36): axul în fuzeta CV, ambele brațe prinse de butuc, fără coliziuni', async () => {
    const parts = buildAnsambluRoataReferenceProject().scene.parts;
    const pairs = matePairs(parts);

    expect(pairs.get(pair(P.couplingAxle, P.cvJoint))).toEqual(['prismatic']);
    expect(pairs.has(pair(P.couplingAxle, P.universalJoint))).toBe(true);
    expect(pairs.has(pair(P.lowerArm, P.hubLowerPin))).toBe(true);
    expect(pairs.has(pair(P.hubBearing, P.hubLowerPin))).toBe(true);
    expect(await realOverlaps(parts)).toEqual([]);
  });

  describe('pasul 35 prin Cuplare/Aliniere (solveConnectWithDOF)', () => {
    const couple = () => {
      const result = coupleAnsambluRoataStep35(buildAnsambluRoataProject());
      if (!result) throw new Error('cuplarea nu a returnat un rezultat');
      return result;
    };

    it('aliniază axul de 3M cu alezajul fuzetei CV fără să miște cadrul', () => {
      const result = couple();
      const parts = result.project.scene.parts;
      expect(result.usedDofSolver).toBe(true);
      for (const id of FRAME_IDS) expect(result.movedPartIds).not.toContain(id);

      const shaft = getWorldConnectionPoints(byId(parts, P.couplingAxle)).find((p) => p.point.kind === 'axle_shaft')!;
      const bore = getWorldConnectionPoints(byId(parts, P.cvJoint)).find((p) => p.point.kind === 'axle_bore')!;
      expect(Math.abs(shaft.worldAxis.dot(bore.worldAxis))).toBeGreaterThan(0.999);
      const delta = bore.worldPos.clone().sub(shaft.worldPos);
      const along = delta.dot(shaft.worldAxis);
      expect(delta.addScaledVector(shaft.worldAxis, -along).length()).toBeLessThan(0.02);

      const pairs = matePairs(parts);
      expect(pairs.has(pair(P.couplingAxle, P.cvJoint))).toBe(true);
      expect(pairs.has(pair(P.upperArm, 'ar-pivot-sup'))).toBe(true);
      expect(pairs.has(pair(P.hubBearing, P.hubUpperPin))).toBe(true);
      expect(pairs.has(pair(P.hubBearing, P.hubDisc))).toBe(true);
      expect(pairs.has(pair(P.hubDisc, P.cvJoint))).toBe(true);
    });

    it('păstrează toate îmbinările: axul rămâne în furca cardanului, arborele în lagăre', () => {
      const pairs = matePairs(couple().project.scene.parts);
      expect(pairs.get(pair(P.couplingAxle, `${P.universalJoint}__ujB`))).toEqual(['prismatic']);
      expect(pairs.get(pair(P.driveAxle, `${P.universalJoint}__ujA`))).toEqual(['prismatic']);
      expect(pairs.get(pair(P.driveAxle, 'ar-lagar-int'))).toEqual(['cylindrical']);
      expect(pairs.get(pair(P.driveAxle, 'ar-lagar-ext'))).toEqual(['cylindrical']);
      expect(pairs.has(pair(P.frameTee, 'ar-pivot-sup'))).toBe(true);
      expect(pairs.has(pair(P.upperArm, P.hubUpperPin))).toBe(true);
    });

    it('butucul basculează spre arbore: fuzeta CV rămâne dreaptă, cardanul se îndoaie moderat', () => {
      const before = buildAnsambluRoataProject().scene.parts;
      const parts = couple().project.scene.parts;

      const hubAxis = worldDir(byId(parts, P.hubBearing), [0, 0, 1]);
      const hubAxisBefore = worldDir(byId(before, P.hubBearing), [0, 0, 1]);
      const shaftLine = new THREE.Vector3(1, 0, 0);
      // De la 55° la mai puțin de 20° față de linia arborelui
      expect(degrees(hubAxisBefore.angleTo(shaftLine))).toBeGreaterThan(50);
      expect(degrees(hubAxis.angleTo(shaftLine))).toBeLessThan(20);

      // Articulația CV lucrează aproape drept (limita ei de lucru este 30°)
      const cvAxis = worldDir(byId(parts, P.cvJoint), [0, 0, 1]);
      expect(degrees(cvAxis.angleTo(hubAxis))).toBeLessThan(3);

      // Cardanul se îndoaie, dar rămâne într-un unghi de lucru realist
      const axleAxis = worldDir(byId(parts, P.couplingAxle), [1, 0, 0]);
      const bend = degrees(axleAxis.angleTo(shaftLine));
      expect(bend).toBeGreaterThan(1);
      expect(bend).toBeLessThan(25);

      // Mișcarea rămâne în planul suspensiei (nimic nu iese pe axa Z)
      for (const id of [P.hubBearing, P.hubDisc, P.cvJoint, P.couplingAxle]) {
        expect(Math.abs(byId(parts, id).position[2] - byId(before, id).position[2])).toBeLessThan(0.01);
      }
    });

    it('nu lasă coliziuni după cuplare', async () => {
      expect(await realOverlaps(couple().project.scene.parts)).toEqual([]);
    });

    it('dă același tip de rezultat indiferent de cât de basculat pornește butucul', () => {
      for (const tiltDeg of [15, 35, 75]) {
        const result = coupleAnsambluRoataStep35(buildAnsambluRoataProject((tiltDeg * Math.PI) / 180));
        expect(result, `basculare ${tiltDeg}°`).not.toBeNull();
        const parts = result!.project.scene.parts;
        const pairs = matePairs(parts);
        expect(pairs.has(pair(P.couplingAxle, P.cvJoint)), `basculare ${tiltDeg}°`).toBe(true);
        expect(pairs.has(pair(P.couplingAxle, `${P.universalJoint}__ujB`)), `basculare ${tiltDeg}°`).toBe(true);
        const hubAxis = worldDir(byId(parts, P.hubBearing), [0, 0, 1]);
        const cvAxis = worldDir(byId(parts, P.cvJoint), [0, 0, 1]);
        expect(degrees(cvAxis.angleTo(hubAxis)), `basculare ${tiltDeg}°`).toBeLessThan(3);
      }
    });
  });
});
