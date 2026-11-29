import React, { useRef, useState } from 'react';
import {
  FilePlus,
  FolderOpen,
  Save,
  Download,
  Upload,
  Undo2,
  Redo2,
  MousePointer,
  Move,
  RotateCw,
  Ruler,
  Copy,
  ClipboardPaste,
  Files,
  Trash2,
  Group,
  Ungroup,
  FlipHorizontal2,
  Magnet,
  Camera,
  Maximize2,
  History,
  AlignCenterHorizontal,
  Sun,
  Moon,
  Box,
  Play,
  Wrench,
  Crosshair,
  Link2,
  FileText,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { usePdfBuildStore } from '../../pdf/usePdfBuildStore';
import {
  exportProjectToJSON,
  importProjectFromJSON,
  saveProjectToDB,
} from '../../storage/projectStorage';
import { importMPDToProject } from '../../ldraw/mpdImporter';
import { ProjectModal } from './ProjectModal';

export const TopToolbar: React.FC = () => {
  const [modalState, setModalState] = useState<{
    open: boolean;
    tab: 'open' | 'saveas' | 'versions';
  }>({ open: false, tab: 'open' });
  const pdfBuildOpen = usePdfBuildStore((s) => s.open);
  const pdfBuildSetOpen = usePdfBuildStore((s) => s.setOpen);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const projectName = useStudioStore((s) => s.projectName);
  const setProjectName = useStudioStore((s) => s.setProjectName);
  const newProject = useStudioStore((s) => s.newProject);
  const loadModelWithProgress = useStudioStore((s) => s.loadModelWithProgress);
  const toProjectData = useStudioStore((s) => s.toProjectData);
  const markSaved = useStudioStore((s) => s.markSaved);

  const pastLen = useStudioStore((s) => s.past.length);
  const futureLen = useStudioStore((s) => s.future.length);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);

  const editorMode = useStudioStore((s) => s.editorMode);
  const setEditorMode = useStudioStore((s) => s.setEditorMode);
  const activeTool = useStudioStore((s) => s.activeTool);
  const setActiveTool = useStudioStore((s) => s.setActiveTool);

  const selectedCount = useStudioStore((s) => s.selectedIds.length);
  const hasClipboard = useStudioStore((s) => Boolean(s.clipboard));

  const duplicateSelection = useStudioStore((s) => s.duplicateSelection);
  const copySelection = useStudioStore((s) => s.copySelection);
  const pasteClipboard = useStudioStore((s) => s.pasteClipboard);
  const deleteSelection = useStudioStore((s) => s.deleteSelection);
  const groupSelection = useStudioStore((s) => s.groupSelection);
  const ungroupSelection = useStudioStore((s) => s.ungroupSelection);
  const mirrorSelection = useStudioStore((s) => s.mirrorSelection);
  const alignSelection = useStudioStore((s) => s.alignSelection);

  const snapEnabled = useStudioStore((s) => s.snapEnabled);
  const setSnapEnabled = useStudioStore((s) => s.setSnapEnabled);
  const snapDistance = useStudioStore((s) => s.snapDistance);
  const setSnapDistance = useStudioStore((s) => s.setSnapDistance);
  const fineTransform = useStudioStore((s) => s.fineTransform);
  const setFineTransform = useStudioStore((s) => s.setFineTransform);
  const rotationPivotMode = useStudioStore((s) => s.rotationPivotMode);
  const setRotationPivotMode = useStudioStore((s) => s.setRotationPivotMode);
  const showEdges = useStudioStore((s) => s.showEdges);
  const setShowEdges = useStudioStore((s) => s.setShowEdges);
  const showConnectors = useStudioStore((s) => s.showConnectors);
  const setShowConnectors = useStudioStore((s) => s.setShowConnectors);
  const viewportTheme = useStudioStore((s) => s.viewportTheme);
  const setViewportTheme = useStudioStore((s) => s.setViewportTheme);
  const renderStyle = useStudioStore((s) => s.renderStyle);
  const setRenderStyle = useStudioStore((s) => s.setRenderStyle);
  const buildStepsOpen = useStudioStore((s) => s.buildStepsOpen);
  const setBuildStepsOpen = useStudioStore((s) => s.setBuildStepsOpen);
  const triggerCamera = useStudioStore((s) => s.triggerCamera);
  const setModelLoadingProgress = useStudioStore((s) => s.setModelLoadingProgress);

  const handleSave = async () => {
    const data = toProjectData();
    await saveProjectToDB(data, 'Salvare manuală');
    markSaved();
  };

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const baseName = file.name.replace(/\.(mpd|ldr|json)$/i, '');
    setModelLoadingProgress({ name: baseName, loaded: 2, total: 100, stage: 'Citire fișier…' });
    await new Promise<void>((r) =>
      typeof requestAnimationFrame !== 'undefined'
        ? requestAnimationFrame(() => setTimeout(r, 0))
        : setTimeout(r, 16)
    );
    try {
      if (/\.(mpd|ldr)$/i.test(file.name)) {
        const text = await file.text();
        const data = await importMPDToProject(text, baseName, (loaded, total, stage) => {
          setModelLoadingProgress({ name: baseName, loaded, total, stage });
        });
        await loadModelWithProgress(data);
      } else {
        const data = await importProjectFromJSON(file);
        await loadModelWithProgress(data);
      }
    } catch (err) {
      setModelLoadingProgress(null);
      alert(err instanceof Error ? err.message : 'Eroare la import.');
    } finally {
      e.target.value = '';
    }
  };

  const iconBtn = (
    active: boolean,
    disabled = false
  ) =>
    `p-1.5 rounded text-xs transition flex items-center gap-1 ${
      disabled
        ? 'text-neutral-600 cursor-not-allowed'
        : active
        ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
        : 'text-neutral-300 hover:bg-neutral-800 hover:text-white border border-transparent'
    }`;

  return (
    <>
      <header className="h-12 shrink-0 bg-[#1e2228] border-b border-neutral-800 px-3 flex items-center justify-between gap-2 overflow-x-auto">
        {/* Brand + File */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="flex items-center gap-1.5 pr-2 border-r border-neutral-800">
            <div className="w-2.5 h-2.5 rounded-xs bg-blue-500" />
            <span className="text-xs font-bold tracking-wide text-neutral-100">
              TECHNIC STUDIO 3D
            </span>
          </div>

          <input
            type="text"
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
            className="w-36 bg-[#15181d] border border-neutral-800 rounded px-2 py-1 text-xs text-neutral-200 focus:outline-none focus:border-blue-500"
            title="Nume proiect"
          />

          <button onClick={newProject} className={iconBtn(false)} title="Proiect nou">
            <FilePlus className="w-3.5 h-3.5" />
          </button>
          <button onClick={handleSave} className={iconBtn(false)} title="Salvează (Ctrl+S)">
            <Save className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setModalState({ open: true, tab: 'open' })}
            className={iconBtn(false)}
            title="Deschide / Save As"
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setModalState({ open: true, tab: 'versions' })}
            className={iconBtn(false)}
            title="Istoric versiuni"
          >
            <History className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => exportProjectToJSON(toProjectData())}
            className={iconBtn(false)}
            title="Export JSON"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => fileInputRef.current?.click()}
            className={iconBtn(false)}
            title="Import JSON / MPD / LDR"
          >
            <Upload className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => pdfBuildSetOpen(!pdfBuildOpen)}
            className={iconBtn(pdfBuildOpen)}
            title="Construire din manual PDF (asistat)"
          >
            <FileText className="w-3.5 h-3.5" />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.mpd,.ldr"
            onChange={handleImport}
            className="hidden"
          />
        </div>

        {/* Mode Switcher + History & Transform Tools */}
        <div className="flex items-center gap-1 px-2 border-x border-neutral-800 shrink-0">
          <div className="flex items-center rounded bg-[#15181d] border border-neutral-800 p-0.5 mr-1">
            <button
              onClick={() => setEditorMode('edit')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium transition ${
                editorMode === 'edit'
                  ? 'bg-blue-600/30 text-blue-300 border border-blue-500/40'
                  : 'text-neutral-400 hover:text-neutral-200 border border-transparent'
              }`}
              title="Mod Editare (construcție & transformare piese)"
            >
              <Wrench className="w-3 h-3" /> Editare
            </button>
            <button
              onClick={() => setEditorMode('preview')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium transition ${
                editorMode === 'preview'
                  ? 'bg-emerald-600/30 text-emerald-300 border border-emerald-500/40'
                  : 'text-neutral-400 hover:text-neutral-200 border border-transparent'
              }`}
              title="Mod Preview (fără selecție/hover; trage de roți, volan, roți dințate pentru simulare)"
            >
              <Play className="w-3 h-3" /> Preview
            </button>
          </div>

          <button
            onClick={undo}
            disabled={pastLen === 0}
            className={iconBtn(false, pastLen === 0)}
            title="Undo (Ctrl+Z)"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={redo}
            disabled={futureLen === 0}
            className={iconBtn(false, futureLen === 0)}
            title="Redo (Ctrl+Y)"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-4 bg-neutral-800 mx-1" />

          <button
            onClick={() => setActiveTool('select')}
            className={iconBtn(activeTool === 'select')}
            title="Select (V)"
          >
            <MousePointer className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setActiveTool('move')}
            className={iconBtn(activeTool === 'move')}
            title="Move (G)"
          >
            <Move className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setActiveTool('rotate')}
            className={iconBtn(activeTool === 'rotate')}
            title="Rotate (R)"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setActiveTool('connect')}
            className={iconBtn(activeTool === 'connect')}
            title="Conectare / Aliniere 2 puncte (C)"
          >
            <Link2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setActiveTool('measure')}
            className={iconBtn(activeTool === 'measure')}
            title="Measure (M)"
          >
            <Ruler className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Edit / Group / Mirror */}
        <div className="flex items-center gap-1 pr-2 border-r border-neutral-800 shrink-0">
          <button
            onClick={duplicateSelection}
            disabled={selectedCount === 0}
            className={iconBtn(false, selectedCount === 0)}
            title="Duplicate (Ctrl+D)"
          >
            <Files className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={copySelection}
            disabled={selectedCount === 0}
            className={iconBtn(false, selectedCount === 0)}
            title="Copy (Ctrl+C)"
          >
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={pasteClipboard}
            disabled={!hasClipboard}
            className={iconBtn(false, !hasClipboard)}
            title="Paste (Ctrl+V)"
          >
            <ClipboardPaste className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={deleteSelection}
            disabled={selectedCount === 0}
            className={iconBtn(false, selectedCount === 0)}
            title="Delete (Del)"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-4 bg-neutral-800 mx-1" />

          <button
            onClick={groupSelection}
            disabled={selectedCount < 2}
            className={iconBtn(false, selectedCount < 2)}
            title="Group (Ctrl+G)"
          >
            <Group className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={ungroupSelection}
            disabled={selectedCount === 0}
            className={iconBtn(false, selectedCount === 0)}
            title="Ungroup (Ctrl+U / Ctrl+Shift+G)"
          >
            <Ungroup className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => alignSelection('y')}
            disabled={selectedCount < 2}
            className={iconBtn(false, selectedCount < 2)}
            title="Aliniază pe Y"
          >
            <AlignCenterHorizontal className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-4 bg-neutral-800 mx-1" />

          <button
            onClick={() => mirrorSelection('x')}
            disabled={selectedCount === 0}
            className={iconBtn(false, selectedCount === 0)}
            title="Mirror X"
          >
            <FlipHorizontal2 className="w-3.5 h-3.5" />
            <span className="text-[10px]">X</span>
          </button>
          <button
            onClick={() => mirrorSelection('z')}
            disabled={selectedCount === 0}
            className={iconBtn(false, selectedCount === 0)}
            title="Mirror Z"
          >
            <FlipHorizontal2 className="w-3.5 h-3.5" />
            <span className="text-[10px]">Z</span>
          </button>
        </div>

        {/* Snap & Camera */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => setSnapEnabled(!snapEnabled)}
            className={iconBtn(snapEnabled)}
            title="Snap Inteligent"
          >
            <Magnet className="w-3.5 h-3.5" />
            <span className="text-[11px]">Snap</span>
          </button>

          {snapEnabled && (
            <select
              value={snapDistance}
              onChange={(e) => setSnapDistance(parseFloat(e.target.value))}
              title="Distanță Snap"
              className="bg-[#15181d] border border-neutral-800 rounded px-1.5 py-1 text-[11px] text-neutral-300 focus:outline-none"
            >
              <option value={0.4}>0.4M</option>
              <option value={0.75}>0.75M</option>
              <option value={1.2}>1.2M</option>
            </select>
          )}

          <button
            onClick={() => setFineTransform(!fineTransform)}
            className={iconBtn(fineTransform)}
            title="Ajustare fină (dezactivează pașii standard)"
          >
            <span className="text-[10px] font-mono">{fineTransform ? 'Fin' : 'Pas 15°'}</span>
          </button>

          <button
            onClick={() =>
              setRotationPivotMode(rotationPivotMode === 'auto_joint' ? 'center' : 'auto_joint')
            }
            className={iconBtn(rotationPivotMode === 'auto_joint')}
            title="Pivot Rotație: Pin/Articulație (Auto) vs Centru Piesă"
          >
            <span className="text-[10px] font-mono">
              {rotationPivotMode === 'auto_joint' ? 'Pivot: Pin' : 'Pivot: Centru'}
            </span>
          </button>

          <div className="w-px h-4 bg-neutral-800 mx-0.5" />

          <select
            defaultValue=""
            onChange={(e) => {
              if (e.target.value) {
                triggerCamera(e.target.value as any);
                e.target.value = '';
              }
            }}
            className="bg-[#15181d] border border-neutral-800 rounded px-1.5 py-1 text-[11px] text-neutral-300 focus:outline-none"
            title="Vedere Cameră"
          >
            <option value="" disabled>
              Cameră
            </option>
            <option value="iso">Isometric</option>
            <option value="front">Front</option>
            <option value="side">Side</option>
            <option value="top">Top</option>
            <option value="fit_selection">Fit Selection</option>
            <option value="fit_model">Fit Model</option>
            <option value="reset">Reset Camera</option>
          </select>

          <button
            onClick={() => setShowEdges(!showEdges)}
            className={iconBtn(showEdges)}
            title="Afișează muchii CAD"
          >
            <Box className="w-3.5 h-3.5" />
            <span className="text-[10px]">Muchii</span>
          </button>

          <button
            onClick={() =>
              setRenderStyle(
                renderStyle === 'matte' ? 'clay' : renderStyle === 'clay' ? 'glossy' : 'matte'
              )
            }
            className={iconBtn(renderStyle !== 'glossy')}
            title="Stil randare: Mat (Studio) / Clay (alb uniform) / Lucios"
          >
            <span className="text-[10px] font-medium">
              {renderStyle === 'matte' ? 'Mat' : renderStyle === 'clay' ? 'Clay' : 'Lucios'}
            </span>
          </button>

          <button
            onClick={() => setBuildStepsOpen(!buildStepsOpen)}
            className={iconBtn(buildStepsOpen)}
            title="Pași construcție (animație & derulare istoric)"
          >
            <History className="w-3.5 h-3.5" />
            <span className="text-[10px]">Pași</span>
          </button>

          <button
            onClick={() => setShowConnectors(!showConnectors)}
            className={iconBtn(showConnectors)}
            title="Afișează conectorii pieselor selectate (găuri, pini, axe, roți dințate)"
          >
            <Crosshair className="w-3.5 h-3.5" />
            <span className="text-[10px]">Conectori</span>
          </button>

          <button
            onClick={() => setViewportTheme(viewportTheme === 'dark' ? 'light' : 'dark')}
            className={iconBtn(viewportTheme === 'light')}
            title="Comută fundal Studio Light / Dark"
          >
            {viewportTheme === 'light' ? (
              <Sun className="w-3.5 h-3.5 text-amber-400" />
            ) : (
              <Moon className="w-3.5 h-3.5" />
            )}
          </button>

          <button
            onClick={() => triggerCamera('fit_model')}
            className={iconBtn(false)}
            title="Fit Model"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => triggerCamera('reset')}
            className={iconBtn(false)}
            title="Reset Camera"
          >
            <Camera className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      <ProjectModal
        open={modalState.open}
        initialTab={modalState.tab}
        onClose={() => setModalState((s) => ({ ...s, open: false }))}
      />
    </>
  );
};
