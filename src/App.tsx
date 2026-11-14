import { useEffect } from 'react';
import { TopToolbar } from './components/layout/TopToolbar';
import { PartsSidebar } from './components/layout/PartsSidebar';
import { InspectorPanel } from './components/layout/InspectorPanel';
import { StatusBar } from './components/layout/StatusBar';
import { Viewport3D } from './components/viewport/Viewport3D';
import { useStudioStore } from './store/useStudioStore';
import { saveProjectToDB } from './storage/projectStorage';
import { runThumbnailProbe } from './geometry/thumbnailExporter';

if (import.meta.env.DEV) {
  (window as any).__runThumbnailProbe = runThumbnailProbe;
}

export function App() {
  useEffect(() => {
    if (import.meta.env.DEV && window.location.search.includes('probe=1')) {
      runThumbnailProbe().then((res) => {
        console.log('THUMBNAIL_PROBE_RESULT:', JSON.stringify(res));
      });
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      ) {
        return;
      }

      const state = useStudioStore.getState();
      const ctrl = e.ctrlKey || e.metaKey;

      if (ctrl && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        state.undo();
        return;
      }
      if ((ctrl && e.key.toLowerCase() === 'y') || (ctrl && e.shiftKey && e.key.toLowerCase() === 'z')) {
        e.preventDefault();
        state.redo();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        await saveProjectToDB(state.toProjectData(), 'Salvare manuală');
        state.markSaved();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        state.copySelection();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        state.pasteClipboard();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        state.duplicateSelection();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'g' && !e.shiftKey) {
        e.preventDefault();
        state.groupSelection();
        return;
      }
      if (ctrl && e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        state.ungroupSelection();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        state.deleteSelection();
        return;
      }
      if (e.key === 'Escape') {
        state.clearSelection();
        state.clearMeasurePoints();
        return;
      }
      if (!ctrl && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        if (e.altKey) state.showAllParts();
        else state.hideSelectedParts();
        return;
      }

      // Single-key tool shortcuts
      switch (e.key.toLowerCase()) {
        case 'v':
          state.setActiveTool('select');
          break;
        case 'g':
          state.setActiveTool('move');
          break;
        case 'r':
          state.setActiveTool('rotate');
          break;
        case 'm':
          state.setActiveTool('measure');
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Autosave every 30s if project has unsaved changes
  useEffect(() => {
    const interval = setInterval(async () => {
      const state = useStudioStore.getState();
      if (state.isDirty && state.parts.length > 0) {
        await saveProjectToDB(state.toProjectData(), 'Autosave');
        state.markSaved();
      }
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="w-screen h-screen flex flex-col bg-[#15181d] text-neutral-200 overflow-hidden">
      <TopToolbar />
      <main className="flex-1 flex min-h-0 overflow-hidden">
        <PartsSidebar />
        <div className="flex-1 min-w-0 h-full">
          <Viewport3D />
        </div>
        <InspectorPanel />
      </main>
      <StatusBar />
    </div>
  );
}

export default App;
