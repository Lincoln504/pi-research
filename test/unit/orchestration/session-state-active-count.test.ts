/**
 * getActiveSessionCount must see HEADLESS runs.
 *
 * It used to sum `order`, the panel stacking list that only
 * registerSessionPanel (the TUI path) populates. In a headless/SDK run the
 * count was therefore 0, and every consumer in src/index.ts treated the run as
 * inactive: the input hook stopped capturing steering and the system prompt
 * stopped injecting it. `aborts` is registered by every run, so it is the
 * correct source of truth.
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  endResearchSession,
  getActiveSessionCount,
  registerSessionAbort,
  resetAllPiSessions,
} from '../../../src/orchestration/session-state.ts';

describe('getActiveSessionCount', () => {
  afterEach(() => resetAllPiSessions());

  it('counts a headless run that never registers a TUI panel', () => {
    registerSessionAbort('s1', 'r1', new AbortController());

    expect(getActiveSessionCount()).toBe(1);

    endResearchSession('s1', 'r1');
    expect(getActiveSessionCount()).toBe(0);
  });

  it('counts runs across sessions and ignores duplicate registration', () => {
    registerSessionAbort('s1', 'r1', new AbortController());
    registerSessionAbort('s1', 'r2', new AbortController());
    registerSessionAbort('s2', 'r3', new AbortController());
    registerSessionAbort('s2', 'r3', new AbortController());

    expect(getActiveSessionCount()).toBe(3);
  });
});
