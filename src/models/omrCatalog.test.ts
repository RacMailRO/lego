import { describe, expect, it } from 'vitest';
import { classifyModelType, describeModel } from '../../scripts/modelIndex.ts';
import { getModelLibraryEntries, OMR_FOLDER_PREFIX } from './modelLibrary';

const SAMPLE_MPD = [
  '0 FILE 42004 - main.ldr',
  '0 main',
  '0 Name: 42004 - main.ldr',
  '0 Author: Test Author [tester]',
  '0 !THEME Technic / Model / Construction',
  '0 !KEYWORDS backhoe, loader',
  '1 16 0 0 0 1 0 0 0 1 0 0 0 1 42004 - arm.ldr',
  '1 16 0 0 0 1 0 0 0 1 0 0 0 1 42004 - arm.ldr',
  '1 71 0 0 0 1 0 0 0 1 0 0 0 1 32525.dat',
  '',
  '0 FILE 42004 - arm.ldr',
  '0 arm',
  '1 0 0 0 0 1 0 0 0 1 0 0 0 1 2780.dat',
  '1 0 0 0 0 1 0 0 0 1 0 0 0 1 2780.dat',
].join('\n');

describe('OMR model auto-index', () => {
  it('extracts set number, official name, theme, author and recursive part count', () => {
    const m = describeModel('omr/42004-1_Telehandler.mpd', SAMPLE_MPD);
    expect(m.setNumber).toBe('42004-1');
    expect(m.name).toBe('Mini Backhoe Loader');
    expect(m.alternate).toBe('Telehandler');
    expect(m.theme).toBe('Technic / Model / Construction');
    expect(m.year).toBe(2013);
    expect(m.author).toBe('Test Author [tester]');
    expect(m.keywords).toEqual(['backhoe', 'loader']);
    expect(m.modelType).toBe('Construcții & Utilaje');
    // 2 × arm (2 parts each) + 1 direct part
    expect(m.partCount).toBe(5);
  });

  it('falls back to file metadata when the set is unknown', () => {
    const m = describeModel('custom/my-hovercraft.mpd', '0 FILE a.ldr\n0 My Hovercraft\n1 0 0 0 0 1 0 0 0 1 0 0 0 1 3001.dat');
    expect(m.setNumber).toBeNull();
    expect(m.name).toBe('My Hovercraft');
    expect(m.modelType).toBe('Ambarcațiuni & Hovercraft');
  });

  it('classifies by alternate name first', () => {
    expect(classifyModelType('Tow Truck', 'Cherry Picker')).toBe('Camioane & Transport');
    expect(classifyModelType(null, 'Fire Plane')).toBe('Aeronave');
    expect(classifyModelType('Semi Tractor', 'Rally Truck')).toBe('Camioane & Transport');
    expect(classifyModelType(null, 'Night Chopper')).toBe('Motociclete, ATV & Snowmobile');
  });

  it('exposes indexed OMR models in the library without duplicating curated vehicles', () => {
    const entries = getModelLibraryEntries();
    const omr = entries.filter((e) => e.folder.startsWith(OMR_FOLDER_PREFIX));
    const ids = new Set(entries.map((e) => e.id));
    expect(ids.size).toBe(entries.length);
    for (const e of omr) {
      expect(e.mpdUrl).toMatch(/^\/ldraw\/models\/.+\.(mpd|ldr)$/);
      expect(e.omr?.modelType).toBeTruthy();
      expect(e.mpdUrl).not.toMatch(/\/(9392|42122|8419|42031|42006|42049)-1\.mpd$/);
    }
  });
});
