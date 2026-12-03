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
  HelpCircle,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Expand,
  MoreVertical,
  Focus,
  FileText,
} from 'lucide-react';
import { APP_VERSION } from '../../core/changelog';
import { useViewportMode } from '../../hooks/useViewportMode';
import { useStudioStore } from '../../store/useStudioStore';
import {
  exportProjectToJSON,
  importProjectFromJSON,
  saveProjectToDB,
} from '../../storage/projectStorage';
import { importMPDToProject } from '../../ldraw/mpdImporter';
import { downloadSceneMPD } from '../../ldraw/mpdSceneExport';
import { ProjectModal } from './ProjectModal';
import { ChangelogModal } from './ChangelogModal';
import { ProjectMenu, type ProjectMenuAction } from './ProjectMenu';

export const TopToolbar: React.FC = () => {
  const { isMobile, isOverlayLayout } = useViewportMode();
  const [modalState, setModalState] = useState<{
    open: boolean;
    tab: 'open' | 'saveas' | 'versions';
  }>({ open: false, tab: 'open' });
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const pdfTabOpen = useStudioStore((s) => s.leftSidebarOpen && s.leftSidebarTab === 'pdf');
  const [changelogOpen, setChangelogOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const projectName = useStudioStore((s) => s.projectName);
  const setProjectName = useStudioStore((s) => s.setProjectName);
  const partsCount = useStudioStore((s) => s.parts.length);
  const newProject = useStudioStore((s) => s.newProject);
  const loadModelWithProgress = useStudioStore((s) => s.loadModelWithProgress);
  const toProjectData = useStudioStore((s) => s.toProjectData);
  const markSaved = useStudioStore((s) => s.markSaved);
  const isDirty = useStudioStore((s) => s.isDirty);

  const leftSidebarOpen = useStudioStore((s) => s.leftSidebarOpen);
  const rightSidebarOpen = useStudioStore((s) => s.rightSidebarOpen);
  const toggleLeftSidebar = useStudioStore((s) => s.toggleLeftSidebar);
  const toggleRightSidebar = useStudioStore((s) => s.toggleRightSidebar);
  const toggleViewportMaximized = useStudioStore((s) => s.toggleViewportMaximized);
  const openLeftSidebarWithTab = useStudioStore((s) => s.openLeftSidebarWithTab);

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
  const tutorialOpen = useStudioStore((s) => s.tutorialOpen);
  const setTutorialOpen = useStudioStore((s) => s.setTutorialOpen);
  const triggerCamera = useStudioStore((s) => s.triggerCamera);
  const setModelLoadingProgress = useStudioStore((s) => s.setModelLoadingProgress);

  const handleSave = async () => {
    const data = toProjectData();
    await saveProjectToDB(data, 'Salvare manuală');
    markSaved();
  };

  /** Scene as an LDraw .mpd (rest pose while a mechanism preview runs). */
  const handleExportMpd = async () => {
    const st = useStudioStore.getState();
    const parts = st.previewSession ? st.previewSession.restParts : st.parts;
    if (parts.length === 0) {
      alert('Scena e goală: nimic de exportat.');
      return;
    }
    try {
      const res = await downloadSceneMPD(parts, projectName || 'model');
      if (res.skipped > 0) {
        alert(
          `Export .mpd: ${res.written} piese. ${res.skipped} piese generate de aplicație (fără fișier LDraw) au fost omise.`
        );
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Eroare la export .mpd.');
    }
  };

  const handleProjectAction = (action: ProjectMenuAction) => {
    switch (action) {
      case 'new':
        newProject();
        break;
      case 'save':
        void handleSave();
        break;
      case 'saveas':
      case 'open':
      case 'versions':
        setModalState({ open: true, tab: action });
        break;
      case 'myModels':
        openLeftSidebarWithTab('models', isOverlayLayout);
        break;
      case 'import':
        fileInputRef.current?.click();
        break;
      case 'export':
        exportProjectToJSON(toProjectData());
        break;
      case 'exportMpd':
        void handleExportMpd();
        break;
    }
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
      {isMobile ? (
        <header className="min-h-12 safe-pt shrink-0 bg-[#1e2228] border-b border-neutral-800 px-2 py-1 flex items-center justify-between gap-1.5 z-30">
          <button
            type="button"
            onClick={() => {
              setMoreMenuOpen(false);
              openLeftSidebarWithTab('models', true);
            }}
            className="min-w-0 flex-1 flex items-center gap-1.5 text-left px-1.5 py-1 rounded-md hover:bg-neutral-800/80 transition"
            title="Deschide biblioteca de modele"
          >
            <div className="w-2.5 h-2.5 rounded-xs bg-blue-500 shrink-0" />
            <span className="text-xs font-semibold text-neutral-100 truncate">
              {projectName}
            </span>
            {partsCount > 0 && (
              <span className="shrink-0 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 font-mono text-[10px]">
                {partsCount}p
              </span>
            )}
          </button>

          <div className="flex items-center gap-1 shrink-0">
            <div className="flex items-center rounded-md bg-[#15181d] border border-neutral-800 p-0.5">
              <button
                type="button"
                onClick={() => setEditorMode('edit')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium transition ${
                  editorMode === 'edit'
                    ? 'bg-blue-600/30 text-blue-300 border border-blue-500/40'
                    : 'text-neutral-400 hover:text-neutral-200 border border-transparent'
                }`}
                title="Mod Editare"
              >
                <Wrench className="w-3 h-3" />
                <span>Edit</span>
              </button>
              <button
                type="button"
                onClick={() => setEditorMode('preview')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium transition ${
                  editorMode === 'preview'
                    ? 'bg-emerald-600/30 text-emerald-300 border border-emerald-500/40'
                    : 'text-neutral-400 hover:text-neutral-200 border border-transparent'
                }`}
                title="Mod Preview"
              >
                <Play className="w-3 h-3" />
                <span>Preview</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                setMoreMenuOpen(false);
                toggleViewportMaximized(true);
              }}
              className="p-2 rounded-md text-neutral-300 hover:bg-neutral-800 hover:text-white transition"
              title="Maximizează viewport-ul"
              data-testid="maximize-viewport-btn"
            >
              <Expand className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setMoreMenuOpen((v) => !v)}
              aria-expanded={moreMenuOpen}
              className={`p-2 rounded-md transition ${
                moreMenuOpen
                  ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                  : 'text-neutral-300 hover:bg-neutral-800 hover:text-white border border-transparent'
              }`}
              title="Mai multe opțiuni"
              data-testid="mobile-more-menu-btn"
            >
              <MoreVertical className="w-4 h-4" />
            </button>
          </div>
        </header>
      ) : (
        <header className="h-12 shrink-0 bg-[#1e2228] border-b border-neutral-800 px-2 flex items-center justify-between gap-1.5">
          {/* Pinned Left Sidebar Toggle */}
          <div className="shrink-0 pr-1.5 border-r border-neutral-800">
            <button
              type="button"
              onClick={() => toggleLeftSidebar(isOverlayLayout)}
              className={iconBtn(leftSidebarOpen)}
              title={leftSidebarOpen ? 'Ascunde biblioteca piese/modele' : 'Arată biblioteca piese/modele'}
              data-testid="toggle-left-sidebar-btn"
            >
              {leftSidebarOpen ? (
                <PanelLeftClose className="w-4 h-4" />
              ) : (
                <PanelLeftOpen className="w-4 h-4" />
              )}
            </button>
          </div>

          <div className="flex-1 min-w-0 flex items-center justify-between gap-2 overflow-x-auto px-1">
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

              <ProjectMenu onAction={handleProjectAction} isDirty={isDirty} />
              <button
                onClick={() => {
                  if (pdfTabOpen) useStudioStore.getState().setLeftSidebarTab('all');
                  else openLeftSidebarWithTab('pdf', isOverlayLayout);
                }}
                className={iconBtn(pdfTabOpen)}
                title="Construire din manual PDF (asistat)"
              >
                <FileText className="w-3.5 h-3.5" />
              </button>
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

              <div className="w-px h-4 bg-neutral-800 mx-0.5" />

              <button
                type="button"
                onClick={() => setTutorialOpen(!tutorialOpen)}
                className={iconBtn(tutorialOpen)}
                title="Ghid rapid & Tutorial pas cu pas (F1)"
              >
                <HelpCircle className="w-3.5 h-3.5 text-sky-400" />
                <span className="text-[10px]">Ghid</span>
              </button>
            </div>
          </div>

          {/* Pinned Right Maximize & Inspector Toggles */}
          <div className="shrink-0 flex items-center gap-1 pl-1.5 border-l border-neutral-800">
            <button
              type="button"
              onClick={() => toggleViewportMaximized(isOverlayLayout)}
              className={iconBtn(false)}
              title="Maximizează viewport-ul (\)"
              data-testid="maximize-viewport-btn"
            >
              <Expand className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => toggleRightSidebar(isOverlayLayout)}
              className={iconBtn(rightSidebarOpen)}
              title={rightSidebarOpen ? 'Ascunde inspectorul' : 'Arată inspectorul'}
              data-testid="toggle-right-sidebar-btn"
            >
              {rightSidebarOpen ? (
                <PanelRightClose className="w-4 h-4" />
              ) : (
                <PanelRightOpen className="w-4 h-4" />
              )}
            </button>
          </div>
        </header>
      )}

      {isMobile && moreMenuOpen && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setMoreMenuOpen(false)}
            aria-hidden="true"
          />
          <div className="fixed right-2 top-[calc(3.25rem+env(safe-area-inset-top,0px))] z-50 w-68 max-h-[calc(100dvh-5rem)] overflow-y-auto rounded-xl bg-[#1a1e25]/98 border border-neutral-700/90 shadow-2xl backdrop-blur-md p-2.5 space-y-2.5 text-xs">
            {/* Vizualizare */}
            <div className="space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400 px-1">
                Vizualizare
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setViewportTheme(viewportTheme === 'dark' ? 'light' : 'dark')}
                  className={`flex items-center gap-1.5 px-2.5 py-2 rounded-lg border text-[11px] transition ${
                    viewportTheme === 'light'
                      ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                      : 'bg-[#15181d] border-neutral-800 text-neutral-300'
                  }`}
                >
                  {viewportTheme === 'light' ? (
                    <Sun className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  ) : (
                    <Moon className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                  )}
                  <span className="truncate">
                    Fundal: {viewportTheme === 'light' ? 'Light' : 'Dark'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowEdges(!showEdges)}
                  className={`flex items-center gap-1.5 px-2.5 py-2 rounded-lg border text-[11px] transition ${
                    showEdges
                      ? 'bg-blue-600/20 border-blue-500/40 text-blue-200'
                      : 'bg-[#15181d] border-neutral-800 text-neutral-300'
                  }`}
                >
                  <Box className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Muchii</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setRenderStyle(
                      renderStyle === 'matte' ? 'clay' : renderStyle === 'clay' ? 'glossy' : 'matte'
                    )
                  }
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg border bg-[#15181d] border-neutral-800 text-neutral-200 text-[11px] transition"
                >
                  <span className="truncate">
                    Stil: {renderStyle === 'matte' ? 'Mat' : renderStyle === 'clay' ? 'Clay' : 'Lucios'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowConnectors(!showConnectors)}
                  className={`flex items-center gap-1.5 px-2.5 py-2 rounded-lg border text-[11px] transition ${
                    showConnectors
                      ? 'bg-blue-600/20 border-blue-500/40 text-blue-200'
                      : 'bg-[#15181d] border-neutral-800 text-neutral-300'
                  }`}
                >
                  <Crosshair className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Conectori</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    triggerCamera('fit_model');
                    setMoreMenuOpen(false);
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg border bg-[#15181d] border-neutral-800 text-neutral-200 text-[11px] transition"
                >
                  <Focus className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span className="truncate">Încadrează</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    triggerCamera('reset');
                    setMoreMenuOpen(false);
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg border bg-[#15181d] border-neutral-800 text-neutral-200 text-[11px] transition"
                >
                  <Camera className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="truncate">Reset Cameră</span>
                </button>
              </div>
            </div>

            {/* Editare */}
            {editorMode === 'edit' && (
              <div className="space-y-1.5 pt-2 border-t border-neutral-800">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400 px-1">
                  Editare
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    disabled={pastLen === 0}
                    onClick={undo}
                    className="flex items-center justify-center gap-1 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 disabled:opacity-40 text-[11px]"
                  >
                    <Undo2 className="w-3.5 h-3.5" /> Undo
                  </button>
                  <button
                    type="button"
                    disabled={futureLen === 0}
                    onClick={redo}
                    className="flex items-center justify-center gap-1 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 disabled:opacity-40 text-[11px]"
                  >
                    <Redo2 className="w-3.5 h-3.5" /> Redo
                  </button>
                  <button
                    type="button"
                    onClick={() => setSnapEnabled(!snapEnabled)}
                    className={`flex items-center justify-center gap-1 py-2 rounded-lg border text-[11px] ${
                      snapEnabled
                        ? 'bg-blue-600/20 border-blue-500/40 text-blue-200'
                        : 'bg-[#15181d] border-neutral-800 text-neutral-300'
                    }`}
                  >
                    <Magnet className="w-3.5 h-3.5" /> Snap
                  </button>
                </div>

                <div className="grid grid-cols-5 gap-1">
                  {(
                    [
                      ['select', MousePointer, 'Select'],
                      ['move', Move, 'Mută'],
                      ['rotate', RotateCw, 'Rotește'],
                      ['connect', Link2, 'Conect'],
                      ['measure', Ruler, 'Măs.'],
                    ] as const
                  ).map(([toolId, Icon, label]) => (
                    <button
                      key={toolId}
                      type="button"
                      onClick={() => setActiveTool(toolId)}
                      className={`flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-lg border text-[10px] transition ${
                        activeTool === toolId
                          ? 'bg-blue-600/25 border-blue-500/40 text-blue-200'
                          : 'bg-[#15181d] border-neutral-800 text-neutral-400'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>

                {selectedCount > 0 && (
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={duplicateSelection}
                      className="flex items-center justify-center gap-1.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
                    >
                      <Files className="w-3.5 h-3.5" /> Duplică
                    </button>
                    <button
                      type="button"
                      onClick={deleteSelection}
                      className="flex items-center justify-center gap-1.5 py-2 rounded-lg bg-rose-950/40 border border-rose-500/30 text-rose-200 text-[11px]"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Șterge
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Proiect */}
            <div className="space-y-1.5 pt-2 border-t border-neutral-800">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400 px-1">
                Proiect
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
                >
                  <Upload className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span className="truncate">Import MPD/JSON</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setModalState({ open: true, tab: 'open' });
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
                >
                  <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Deschide / Save As</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await handleSave();
                    setMoreMenuOpen(false);
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
                >
                  <Save className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Salvează</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    exportProjectToJSON(toProjectData());
                    setMoreMenuOpen(false);
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
                >
                  <Download className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Export JSON</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void handleExportMpd();
                    setMoreMenuOpen(false);
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
                >
                  <Download className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Export .mpd</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setModalState({ open: true, tab: 'versions' });
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
                >
                  <History className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Istoric versiuni</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    newProject();
                    setMoreMenuOpen(false);
                  }}
                  className="flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-300 text-[11px]"
                >
                  <FilePlus className="w-3.5 h-3.5 shrink-0" />
                  <span>Proiect Nou</span>
                </button>
              </div>
            </div>

            {/* Info */}
            <div className="grid grid-cols-2 gap-1.5 pt-2 border-t border-neutral-800">
              <button
                type="button"
                onClick={() => {
                  setMoreMenuOpen(false);
                  setTutorialOpen(true);
                }}
                className="flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px]"
              >
                <HelpCircle className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span>Ghid rapid</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoreMenuOpen(false);
                  setChangelogOpen(true);
                }}
                className="flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg bg-[#15181d] border border-neutral-800 text-neutral-200 text-[11px] font-mono"
              >
                <span>v{APP_VERSION}</span>
              </button>
            </div>
          </div>
        </>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.mpd,.ldr"
        onChange={handleImport}
        className="hidden"
      />

      <ProjectModal
        open={modalState.open}
        initialTab={modalState.tab}
        onClose={() => setModalState((s) => ({ ...s, open: false }))}
      />
      <ChangelogModal open={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </>
  );
};
