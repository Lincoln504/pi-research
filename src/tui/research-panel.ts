/**
 * Research TUI Panel
 *
 * Side-by-side researcher column layout with progress tracking.
 * Adapted from the original design to work with the current browser-based
 * architecture using DuckDuckGo Lite (Playwright).
 */

import { type Component, visibleWidth, truncateToWidth, type TUI } from '@earendil-works/pi-tui';
import type { Theme, ResearchPanelState } from '../types/research-panel-types.ts';
import { getSteeringMessages } from '../orchestration/session-state.ts';
import {
  formatTokens,
  renderProgressPct,
  formatCost,
  _formatTokens,
  _renderProgressPct,
  _formatCost,
} from './research-panel-format.ts';
import { generateWaveFill } from './research-panel-wave.ts';

/**
 * Re-export types for convenience
 */
export type { Theme, SliceState, ResearchPanelState, ResearchProgress } from '../types/research-panel-types.ts';

/**
 * Re-export state management functions
 */
export {
  addSlice,
  removeSlice,
  activateSlice,
  updateSliceTokens,
  updateSliceStatus,
  completeSlice,
  reactivateSlice,
  clearCompletedResearchers,
  createInitialPanelState,
  flashSlice,
  clearAllFlashTimeouts,
} from './research-panel-state.ts';

/**
 * Re-export formatting utilities (internal test exports)
 */
export { _formatTokens, _renderProgressPct, _formatCost } from './research-panel-format.ts';

/**
 * Re-export color utilities
 */
export {
  derive256Gradient as _derive256Gradient,
  deriveRgbGradient as _deriveRgbGradient,
  rgbTo256 as _rgbTo256,
  indexToRgb as _indexToRgb,
  rgbToHsl as _rgbToHsl,
  hslToRgb as _hslToRgb,
  parseAnsiFgColor as _parseAnsiFgColor,
} from './research-panel-color-utils.ts';

/**
 * Center `display` inside a column of `w` terminal cells, measuring by DISPLAY
 * width (visibleWidth), not code units. String.padStart/padEnd count UTF-16 code
 * units, so a CJK/emoji label (2 cells per glyph, and 2 code units per emoji)
 * produced rows whose visible width disagreed with the border rows — the box
 * edges no longer lined up. Exported for tests as _centerPadToWidth.
 */
function centerPadToWidth(display: string, w: number): string {
  const pad = Math.max(0, w - visibleWidth(display));
  const left = Math.floor(pad / 2);
  return ' '.repeat(left) + display + ' '.repeat(pad - left);
}

export { centerPadToWidth as _centerPadToWidth };

function renderPanelBlock(
  state: ResearchPanelState,
  theme: Theme,
  width: number,
): string[] {
  const rightInner = Math.max(1, width - 2);
  const numRows = 4;

  const sliceIds = Array.from(state.slices.keys()).filter(id => {
    const s = state.slices.get(id);
    if (!s || s.queued) return false;
    return true;
  });

  // Stable sort: Planning/Coordinator first, Researchers numerically, Eval last
  sliceIds.sort((a, b) => {
    const sa = state.slices.get(a)!;
    const sb = state.slices.get(b)!;
    const la = sa.label.toLowerCase();
    const lb = sb.label.toLowerCase();

    // Priority 1: Coordinator — key off the stable slice id, NOT a label substring.
    // In quick mode the slice id is the query-derived label, and a researcher's specialist
    // label can contain "plan"/"coord" (e.g. "Urban Planning Specialist"); matching the
    // label text would wrongly sort such a column into the coordinator's leading slot.
    const isPlanA = a === 'coord';
    const isPlanB = b === 'coord';
    if (isPlanA && !isPlanB) return -1;
    if (!isPlanA && isPlanB) return 1;

    // Priority 3: Eval (Last) — key off the stable slice id, not the label text, so a
    // quick-mode run whose query is literally "eval" isn't sorted/rendered as the eval box.
    const isEvalA = a === 'eval';
    const isEvalB = b === 'eval';
    if (isEvalA && !isEvalB) return 1;
    if (!isEvalA && isEvalB) return -1;

    // Priority 2: Numerical researchers
    const numA = parseInt(la, 10);
    const numB = parseInt(lb, 10);
    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
    if (!isNaN(numA)) return -1;
    if (!isNaN(numB)) return 1;

    return la.localeCompare(lb);
  });

  const numSlices = sliceIds.length;
  const visibleSliceIds = sliceIds;
  const numVisible = numSlices;
  const totalCols = numVisible;
  const showIndicator = false;
  const hiddenCount = 0;

  // Calculate column widths for the right section
  const dividers = totalCols - 1;
  const contentTotal = Math.max(0, rightInner - dividers);
  const colBase = Math.floor(contentTotal / totalCols);
  const extra = contentTotal % totalCols;
  const colW = (i: number) => Math.max(0, colBase + (i < extra ? 1 : 0));

  // Build right box raw parts
  const rightRawRows: string[][] = Array.from({ length: numRows }, () => []);
  const rightColors: Array<Array<'success' | 'error' | 'muted' | 'text' | 'accent'>> = Array.from({ length: numRows }, () => []);

  if (numVisible === 0) {
    const w = Math.max(1, rightInner);
    rightRawRows[0]!.push('─'.repeat(w) + '┐');
    rightRawRows[1]!.push(' '.repeat(w) + '│');
    rightRawRows[2]!.push(' '.repeat(w) + '│');
    rightRawRows[3]!.push('─'.repeat(w) + '┘');
    for(let i=0; i<numRows; i++) rightColors[i]!.push('accent');
  } else {
    for (let i = 0; i < totalCols; i++) {
      const sliceId = showIndicator && i === 0 ? null : (showIndicator ? visibleSliceIds[i - 1] : visibleSliceIds[i]);
      const slice = sliceId ? state.slices.get(sliceId) : null;
      const w = colW(i);
      const isLast = i === totalCols - 1;

      const isIndicator = showIndicator && i === 0;
      const labelStr = slice ? slice.label : `+${hiddenCount}`;
      // Key the decorative eval box off the stable slice id, not label text (a quick-mode
      // query literally "eval" would otherwise render as the evaluator's box).
      const isEval = sliceId === 'eval';

      // Determine right border character based on if next column is eval
      const nextSliceId = i + 1 < totalCols ? (showIndicator && i + 1 === 0 ? null : (showIndicator ? visibleSliceIds[i] : visibleSliceIds[i + 1])) : null;
      const nextIsEval = nextSliceId === 'eval';

      // Top Border with Label — all sizing by DISPLAY width. labelStr can be the
      // quick-mode query (CJK/emoji): measuring with .length (code units) made the
      // border row wider/narrower than the body rows, breaking box alignment.
      const labelPadding = 2; // Spaces around label
      const labelWidth = visibleWidth(labelStr);
      const totalLabelWidth = labelWidth + labelPadding;

      let topPart;
      if (isEval) {
        // Eval box: box-drawing dashes (─) at edges, en dashes (–) in middle
        if (w >= 2) {
          topPart = '─' + '-'.repeat(Math.max(0, w - 2)) + '─';
        } else {
          topPart = '─'.repeat(w);
        }
      } else if (w >= totalLabelWidth) {
        const sideWidth = w - totalLabelWidth;
        const leftPad = Math.floor(sideWidth / 2);
        const rightPad = sideWidth - leftPad;
        topPart = '─'.repeat(leftPad) + ' ' + labelStr + ' ' + '─'.repeat(rightPad);
      } else if (w >= 1 && labelStr.length > 0) {
        // Tight space: show as much of the label as fits. truncateToWidth cuts at
        // grapheme boundaries (never emits a lone surrogate, unlike the previous
        // labelStr[0].slice(0, w)), and the '─' fill is sized by remaining CELLS
        // (a single CJK first char occupies 2 cells, so padEnd-by-length overflowed).
        const clipped = truncateToWidth(labelStr, w, '');
        topPart = clipped + '─'.repeat(Math.max(0, w - visibleWidth(clipped)));
      } else {
        topPart = '─'.repeat(w);
      }

      const topRightCorner = isEval ? '╮' : (nextIsEval ? '╭' : (isLast ? '┐' : '┬'));
      rightRawRows[0]!.push(topPart + topRightCorner);
      rightColors[0]!.push('accent');

      // Token Row (row 1)
      let tokenStr: string;
      if (isEval) {
        // Eval label display: ╷ eval ╷ or ╷ status ╷ with decorative borders
        const innerWidth = Math.max(0, w - 2);
        // Prioritize status if it exists, otherwise use 'eval'
        const evalLabel = slice?.status || 'eval';
        const labelDisplay = truncateToWidth(evalLabel, innerWidth);
        const padding = innerWidth - visibleWidth(labelDisplay);
        const leftPad = Math.floor(padding / 2);
        const rightPad = padding - leftPad;
        tokenStr = '╷' + ' '.repeat(leftPad) + labelDisplay + ' '.repeat(rightPad) + '╷';
      } else if (isIndicator) {
        tokenStr = centerPadToWidth('...', w);
      } else {
        // Identify the coordinator column by its stable slice id, not a label substring:
        // "planning"/"complexity" in the (possibly query-derived, in quick mode) label would
        // false-positive and blank out a real column's tokens/cost/status.
        const isPlanning = sliceId === 'coord';
        const tokens = slice?.tokens || 0;
        let raw = '';

        // Status ALWAYS shows (incl. the coordinator's round-1 search count "N results" and
        // planning status) — it must NOT be gated by isPlanning. Only the token-count FALLBACK
        // is suppressed for the coordinator column (it shows status/wave, not a token tally).
        // Regression guard: keying isPlanning off sliceId==='coord' (0a9da110) had wrongly
        // pulled the status branch under !isPlanning too, blanking the coordinator's live
        // search count.
        if (slice?.completed && slice?.failed) {
            // Persistent terminal marker — NOT gated on !completed like the status branch,
            // so a failed researcher stays visibly failed instead of muted-like-a-success.
            raw = 'failed';
        } else if (slice?.status && !slice.completed && !slice.queued) {
            raw = slice.status;
        } else if (!isPlanning && tokens > 0) {
            raw = formatTokens(tokens);
        }

        // Center by display width (padStart/padEnd count code units and misalign
        // the box for wide/astral chars — e.g. a CJK status or query fragment).
        tokenStr = centerPadToWidth(truncateToWidth(raw, w), w);
      }

      const rightWall12 = isEval ? '┊' : (nextIsEval ? '┊' : '│');
      rightRawRows[1]!.push(tokenStr + rightWall12);
      const f1 = slice?.flash === 'green' ? 'success' : slice?.flash === 'red' ? 'error' : null;
      rightColors[1]!.push(f1 || (slice?.failed ? 'error' : slice?.completed ? 'muted' : 'text'));

      // Cost Row (row 2)
      let costStr: string;
      if (isEval) {
        // Eval cost row: ╵ (empty space) or ╵ cost ╵ with decorative borders
        const innerWidth = Math.max(0, w - 2);
        const cost = slice?.cost || 0;
        const raw = cost === 0 ? '' : formatCost(cost);
        const labelDisplay = truncateToWidth(raw, innerWidth);
        const padding = innerWidth - visibleWidth(labelDisplay);
        const leftPad = Math.floor(padding / 2);
        const rightPad = padding - leftPad;
        costStr = '╵' + ' '.repeat(leftPad) + labelDisplay + ' '.repeat(rightPad) + '╵';
      } else if (isIndicator) {
        costStr = centerPadToWidth(truncateToWidth('...', w), w);
      } else {
        const isPlanning = sliceId === 'coord'; // coordinator column shows no per-column cost (see token row)
        const cost = slice?.cost || 0;
        const raw = (isPlanning || cost === 0) ? '' : formatCost(cost);
        costStr = centerPadToWidth(truncateToWidth(raw, w), w);
      }
      rightRawRows[2]!.push(costStr + rightWall12);
      const f2 = slice?.flash === 'green' ? 'success' : slice?.flash === 'red' ? 'error' : null;
      rightColors[2]!.push(f2 || (slice?.failed ? 'error' : slice?.completed ? 'muted' : 'text'));

      // Bottom Border
      let bottomContent;
      if (isEval) {
        // Eval box: box-drawing dashes (─) at edges, en dashes (–) in middle
        if (w >= 2) {
          bottomContent = '─' + '-'.repeat(Math.max(0, w - 2)) + '─';
        } else {
          bottomContent = '─'.repeat(w);
        }
      } else {
        bottomContent = '─'.repeat(w);
      }
      const bottomRightCorner = isEval ? '╯' : (nextIsEval ? '╰' : (isLast ? '┘' : '┴'));
      rightRawRows[3]!.push(bottomContent + bottomRightCorner);
      rightColors[3]!.push('accent');
    }
  }

  // Final Assembly
  const blockResult: string[] = [];
  const firstSliceId = visibleSliceIds[0];
  const startsWithEval = firstSliceId === 'eval';

  const leftChars = startsWithEval ? ['╭', '┊', '┊', '╰'] : ['┌', '│', '│', '└'];

  for (let rowIdx = 0; rowIdx < 4; rowIdx++) {
    let line = theme.fg('accent', leftChars[rowIdx]!);

    const rightRowParts = rightRawRows[rowIdx]!;
    const rightRowColors = rightColors[rowIdx]!;

    for (let colIdx = 0; colIdx < rightRowParts.length; colIdx++) {
      const part = rightRowParts[colIdx]!;
      const content = part.slice(0, -1);
      const wall = part.slice(-1);

      if (rowIdx === 0 || rowIdx === 3) {
        // Top and bottom borders: all accent color
        line += theme.fg('accent', content);
      } else {
        // Body rows (1-2)
        const color = rightRowColors[colIdx]!;
        const firstChar = content[0];
        const lastChar = content[content.length - 1];

        // Check if this is an eval decorative box (╷...╷ or ╵...╵)
        if (content.length >= 2 && ((firstChar === '╷' && lastChar === '╷') || (firstChar === '╵' && lastChar === '╵'))) {
          // Eval box: render decorative chars as accent, inner content as text
          line += theme.fg('accent', firstChar as string);
          line += theme.fg(color, content.slice(1, -1));
          line += theme.fg('accent', lastChar as string);
        } else {
          line += theme.fg(color, content);
        }
      }

      // Walls: accent color
      line += theme.fg('accent', wall);
    }
    blockResult.push(line);
  }
  return blockResult;
}

/**
 * Create master research panel component for a Pi session.
 * Renders ALL active research runs in that session into a single widget.
 */
export function createMasterResearchPanel(
  piSessionId: string,
  getActivePanelsFn?: (piSessionId: string) => ResearchPanelState[]
): (tui: TUI, theme: Theme) => Component {
  const getPanels = getActivePanelsFn;

  return (_tui: TUI, theme: Theme) => {
    const component: Component = {
      render(width: number): string[] {
        // Safety guard for extremely narrow terminals
        if (width < 4) return [];

        const panels: ResearchPanelState[] = getPanels ? getPanels(piSessionId) : [];

        // NOTE: render() runs on every frame (30 FPS during the wave animation).
        // It must stay pure and allocation-light — NO logging here. A previous
        // logger.debug() on this path issued a synchronous appendFileSync per
        // frame, which (with DEBUG enabled) blocked the event loop and made the
        // wave animation slow and jumpy. Diagnostics belong on state-change
        // paths, not the render hot path.
        if (panels.length === 0) return [];

        const allLines: string[] = [];
        for (let i = 0; i < panels.length; i++) {
          const panel = panels[i]!;

          // Header line for each block (fixed width, rounded corners)
          const pctStr = renderProgressPct(panel.progress);
          const label = panel.title ?? 'Research';
          let headerText: string;
          if (pctStr) {
            headerText = ` ${label}: ${pctStr}`;
          } else {
            headerText = ` ${label}`;
          }

          const maxWidth = Math.max(20, width - 4);
          if (visibleWidth(headerText) > maxWidth) {
            if (pctStr) {
              const remainingLen = maxWidth - ` ${label}: ${pctStr} `.length;
              if (remainingLen > 6) {
                headerText = ` ${label}: ${pctStr} ..`;
              } else {
                headerText = ` ${label}: ${pctStr}`;
              }
            } else {
              const remainingLen = maxWidth - ` ${label} `.length;
              if (remainingLen > 6) {
                headerText = ` ${label} ..`;
              } else {
                headerText = ` ${label}`;
              }
            }
          }

          // Render header: ─╴ text ╶╮ (half-endpoint chars give breathing room around text)
          // During active search the right side becomes a wave: ─╴ text ╶╼──────
          const leftDecor = theme.fg('accent', '─╴');
          const rightDecor = theme.fg('accent', ' ╶╮');

          let headerLine = leftDecor + theme.fg('muted', headerText);

          if (panel.isSearching) {
            headerLine += ' '; // space between header text and wave
            const currentWidth = visibleWidth(headerLine);
            const targetWidth = Math.max(0, width - 1);
            const available = Math.max(0, targetWidth - currentWidth);

            if (available > 0 && panel.waveFrame !== undefined) {
              const waveResult = generateWaveFill(theme, panel.waveFrame, panel.waveColors, available);
              panel.waveColors = waveResult.updatedColors;
              headerLine += waveResult.fill;
            } else if (available > 0) {
              // Fallback: fill with ─ before animation starts
              headerLine += theme.fg('accent', '─'.repeat(available));
            }
          } else {
            headerLine += rightDecor;
          }

          allLines.push(headerLine);

          const blockLines = renderPanelBlock(panel, theme, width);
          allLines.push(...blockLines);
        }

        // Render steering messages once at the bottom (not duplicated under each panel)
        const allSteering = getSteeringMessages(piSessionId);
        const isSteeringAcceptable = panels.some(p => p.steeringAcceptable === true);

        if (allSteering.length > 0) {
          // Messages exist (queued or active) — show them regardless of phase.
          // Queued messages persist through eval/coordinator phases so the user
          // can see what's waiting to be consumed at the next round boundary.
          const maxSteeringLines = 3;
          const visibleSteering = allSteering.slice(-maxSteeringLines);
          if (allSteering.length > maxSteeringLines) {
            const hiddenCount = allSteering.length - maxSteeringLines;
            allLines.push(theme.fg('dim', ` ... and ${hiddenCount} older steering message(s) hidden`));
          }
          for (const msg of visibleSteering) {
            const prefix = msg.status === 'queued' ? ' QUEUED RESEARCH STEERING: ' : ' RESEARCH STEERING: ';
            const display = truncateToWidth(`${prefix}${msg.text}`, width);
            // Use 'warning' style for queued (amber/yellow), 'muted' for active
            const color = msg.status === 'queued' ? 'warning' : 'muted';
            allLines.push(theme.fg(color, display));
          }
        } else if (isSteeringAcceptable) {
          // No messages yet but steering is acceptable — show the "available" hint
          allLines.push(theme.fg('muted', ' available for research steering'));
        }
        // When steering is not acceptable and there are no messages: show nothing.

        if (panels.length > 0) {
          // Hint line: show pop steering hint whenever there are queued (poppable) messages
          const hasQueued = allSteering.some(m => m.status === 'queued');
          const hint = hasQueued ? ' esc cancel research | alt+p pop steering' : ' esc to cancel research';
          allLines.push(theme.fg('muted', hint));
        }

        return allLines.map(line => {
          const w = visibleWidth(line);
          if (w > width) {
            return truncateToWidth(line, Math.max(1, width));
          }
          return line;
        });
      },
      invalidate(): void {
        // Stateless widget: render() rebuilds every line from the run snapshot, so
        // there is nothing cached to invalidate. pi does not set `parent` on a
        // widget component (only layout boxes have one), so the old parent hop was
        // a no-op; a theme change is picked up because the widget is re-registered.
      }
    };
    return component;
  };
}
