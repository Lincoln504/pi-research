/**
 * Unit tests for the unified LLM usage accounting helper.
 *
 * recordLlmUsage is the single primitive every billed LLM call routes through so the
 * run-scoped metrics registry (the source of truth the tool layer reports) and the live
 * observer stay in lock-step. These tests pin: (1) tokens+cost land in the ACTIVE run
 * registry with the given component label, (2) the observer is notified once per call,
 * (3) repeated calls accumulate (per-turn emission, not cumulative), (4) zero/absent
 * usage is a no-op.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  recordLlmUsage,
  runWithUsageAttribution,
  createUsageAccumulator,
} from '../../../src/utils/llm-usage';
import { MetricsRegistry, runWithRunRegistry } from '../../../src/utils/metrics';
import { sumCounter } from '../../../src/utils/metrics-summary';

const model = { id: 'test/model' } as any;
// Provide an explicit cost so extractUsage never needs the pi-ai cost table.
const usage = { input: 100, output: 50, totalTokens: 150, cost: { total: 0.03 } };

describe('recordLlmUsage', () => {
  it('records tokens+cost into the active run registry and notifies the observer', async () => {
    const observer = { onTokensConsumed: vi.fn() };
    const reg = new MetricsRegistry();
    await runWithRunRegistry(reg, async () => {
      const out = recordLlmUsage(model, usage, { component: 'coordinator', complexity: 2, observer });
      expect(out).toEqual({ tokens: 150, cost: 0.03 });
    });
    const counters = reg.getSnapshot().counters;
    expect(sumCounter(counters, 'llm_tokens_total')).toBe(150);
    expect(sumCounter(counters, 'llm_cost_total')).toBeCloseTo(0.03, 6);
    // Component label is applied so metrics-summary can attribute spend.
    expect(Object.keys(counters).some((k) => k.includes('component="coordinator"'))).toBe(true);
    expect(observer.onTokensConsumed).toHaveBeenCalledTimes(1);
    expect(observer.onTokensConsumed).toHaveBeenCalledWith(150, 0.03);
  });

  it('accumulates across calls (per-turn emission is summed, not treated as cumulative)', async () => {
    const observer = { onTokensConsumed: vi.fn() };
    const reg = new MetricsRegistry();
    await runWithRunRegistry(reg, async () => {
      recordLlmUsage(model, usage, { component: 'researcher', observer });
      recordLlmUsage(model, usage, { component: 'researcher', observer });
    });
    expect(sumCounter(reg.getSnapshot().counters, 'llm_tokens_total')).toBe(300);
    expect(observer.onTokensConsumed).toHaveBeenCalledTimes(2);
  });

  it('is a no-op for zero or absent usage', async () => {
    const observer = { onTokensConsumed: vi.fn() };
    const reg = new MetricsRegistry();
    await runWithRunRegistry(reg, async () => {
      expect(recordLlmUsage(model, null, { component: 'coordinator', observer })).toEqual({ tokens: 0, cost: 0 });
      recordLlmUsage(model, { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } }, { component: 'coordinator', observer });
    });
    expect(sumCounter(reg.getSnapshot().counters, 'llm_tokens_total')).toBe(0);
    expect(observer.onTokensConsumed).not.toHaveBeenCalled();
  });

  it('works with no observer (headless) — records to metrics only', async () => {
    const reg = new MetricsRegistry();
    await runWithRunRegistry(reg, async () => {
      recordLlmUsage(model, usage, { component: 'evaluator' });
    });
    expect(sumCounter(reg.getSnapshot().counters, 'llm_tokens_total')).toBe(150);
  });

  describe('prompt-cache token counters', () => {
    // llm_cache_read/write_tokens_total are the ONLY signal that prompt caching is
    // working; a caching regression (volatile text pushed ahead of stable text)
    // shows up as cache_read pinned at 0 while cache_write climbs.

    it('records cacheRead and cacheWrite alongside the plain token counter when the provider reports them', async () => {
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(model, { input: 20, output: 50, cacheRead: 4000, cacheWrite: 800, totalTokens: 4870, cost: { total: 0.01 } }, { component: 'researcher' });
      });
      const counters = reg.getSnapshot().counters;
      expect(sumCounter(counters, 'llm_cache_read_tokens_total')).toBe(4000);
      expect(sumCounter(counters, 'llm_cache_write_tokens_total')).toBe(800);
    });

    it('still emits a ZERO-valued cache counter when the provider reported the field as 0 ("cache off" ≠ "not reported")', async () => {
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(model, { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } }, { component: 'researcher' });
      });
      const counters = reg.getSnapshot().counters;
      // The counters exist (were emitted) even though their value is zero.
      expect(Object.keys(counters).some((k) => k.startsWith('llm_cache_read_tokens_total'))).toBe(true);
      expect(Object.keys(counters).some((k) => k.startsWith('llm_cache_write_tokens_total'))).toBe(true);
      expect(sumCounter(counters, 'llm_cache_read_tokens_total')).toBe(0);
    });

    it('omits the cache counters entirely when the provider does not report the fields', async () => {
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(model, usage, { component: 'researcher' });
      });
      const counters = reg.getSnapshot().counters;
      expect(Object.keys(counters).some((k) => k.includes('llm_cache_read_tokens_total'))).toBe(false);
      expect(Object.keys(counters).some((k) => k.includes('llm_cache_write_tokens_total'))).toBe(false);
    });
  });

  /**
   * Regression for c90d7f37: onPlanningTokens/onEvaluationTokens had ZERO emit sites —
   * coordinator/evaluator usage flowed only through onTokensConsumed, which the TUI
   * observer does not implement, so the coord/eval cost rows stayed permanently blank
   * and the SDK planning_tokens/evaluation_tokens events never fired. recordLlmUsage is
   * the single accounting primitive every call site routes through, so it owns the
   * component→phase-hook mapping ('coordinator' → planning, 'evaluator' → evaluation).
   */
  describe('phase-scoped observer events', () => {
    const phaseObserver = () => ({
      onTokensConsumed: vi.fn(),
      onPlanningTokens: vi.fn(),
      onEvaluationTokens: vi.fn(),
    });

    it("routes component 'coordinator' to onPlanningTokens with the same numbers", async () => {
      const observer = phaseObserver();
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(model, usage, { component: 'coordinator', complexity: 2, observer });
      });
      expect(observer.onPlanningTokens).toHaveBeenCalledTimes(1);
      expect(observer.onPlanningTokens).toHaveBeenCalledWith(150, 0.03);
      expect(observer.onEvaluationTokens).not.toHaveBeenCalled();
      // The aggregate sink still fires — phase hooks are additive, not a replacement.
      expect(observer.onTokensConsumed).toHaveBeenCalledWith(150, 0.03);
    });

    // The research lead is two components — a router that decides each round and a
    // synthesizer that writes the report once — but the user sees ONE evaluation cost row.
    // Both must reach the same sink, or splitting the roles silently halves the reported
    // evaluation cost.
    it.each(['router', 'synthesizer'])(
      "routes component '%s' to onEvaluationTokens with the same numbers",
      async (component) => {
        const observer = phaseObserver();
        const reg = new MetricsRegistry();
        await runWithRunRegistry(reg, async () => {
          recordLlmUsage(model, usage, { component, complexity: 2, observer });
        });
        expect(observer.onEvaluationTokens).toHaveBeenCalledTimes(1);
        expect(observer.onEvaluationTokens).toHaveBeenCalledWith(150, 0.03);
        expect(observer.onPlanningTokens).not.toHaveBeenCalled();
        expect(observer.onTokensConsumed).toHaveBeenCalledWith(150, 0.03);
      },
    );

    it('sums router and synthesizer into the one evaluation row', async () => {
      const observer = phaseObserver();
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(model, usage, { component: 'router', complexity: 2, observer });
        recordLlmUsage(model, usage, { component: 'synthesizer', complexity: 2, observer });
      });
      expect(observer.onEvaluationTokens).toHaveBeenCalledTimes(2);
    });

    it('fires no phase hook for other components or for zero usage', async () => {
      const observer = phaseObserver();
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(model, usage, { component: 'researcher', observer });
        recordLlmUsage(model, usage, { component: 'knowledge_search', observer });
        // Zero usage is a no-op for ALL sinks, phase hooks included.
        recordLlmUsage(model, { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } }, { component: 'coordinator', observer });
      });
      expect(observer.onPlanningTokens).not.toHaveBeenCalled();
      expect(observer.onEvaluationTokens).not.toHaveBeenCalled();
    });
  });

  /**
   * Regression guard for a real, weeks-long silent failure: a model whose price
   * table is all zeros bills tokens but reports $0.00 forever, because cost is
   * computed locally as tokens x price rather than read off the wire. Every display
   * site suppressed the zero, so the misconfiguration was invisible. The tests above
   * deliberately supply an explicit cost (see the comment on `usage`), which is
   * exactly why they never exercised this path.
   */
  describe('unpriced-model warning', () => {
    // No `cost.total`, so extractUsage must fall back to the model's price table.
    const usageNoCost = { input: 100, output: 50, totalTokens: 150 };
    const unpriced = {
      provider: 'openrouter',
      id: 'unpriced-model',
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as any;

    it('warns once per model when tokens are billed against an all-zero price table', async () => {
      const { logger } = await import('../../../src/logger');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(unpriced, usageNoCost, { component: 'researcher' });
        recordLlmUsage(unpriced, usageNoCost, { component: 'researcher' });
      });

      const hits = warn.mock.calls.filter((c) => String(c[0]).includes('price table is all zeros'));
      expect(hits).toHaveLength(1);
      expect(String(hits[0]?.[0])).toContain('openrouter/unpriced-model');
      // Tokens must still be recorded — the warning is diagnostic, not a bail-out.
      expect(sumCounter(reg.getSnapshot().counters, 'llm_tokens_total')).toBe(300);
      warn.mockRestore();
    });

    it('does not warn when the model carries real pricing', async () => {
      const { logger } = await import('../../../src/logger');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const priced = {
        provider: 'openrouter',
        id: 'priced-model',
        cost: { input: 0.07, output: 0.34, cacheRead: 0, cacheWrite: 0 },
      } as any;
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(priced, { ...usageNoCost, cost: { total: 0.0002 } }, { component: 'researcher' });
      });
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('price table is all zeros'))).toHaveLength(0);
      warn.mockRestore();
    });

    it('does not warn when no tokens were consumed', async () => {
      const { logger } = await import('../../../src/logger');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const reg = new MetricsRegistry();
      await runWithRunRegistry(reg, async () => {
        recordLlmUsage(unpriced, { input: 0, output: 0, totalTokens: 0 }, { component: 'researcher' });
      });
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('price table is all zeros'))).toHaveLength(0);
      warn.mockRestore();
    });
  });

  describe('run-scoped usage attribution (pi.appendUsage source)', () => {
    const modelA = { provider: 'openrouter', id: 'deepseek/deepseek-v4-flash' } as any;
    const modelB = { provider: 'deepseek', id: 'deepseek-flash' } as any;
    const raw = (input: number, output: number, cost: number) => ({
      input, output, totalTokens: input + output,
      cost: { input: cost * 0.4, output: cost * 0.6, cacheRead: 0, cacheWrite: 0, total: cost },
    });

    it('sums usage per provider/model into one record each', async () => {
      const accumulator = createUsageAccumulator();
      const reg = new MetricsRegistry();
      await runWithUsageAttribution(accumulator, () => runWithRunRegistry(reg, async () => {
        recordLlmUsage(modelA, raw(100, 50, 0.01), { component: 'researcher' });
        recordLlmUsage(modelA, raw(200, 100, 0.02), { component: 'researcher' });
        recordLlmUsage(modelB, raw(10, 5, 0.001), { component: 'coordinator' });
      }));

      const entries = accumulator.entries();
      expect(entries).toHaveLength(2);
      const a = entries.find((e) => e.provider === 'openrouter')!;
      expect(a.model).toBe('deepseek/deepseek-v4-flash');
      expect(a.usage).toMatchObject({
        input: 300, output: 150, cacheRead: 0, cacheWrite: 0, totalTokens: 450,
      });
      expect(a.usage.cost.total).toBeCloseTo(0.03, 6);
      expect(a.usage.cost.input).toBeCloseTo(0.012, 6);
      const b = entries.find((e) => e.provider === 'deepseek')!;
      expect(b.usage.input).toBe(10);
    });

    it('propagates through awaited continuations and ignores zero usage', async () => {
      const accumulator = createUsageAccumulator();
      await runWithUsageAttribution(accumulator, async () => {
        recordLlmUsage(modelA, { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } }, { component: 'researcher' });
        await new Promise((r) => setTimeout(r, 1));
        recordLlmUsage(modelA, raw(5, 5, 0.002), { component: 'researcher' });
      });
      const entries = accumulator.entries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.usage.totalTokens).toBe(10);
    });

    it('is absent outside runWithUsageAttribution (no cross-run leakage)', () => {
      const accumulator = createUsageAccumulator();
      const reg = new MetricsRegistry();
      recordLlmUsage(modelA, raw(1, 1, 0.001), { component: 'researcher' });
      expect(accumulator.entries()).toEqual([]);
      void reg;
    });

    it('a throwing sink never breaks recordLlmUsage', () => {
      const reg = new MetricsRegistry();
      const sink = { add() { throw new Error('sink boom'); } };
      let out: { tokens: number; cost: number } | undefined;
      // A run registry is not required for the call to record; use one to keep
      // the metrics side identical to production.
      runWithUsageAttribution(sink, () => {
        out = recordLlmUsage(modelA, raw(10, 5, 0.001), { component: 'researcher' });
      });
      expect(out).toEqual({ tokens: 15, cost: 0.001 });
      expect(reg.getSnapshot().counters).toEqual({});
    });
  });
});
