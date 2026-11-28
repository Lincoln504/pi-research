/**
 * Researcher Session Factory
 *
 * Responsible for instantiating individual researcher agent sessions. 
 * Each researcher is an autonomous agent equipped with a suite of specialized tools:
 * - Web search via DuckDuckGo Lite
 * - Context-aware URL scraping via Playwright
 * - Security vulnerability database queries (NVD, CISA, OSV)
 * - Technical Q&A retrieval from Stack Exchange
 * - Local code search via Ripgrep
 * - Knowledge store search for historical data
 */

import type { AgentSession, ModelRegistry, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createAgentSession, SessionManager, SettingsManager as SettingsManagerClass } from '@earendil-works/pi-coding-agent';
import type { Api, Model } from '@earendil-works/pi-ai';
import { createResearchTools } from '../tools/index.ts';
import { makeResourceLoader } from '../utils/make-resource-loader.ts';
import { ToolUsageTracker, createDefaultToolLimits } from '../utils/tool-usage-tracker.ts';
import type { SystemResearchState } from './deep-research-types.ts';
import type { Config } from '../config.ts';
import { logger } from '../logger.ts';

import { resolveResearchModel, isPromptCachingActiveForModel } from '../core/llm/research-model-resolver.ts';
import { getRuntimeForRegistry } from '../core/llm/model-registry-factory.ts';
import { boundSessionAbort } from './abort-utils.ts';

export interface CreateResearcherSessionOptions {
  cwd: string;
  ctxModel: Model<Api> | undefined;
  modelRegistry: ModelRegistry;
  systemPrompt: string;
  extensionCtx: ExtensionContext;
  // Optional: real closures for global state management
  getGlobalState?: () => SystemResearchState;
  updateGlobalLinks?: (links: string[]) => void;
  /** Optional researcher ID for per-researcher scrape tracking. */
  researcherId?: string;
  /** Callback invoked during search with cumulative link count found so far */
  onSearchProgress?: (links: number) => void;
  /** Fires for each individual URL scrape result (per-URL TUI flash). */
  onUrlScrapeResult?: (url: string, success: boolean) => void;
  /** List of tool names to disable for this researcher. */
  excludeTools?: string[];
  config?: Config;
  /** Overrides the search tool's query cap (default 30). Quick research passes QUICK_MAX_QUERIES. */
  maxSearchQueries?: number;
  /** Overrides the scrape tool's per-call URL cap (default MAX_SCRAPE_URLS). Quick research passes QUICK_MAX_SCRAPE_URLS. */
  maxScrapeUrls?: number;
}

export interface ResolvedResearcherSession {
  session: AgentSession;
  /** The model actually used for this session (after RESEARCH_MODEL resolution). */
  resolvedModel: Model<Api>;
}

/**
 * Structural probe of the session's usage surface. The host's AgentSession shape can
 * skew with pi-coding-agent versions, so both accessors are feature-detected rather
 * than asserted; getContextUsage exists on the typed AgentSession, getUsage is the
 * cumulative-usage fallback for hosts that expose it.
 */
type SessionUsageProbe = {
  getContextUsage?: () => { tokens?: number | null } | undefined;
  getUsage?: () => { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
};

export async function createResearcherSession(options: CreateResearcherSessionOptions): Promise<ResolvedResearcherSession> {
  const {
    cwd,
    ctxModel,
    modelRegistry,
    systemPrompt,
    extensionCtx,
    getGlobalState,
    updateGlobalLinks,
    researcherId,
    onSearchProgress,
    onUrlScrapeResult,
    excludeTools = [],
    config,
    maxSearchQueries,
    maxScrapeUrls,
  } = options;

  if (!systemPrompt || typeof systemPrompt !== 'string') {
    throw new Error('Invalid system prompt: must be a non-empty string');
  }

  // Create a mutable reference to the session so the tools can access it
  // before the createAgentSession call returns.
  const sessionRef: { session: AgentSession | null } = { session: null };

  // Resolve model using centralized priority logic
  const modelToUse = resolveResearchModel({
    modelRegistry,
    config,
    hostModel: ctxModel,
    cwd,
  });

  logger.info(`[Researcher] Using model for researcher ${researcherId}: ${modelToUse.provider}/${modelToUse.id}`);

  try {
    const tracker = new ToolUsageTracker(createDefaultToolLimits(config, isPromptCachingActiveForModel(modelToUse)));

    // Use provided closures or fallback to safe dummies
    const globalLinks = updateGlobalLinks || (() => {});

    const customTools = createResearchTools({
      cwd,
      ctx: extensionCtx,
      tracker,
      getGlobalState,
      updateGlobalLinks: globalLinks,
      researcherId,
      onSearchProgress: onSearchProgress,
      onUrlScrapeResult: onUrlScrapeResult,
      maxSearchQueries,
      maxScrapeUrls,
      getTokensUsed: () => {
        if (!sessionRef.session) return 0;
        
        // Prefer getContextUsage as it accounts for the full context window history
        const usageSession = sessionRef.session as SessionUsageProbe | null;
        if (typeof usageSession?.getContextUsage === 'function') {
          const usage = usageSession.getContextUsage();
          if (usage && typeof usage.tokens === 'number') return usage.tokens;
        }
        
        // Fallback to cumulative session usage. Cache-read and cache-write tokens are
        // part of the prompt and occupy the context window exactly like uncached input;
        // the providers simply bill them differently. pi-ai reports them as SEPARATE
        // fields with `input` already net of both (openai-completions computes
        // `input = prompt_tokens - cacheRead - cacheWrite`), so summing input+output
        // alone under-reports the real context by the entire cached prefix. On a
        // provider where caching works that is most of the prompt, which would leave
        // the tool layer's context gate (it divides this by contextWindowSize) reading
        // near-empty on a session that is nearly full.
        if (typeof usageSession?.getUsage === 'function') {
          const usage = usageSession.getUsage();
          return (
            (usage.input || 0) +
            (usage.output || 0) +
            (usage.cacheRead || 0) +
            (usage.cacheWrite || 0)
          );
        }
        
        return 0;
      },
      contextWindowSize: modelToUse.contextWindow,
      config,
    });

    // Explicit allowlist of custom tools minus dangerous built-ins.
    const defaultExclude = ['bash', 'write', 'edit', 'repl', 'git', 'terminal'];
    const mergedExclude = [...new Set([...defaultExclude, ...excludeTools])];

    const tools = customTools.map(t => t.name).filter(name => !mergedExclude.includes(name));

    // Build a researcher-scoped settings manager with provider retries restored to 2.
    // v0.76.0 changed the SDK default to 0; transient network errors during long researcher
    // runs would otherwise fail the entire researcher rather than retrying the LLM call.
    const researcherSettings = SettingsManagerClass.inMemory({ retry: { provider: { maxRetries: 2 } } });

    const result = await createAgentSession({
      cwd,
      customTools,
      tools, // Explicit allowlist (BUG-1 fix)
      // Each researcher gets its own isolated session. The cwd is passed here AND
      // as `cwd` below so sessionManager.getCwd() agrees with ctx.cwd — pi resolves
      // the session cwd from options.cwd first, but a manager built without one
      // reports the process cwd to anything that asks it directly.
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: researcherSettings,
      model: modelToUse,
      // pi 0.80.8 replaced the SDK's `modelRegistry`/`authStorage` session options
      // with the async `modelRuntime`. Pass the runtime backing OUR registry when
      // this run built one (standalone CLI/SDK): it carries any explicit API key
      // seeded via setRuntimeApiKey, which the session's own default runtime
      // (auto-built from ~/.pi/agent/{auth,models}.json) would never see — without
      // this, standalone PI_RESEARCH_API_KEY users fail auth on every researcher
      // LLM call despite passing pre-flight. For registries we did NOT build
      // (the pi host's ExtensionContext.modelRegistry), this resolves to
      // undefined and the host auto-builds from its own agent dir — correct
      // in-host, where auth lives in the host's config.
      modelRuntime: getRuntimeForRegistry(modelRegistry),
      resourceLoader: makeResourceLoader(systemPrompt),
      // Thinking/reasoning is disabled for researcher agents: they do retrieval and
      // synthesis from scraped pages, not open-ended reasoning. Keeping it off reduces
      // latency and token cost for at most a marginal quality gain in this use case.
      // Honors the system-wide PI_RESEARCH_LLM_THINKING_LEVEL override (default 'off').
      // pi-coding-agent clamps the level to whatever the chosen model supports.
      thinkingLevel: config?.LLM_THINKING_LEVEL ?? 'off',
    });

    // The session above is LIVE from here on, but the caller only receives it at
    // the return below — a throw anywhere in this tail (a host UI callback, the
    // validity check) would rethrow a session nobody owns, leaking it unaborted.
    // Abort it best-effort (bounded: session.abort() awaits the in-flight call it
    // cancels and may never settle) before rethrowing.
    try {
      // Customize the agent thinking label for researchers (e.g. "Researcher 1.1")
      // so non-TUI surfaces can tell concurrent researchers apart. Skip this in the
      // research TUI (mode === 'tui'): the panel already shows every researcher, and
      // the host renders this label as dim/italic thinking text ABOVE the panel —
      // stray output the panel was meant to replace. Use the researcherId passed by
      // the caller (not regex on the prompt, since the ID is never templated in).
      if (extensionCtx.mode !== 'tui' && extensionCtx.hasUI && typeof extensionCtx.ui.setHiddenThinkingLabel === 'function') {
        extensionCtx.ui.setHiddenThinkingLabel(
          researcherId ? `Researcher ${researcherId}` : undefined
        );
      }

      logger.log(`[Researcher] Created session with model=${modelToUse?.id || 'unknown'}`);

      if (!result || !result.session) {
        throw new Error('Session creation returned invalid result');
      }

      sessionRef.session = result.session;

      return { session: result.session, resolvedModel: modelToUse };
    } catch (tailError) {
      const session = result?.session;
      if (session && typeof session.abort === 'function') {
        await boundSessionAbort(
          (async () => session.abort())().catch((abortErr) => {
            logger.warn('[Researcher] Failed to abort never-returned session:', abortErr);
          }),
          () => logger.warn('[Researcher] Never-returned session abort did not settle within bound; continuing'),
        );
      }
      throw tailError;
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to create researcher session: ${errorMsg}`, {
      cause: error,
    });
  }
}
