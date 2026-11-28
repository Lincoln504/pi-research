/**
 * Research TUI Manager
 *
 * Manages TUI interactions for research sessions:
 * - Master widget creation and updates
 * - Session panel management
 * - Terminal input handling for cancellation
 * - Debounced refresh coordination
 */

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Component, TUI } from '@earendil-works/pi-tui';
import { logger } from '../logger.ts';
import type { Theme } from '../types/research-panel-types.ts';
import {
  createMasterResearchPanel,
  createInitialPanelState,
  clearAllFlashTimeouts,
} from './research-panel.ts';
import {
  registerSessionPanel,
  registerMasterUpdate,
  registerMasterRemove,
  refreshAllSessions,
  flushMasterNow,
  onSessionOrderChange,
  getPiActivePanels,
  normalizeSessionId,
} from '../orchestration/session-state.ts';
import { initGlobalTuiController, isInteractiveTuiActive } from './tui-controller.ts';
import type { ResearchPanelState } from './research-panel.ts';

export interface TuiContext {
  piSessionId: string;
  researchId: string;
  query: string;
  modelId: string;
}

export interface TuiDependencies {
  ctx: ExtensionContext;
}

export interface TuiManager {
  panelState: ResearchPanelState;
  masterWidgetId: string;
  unsubOrder: (() => void) | null;
  debouncedRefresh: () => void;
  /**
   * Render the panel immediately, bypassing the debounce. Used by the wave
   * animation pulse so frames are not swallowed by the 100ms state-refresh
   * debounce; pi-tui's own 16ms throttle + diff caps and smooths the output.
   */
  renderImmediate: () => void;
  initializePanel: () => void;
  dispose: () => void;
}

/**
 * Create a TUI manager for a research session
 */
export function createResearchTuiManager(
  tuiCtx: TuiContext,
  deps: TuiDependencies
): TuiManager {
  const {
    piSessionId: rawPiSessionId,
    researchId,
    query,
    modelId,
  } = tuiCtx;
  
  const piSessionId = normalizeSessionId(rawPiSessionId);
  const { ctx } = deps;
  
  const masterWidgetId = `pi-research-master-${piSessionId}`;
  const panelState = createInitialPanelState(piSessionId, researchId, query, modelId);
  logger.debug(`[tui-manager] Creating manager for session ${piSessionId}, research ${researchId}`);
  
  // Ensure the global TUI controller is initialized (handles cancellation and protocol leaks)
  // Only in TUI mode with UI available
  if (ctx.mode === 'tui' && ctx.hasUI) {
    initGlobalTuiController(ctx.ui, piSessionId);
  }

  let unsubOrder: (() => void) | null = null;
  let refreshTimeout: NodeJS.Timeout | null = null;
  let refreshScheduled = false;

  // Register the panel state
  registerSessionPanel(piSessionId, researchId, panelState, ctx.cwd);

  /**
   * Debounced refresh to avoid excessive UI updates
   */
  const debouncedRefresh = () => {
    // Only refresh if in TUI mode
    if (ctx.mode !== 'tui') return;

    if (refreshScheduled) return;

    // Do not schedule background refreshes if a foreground interactive menu is active.
    // This prevents background processing from stealing focus or fighting with the 
    // interactive TUI's own rendering loop.
    if (isInteractiveTuiActive()) return;

    refreshScheduled = true;
    
    refreshTimeout = setTimeout(() => {
      refreshScheduled = false;
      refreshAllSessions(piSessionId);
    }, 16); // 16ms coalescing window for low-frequency state changes (tokens,
            // status, slices). Animation frames do NOT use this path — they go
            // through renderImmediate() so they are never swallowed by the
            // downstream 100ms refreshAllSessions debounce.
  };

  // The widget is registered ONCE and repainted in place. pi's setExtensionWidget()
  // disposes the existing component, re-runs the factory, rebuilds the container and
  // re-lays out on every call, so the old re-register-per-frame path allocated and
  // disposed a component tree 30 times a second during the wave animation. The
  // component's render() reads the live panel snapshot, so requestRender() is enough.
  let masterComponent: Component | null = null;
  let masterTui: TUI | null = null;

  /**
   * Initialize the master widget (registers it once; later paints reuse it)
   */
  const initializePanel = () => {
    // Only initialize if in TUI mode and UI is available
    if (ctx.mode !== 'tui' || !ctx.hasUI) return;

    // Do not initialize background widgets if a foreground interactive menu is active
    if (isInteractiveTuiActive()) return;

    const masterPanelCreator = createMasterResearchPanel(piSessionId, () => {
      // Get active panels lazily to avoid circular dependencies
      return getActivePanelsForSession(piSessionId);
    });

    ctx.ui.setWidget(masterWidgetId, (tui: TUI, theme: Theme) => {
      masterTui = tui;
      masterComponent = masterPanelCreator(tui, theme);
      return masterComponent;
    }, { placement: 'aboveEditor' });
  };

  // Register master update function: repaint the registered widget in place.
  // Calling refreshAllSessions() here would cause an infinite loop:
  //   debouncedRefresh → refreshAllSessions → masterUpdate → refreshAllSessions → …
  registerMasterUpdate(piSessionId, () => {
    // Only update if in TUI mode and UI is available
    if (ctx.mode !== 'tui' || !ctx.hasUI) return;

    // Do not update background widgets if a foreground interactive menu is active!
    // This prevents the background research widget from fighting with the settings menu,
    // which causes the terminal cursor to jump and "spam" duplicates down the screen.
    if (isInteractiveTuiActive()) return;

    if (!masterComponent || !masterTui) {
      initializePanel();
      return;
    }
    masterComponent.invalidate();
    masterTui.requestRender();
  });

  // Register the remover so a foreground menu can fully hide the live panel.
  // setWidget(key, undefined) removes the widget and forces a clean re-layout
  // (renderWidgets()), which both frees the screen for the menu and clears any
  // rows the panel occupied — preventing ghost/stacked panels on close.
  registerMasterRemove(piSessionId, () => {
    if (ctx.mode !== 'tui' || !ctx.hasUI) return;
    // pi disposes the component it holds; drop our references so the next update
    // registers a fresh one instead of invalidating a detached tree.
    masterComponent = null;
    masterTui = null;
    (ctx.ui as unknown as { setWidget: (k: string, c?: unknown) => void }).setWidget(masterWidgetId, undefined);
  });

  // Subscribe to session order changes
  unsubOrder = onSessionOrderChange(piSessionId, () => refreshAllSessions(piSessionId));

  /**
   * Dispose of TUI resources
   */
  const dispose = () => {
    // Scope the clear to THIS run — clearing by piSessionId would cancel the flash
    // timers of any concurrent sibling run sharing the session.
    clearAllFlashTimeouts(researchId);

    if (refreshTimeout) {
      clearTimeout(refreshTimeout);
      refreshTimeout = null;
    }
    
    if (unsubOrder) {
      unsubOrder();
      unsubOrder = null;
    }
  };

  /**
   * Immediate (non-debounced) render for animation frames.
   * Honors the same TUI-mode guard as debouncedRefresh; the foreground-menu
   * guard lives inside masterUpdate (flushMasterNow → masterUpdate).
   */
  const renderImmediate = () => {
    if (ctx.mode !== 'tui') return;
    flushMasterNow(piSessionId);
  };

  return {
    panelState,
    masterWidgetId,
    unsubOrder,
    debouncedRefresh,
    renderImmediate,
    initializePanel,
    dispose,
  };
}

/**
 * Get active panels for a session
 * Helper function to avoid circular dependencies
 */
function getActivePanelsForSession(piSessionId: string) {
  return getPiActivePanels(piSessionId);
}

/**
 * Hide the working indicator during research
 */
export function hideWorkingIndicator(ctx: ExtensionContext): void {
  const tuiUI = ctx.ui as { setWorkingVisible?: (visible: boolean) => void };
  if (typeof tuiUI?.setWorkingVisible === 'function') {
    tuiUI.setWorkingVisible(false);
  }
}

/**
 * Show the working indicator (typically on cleanup)
 */
export function showWorkingIndicator(ctx: ExtensionContext): void {
  const tuiUI = ctx.ui as { setWorkingVisible?: (visible: boolean) => void };
  if (typeof tuiUI?.setWorkingVisible === 'function') {
    tuiUI.setWorkingVisible(true);
  }
}