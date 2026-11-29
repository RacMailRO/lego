import { beforeEach, describe, expect, it } from 'vitest';
import { computeFittedCameraDistance } from '../components/viewport/cameraMath';
import { useStudioStore } from './useStudioStore';

describe('computeFittedCameraDistance', () => {
  it('keeps base distance on landscape and square viewports', () => {
    expect(computeFittedCameraDistance(10, 1.6, 1.8)).toBeCloseTo(18);
    expect(computeFittedCameraDistance(10, 1.0, 1.8)).toBeCloseTo(18);
  });

  it('scales camera distance inversely by aspect on portrait viewports', () => {
    const d = computeFittedCameraDistance(10, 0.46, 1.8);
    expect(d).toBeCloseTo(18 / 0.46, 4);
  });

  it('clamps ultra-narrow portrait aspect at 0.42', () => {
    const d = computeFittedCameraDistance(10, 0.2, 1.8);
    expect(d).toBeCloseTo(18 / 0.42, 4);
  });

  it('falls back to base distance when aspect is invalid', () => {
    expect(computeFittedCameraDistance(10, 0, 1.8)).toBeCloseTo(18);
    expect(computeFittedCameraDistance(10, Number.NaN, 1.8)).toBeCloseTo(18);
  });
});

describe('useStudioStore responsive sidebar and maximize state', () => {
  beforeEach(() => {
    useStudioStore.setState({
      leftSidebarOpen: true,
      rightSidebarOpen: true,
      viewportMaximized: false,
      leftSidebarTab: 'all',
      _preMaximizeSidebars: null,
      problemsPanelOpen: false,
    });
  });

  it('toggles left and right sidebars independently on desktop', () => {
    const store = useStudioStore.getState();

    store.toggleLeftSidebar(false);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(false);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(true);

    store.toggleRightSidebar(false);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(false);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(false);

    store.toggleLeftSidebar(false);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(true);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(false);
  });

  it('keeps overlay drawers mutually exclusive on mobile/tablet', () => {
    useStudioStore.setState({ leftSidebarOpen: false, rightSidebarOpen: false });
    const store = useStudioStore.getState();

    store.setLeftSidebarOpen(true, true);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(true);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(false);

    store.setRightSidebarOpen(true, true);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(false);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(true);
  });

  it('opens left sidebar with requested tab and clears maximized viewport', () => {
    useStudioStore.setState({
      leftSidebarOpen: false,
      rightSidebarOpen: true,
      viewportMaximized: true,
      leftSidebarTab: 'all',
    });

    useStudioStore.getState().openLeftSidebarWithTab('models', true);
    const next = useStudioStore.getState();
    expect(next.leftSidebarTab).toBe('models');
    expect(next.leftSidebarOpen).toBe(true);
    expect(next.rightSidebarOpen).toBe(false);
    expect(next.viewportMaximized).toBe(false);
  });

  it('maximizes viewport and restores desktop sidebars or keeps overlay drawers closed', () => {
    useStudioStore.setState({
      leftSidebarOpen: true,
      rightSidebarOpen: false,
      viewportMaximized: false,
    });

    // Maximize hides both sidebars
    useStudioStore.getState().setViewportMaximized(true);
    expect(useStudioStore.getState().viewportMaximized).toBe(true);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(false);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(false);

    // Unmaximize on desktop restores previous sidebar state
    useStudioStore.getState().setViewportMaximized(false, false);
    expect(useStudioStore.getState().viewportMaximized).toBe(false);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(true);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(false);

    // Unmaximize on overlay keeps both drawers closed so viewport stays spacious
    useStudioStore.getState().setViewportMaximized(true);
    useStudioStore.getState().setViewportMaximized(false, true);
    expect(useStudioStore.getState().viewportMaximized).toBe(false);
    expect(useStudioStore.getState().leftSidebarOpen).toBe(false);
    expect(useStudioStore.getState().rightSidebarOpen).toBe(false);
  });

  it('opens right sidebar and exits maximized mode when Problems panel opens', () => {
    useStudioStore.setState({
      leftSidebarOpen: false,
      rightSidebarOpen: false,
      viewportMaximized: true,
      problemsPanelOpen: false,
    });

    useStudioStore.getState().setProblemsPanelOpen(true);
    const next = useStudioStore.getState();
    expect(next.problemsPanelOpen).toBe(true);
    expect(next.rightSidebarOpen).toBe(true);
    expect(next.viewportMaximized).toBe(false);
  });
});
