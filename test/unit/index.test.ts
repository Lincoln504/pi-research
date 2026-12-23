import { beforeAll, afterAll, beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
// Real fs (the vi.mock below only replaces readFileSync; the spread keeps the rest).
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mockExecute = vi.fn<() => Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> }>>();

const mocks = vi.hoisted(() => ({
  createResearchTool: vi.fn((_iface?: unknown, _options?: unknown) => ({
    name: 'research',
    execute: mockExecute,
    description: 'Perform web/internet research using an internal multi-source system.',
  })),
  createHealthTool: vi.fn(() => ({
    name: 'health',
    execute: mockExecute,
    description: 'Check system health',
  })),
  randomUUID: vi.fn(() => 'mock-uuid-123'),
}));

vi.mock('node:crypto', () => ({
  randomUUID: mocks.randomUUID,
}));

vi.mock('../../src/tool.ts', () => ({
  createResearchTool: mocks.createResearchTool,
  createHealthTool: mocks.createHealthTool,
}));

// The knowledge-search tool backs `/knowledge-store <query>`. Mock its factory so
// the command path is hermetic (no native vector stack) and assertable. The execute
// spy is created via vi.hoisted so the hoisted vi.mock factory can reference it.
const { mockKnowledgeExecute } = vi.hoisted(() => ({ mockKnowledgeExecute: vi.fn() }));
vi.mock('../../src/tools/research-knowledge-search.ts', () => ({
  createResearchKnowledgeSearchTool: vi.fn(() => ({
    name: 'research_knowledge_search',
    execute: mockKnowledgeExecute,
    description: 'Search the research knowledge store',
    // Present so the exposure re-registration test can prove the spread carries
    // metadata through. The REAL definitions' metadata is pinned by
    // test/unit/tools/tool-metadata.test.ts, which imports the factories directly.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    namespace: { name: 'pi-research', description: 'Web research, knowledge-store search, and system health checks.' },
  })),
}));

vi.mock('../../src/logger.ts', () => ({
  logger: {
    log: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  readFileSync: vi.fn(() => 'MOCK_USAGE_PROMPT'),
}));

import activate from '../../src/index.ts';
import { resetServiceContainer } from '../../src/core/service-registry.ts';

type CommandHandler = (args: string, ctx: Record<string, unknown>) => Promise<void>;

function createPiMock() {
  const handlers = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, { description?: string; handler: CommandHandler }>();

  return {
    handlers,
    commands,
    pi: {
      on: vi.fn((event: string, handler: (...args: any[]) => any) => {
        handlers.set(event, handler);
      }),
      registerTool: vi.fn(),
      registerCommand: vi.fn((name: string, opts: { description?: string; handler: CommandHandler }) => {
        commands.set(name, opts);
      }),
      registerShortcut: vi.fn(),
      sendUserMessage: vi.fn(),
      sendMessage: vi.fn(),
      appendUsage: vi.fn(),
    },
  };
}

function makeCtx(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    signal: undefined,
    mode: 'tui',
    hasUI: true,
    ui: { notify: vi.fn() },
    ...overrides,
  };
}

describe('extension entrypoint', () => {
  // Insurance against real-HOME mutation: activate() runs reconcileSkillInstalls(),
  // and today only the file-wide node:fs mock (readFileSync → 'MOCK_USAGE_PROMPT'
  // breaks readManifest's JSON.parse) keeps it away from the developer's real
  // skill links — existsSync/unlinkSync/symlinkSync/rmSync stay REAL. Pin HOME
  // (and USERPROFILE for Windows) to a throwaway dir so a future narrowing of
  // that mock can never reach ~/.pi/research/installed-skills.json or
  // ~/.claude/skills/….
  let tmpHome: string;
  let realHome: string | undefined;
  let realUserProfile: string | undefined;

  beforeAll(() => {
    tmpHome = mkdtempSync(path.join(os.tmpdir(), 'pi-index-home-'));
    realHome = process.env['HOME'];
    realUserProfile = process.env['USERPROFILE'];
    process.env['HOME'] = tmpHome;
    process.env['USERPROFILE'] = tmpHome;
  });

  afterAll(() => {
    if (realHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = realHome;
    if (realUserProfile === undefined) delete process.env['USERPROFILE'];
    else process.env['USERPROFILE'] = realUserProfile;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    // Reset service container after each test to ensure clean state. MUST be awaited:
    // a fire-and-forget reset can overlap the next test and (before the container
    // learned to wait out an in-flight disposal) surfaced as unhandled
    // "Cannot reset container while disposing" rejections on the Windows CI leg.
    await resetServiceContainer();
  });

  it('registers research tool', async () => {
    const { pi } = createPiMock();
    await activate(pi as any);

    expect(mocks.createResearchTool).toHaveBeenCalledTimes(1);
    expect(pi.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'research', execute: expect.any(Function) }),
    );
  });

  describe('pi 1.11 directCallError for the hidden knowledge-search tool', () => {
    const KEY = 'PI_RESEARCH_KNOWLEDGE_STORE_MODE';
    afterEach(async () => {
      delete process.env[KEY];
      const { resetConfig } = await import('../../src/config.ts');
      resetConfig();
    });

    it('explains how to enable research_knowledge_search when it is hidden', async () => {
      process.env[KEY] = 'none';
      const { resetConfig } = await import('../../src/config.ts');
      resetConfig();
      const { pi } = createPiMock();
      await activate(pi as any);

      const research = pi.registerTool.mock.calls.map((c: any[]) => c[0]).find((t: any) => t.name === 'research');
      expect(typeof research.directCallError).toBe('function');
      const msg = research.directCallError('research_knowledge_search', {
        declared: [{ name: 'research' }],
        callable: [],
        registered: [],
        getExposure: () => 'hidden',
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      });
      expect(msg).toContain('/research-config');
      expect(msg).toContain('KNOWLEDGE_STORE_MODE');
      // Undefined for other missing tools and for a tool already declared this turn.
      expect(research.directCallError('something_else', { declared: [{ name: 'research' }], callable: [], registered: [], getExposure: () => undefined, getNamespace: () => undefined, getPromptGuidelines: () => [] })).toBeUndefined();
      expect(research.directCallError('research_knowledge_search', { declared: [{ name: 'research_knowledge_search' }], callable: [], registered: [], getExposure: () => 'direct', getNamespace: () => undefined, getPromptGuidelines: () => [] })).toBeUndefined();
    });
  });

  describe('pi.appendUsage wiring for research run spend', () => {
    it('forwards onRunUsage records to pi.appendUsage with kind research', async () => {
      const { pi } = createPiMock();
      await activate(pi as any);

      const options = mocks.createResearchTool.mock.calls[0]?.[1] as { onRunUsage?: (r: unknown[]) => void } | undefined;
      expect(typeof options?.onRunUsage).toBe('function');
      options!.onRunUsage!([
        { provider: 'openrouter', model: 'deepseek/deepseek-v4-flash', usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } } },
      ]);
      expect(pi.appendUsage).toHaveBeenCalledWith({
        kind: 'research',
        provider: 'openrouter',
        model: 'deepseek/deepseek-v4-flash',
        usage: expect.objectContaining({ totalTokens: 3 }),
        note: 'pi-research run',
      });
    });

    it('is a no-op on hosts without appendUsage (pre-1.8)', async () => {
      const { pi } = createPiMock();
      delete (pi as any).appendUsage;
      await activate(pi as any);
      const options = mocks.createResearchTool.mock.calls[0]?.[1] as { onRunUsage?: (r: unknown[]) => void } | undefined;
      expect(() => options!.onRunUsage!([
        { provider: 'openrouter', model: 'm', usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
      ])).not.toThrow();
    });
  });

  describe('research_knowledge_search exposure (pi 0.99 `exposure`)', () => {
    const KEY = 'PI_RESEARCH_KNOWLEDGE_STORE_MODE';
    const knowledgeCalls = (pi: any) =>
      pi.registerTool.mock.calls.map((c: any[]) => c[0]).filter((t: any) => t.name === 'research_knowledge_search');

    beforeEach(async () => {
      // Clear the cwd-keyed config cache: earlier tests in this file activated the
      // extension with the default mode, and without this the cache would hand every
      // test here that first config regardless of the env var it sets.
      const { resetConfig } = await import('../../src/config.ts');
      resetConfig();
    });

    afterEach(async () => {
      delete process.env[KEY];
      // The config cache is keyed by cwd and would otherwise hand every later test
      // in this file the LAST mode set here (which made the /knowledge-store tests
      // take the "store disabled" early-return path), so clear it.
      const { resetConfig } = await import('../../src/config.ts');
      resetConfig();
    });

    it('withdraws the tool while Knowledge Mode is none', async () => {
      process.env[KEY] = 'none';
      const { pi } = createPiMock();
      await activate(pi as any);

      expect(knowledgeCalls(pi).at(-1)).toMatchObject({ name: 'research_knowledge_search', exposure: 'hidden' });
    });

    it('keeps the tool direct when a Knowledge Mode is configured', async () => {
      process.env[KEY] = 'project';
      const { pi } = createPiMock();
      await activate(pi as any);

      expect(knowledgeCalls(pi).at(-1)).toMatchObject({ name: 'research_knowledge_search', exposure: 'direct' });
    });

    it('carries the tool metadata through the exposure re-registration', async () => {
      // The withdrawal is a re-registration with a spread definition, so the
      // annotations and namespace travel with it. Losing them here would be
      // silent: the tool would still be hidden, but pi and permission extensions
      // would see an unannotated tool for the rest of the session.
      process.env[KEY] = 'none';
      const { pi } = createPiMock();
      await activate(pi as any);

      const registered = knowledgeCalls(pi).at(-1);
      expect(registered.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
      expect(registered.namespace).toMatchObject({ name: 'pi-research' });
    });

    it('flips a live-enabled tool to hidden on the next prompt, without a restart', async () => {
      process.env[KEY] = 'project';
      const { pi, handlers } = createPiMock();
      await activate(pi as any);
      expect(knowledgeCalls(pi).at(-1)).toMatchObject({ exposure: 'direct' });

      // A /research-config toggle writes env/config and resets the config cache;
      // the next user prompt is the sync point that must pick it up.
      process.env[KEY] = 'none';
      const { resetConfig } = await import('../../src/config.ts');
      resetConfig();
      await handlers.get('input')?.({ source: 'interactive', text: 'hi', streamingBehavior: undefined }, makeCtx());

      expect(knowledgeCalls(pi).at(-1)).toMatchObject({ exposure: 'hidden' });
    });

    it('does not re-register when the mode did not change', async () => {
      process.env[KEY] = 'project';
      const { pi, handlers } = createPiMock();
      await activate(pi as any);
      const before = knowledgeCalls(pi).length;

      await handlers.get('input')?.({ source: 'interactive', text: 'hi' }, makeCtx());

      expect(knowledgeCalls(pi).length).toBe(before);
    });
  });

  it('augments system prompt during before_agent_start when research tool available', async () => {
    const { pi, handlers } = createPiMock();
    await activate(pi as any);

    const event = { systemPrompt: 'ORIGINAL', prompt: 'research something' };
    const result = await handlers.get('before_agent_start')?.(event, {});

    expect(result.systemPrompt).toContain('ORIGINAL');
    expect(result.systemPrompt).toContain('MOCK_USAGE_PROMPT');
  });

  it('appends prompt sections in place instead of forcing the whole prompt (pi >=1.6)', async () => {
    // Regression: returning `systemPrompt` sets pi's forceSystemPrompt, and a
    // forced prompt replaces the request head with no sections — dropping every
    // section a later handler adds (the built-in MCP extension runs last and sets
    // mcp_servers). The handler must mutate systemPromptOptions.sections and
    // return undefined.
    const { pi, handlers } = createPiMock();
    await activate(pi as any);

    const sections: Record<string, string> = { mcp_servers: '<mcp_servers>later section</mcp_servers>' };
    const event = {
      systemPrompt: 'ORIGINAL',
      prompt: 'go',
      systemPromptOptions: { selectedTools: ['research'], sections },
    };
    const result = await handlers.get('before_agent_start')?.(event, {});

    expect(result).toBeUndefined();
    expect(sections.research).toContain('MOCK_USAGE_PROMPT');
    expect(sections.mcp_servers).toContain('later section');
  });

  it('does not augment system prompt if research tool is not available', async () => {
    const { pi, handlers } = createPiMock();
    await activate(pi as any);

    // Explicitly exclude research tool from selected tools
    const event = { 
      systemPrompt: 'ORIGINAL', 
      prompt: 'research something',
      systemPromptOptions: { selectedTools: ['bash'] } 
    };
    const result = await handlers.get('before_agent_start')?.(event, {});

    // No research block applies, so the handler leaves the prompt untouched by
    // returning nothing (returning the prompt would force it on pi >= 1.6).
    expect(result).toBeUndefined();
  });

  it('does NOT append steering to researcher sub-agent prompts (executor copy is authoritative)', async () => {
    // Regression: every researcher received each steering message TWICE — once from
    // the executor/quick-orchestrator injection into the researcher's initial user
    // message ("ADDITIONAL USER GUIDANCE") and once more from this hook
    // ("ADDITIONAL CONSIDERATIONS").
    const { addSteeringMessage, registerSessionAbort, clearAllSessionState } =
      await import('../../src/orchestration/session-state.ts');
    const { pi, handlers } = createPiMock();
    await activate(pi as any);

    try {
      // Make steering visible to the hook: a queued message + one active research run.
      // registerSessionAbort is what every run (headless included) calls, and the
      // active-count gate reads it; a TUI panel alone no longer counts as active.
      addSteeringMessage(undefined, 'focus on X');
      registerSessionAbort(undefined, 'run-1', new AbortController());

      const researcherEvent = { systemPrompt: 'RESEARCHER_AGENT_MARKER body', prompt: 'go' };
      const researcherResult = await handlers.get('before_agent_start')?.(researcherEvent, {});
      // A researcher prompt is left alone: the handler now returns undefined (it
      // used to echo the prompt, which forced the whole head on older hosts).
      expect(researcherResult).toBeUndefined();

      // Sanity: the HOST agent (non-researcher) still gets the steering injection.
      const hostEvent = {
        systemPrompt: 'ORIGINAL',
        prompt: 'go',
        systemPromptOptions: { selectedTools: ['bash'] },
      };
      const hostResult = await handlers.get('before_agent_start')?.(hostEvent, {});
      expect(hostResult.systemPrompt).toContain('ADDITIONAL CONSIDERATIONS');
      expect(hostResult.systemPrompt).toContain('focus on X');
    } finally {
      clearAllSessionState();
    }
  });

  describe('/research slash command', () => {
    it('registers the research command', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      expect(pi.registerCommand).toHaveBeenCalledWith(
        'research',
        expect.objectContaining({ handler: expect.any(Function) }),
      );
      expect(commands.has('research')).toBe(true);
    });

    it('directly invokes the research tool and sends result to chat', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      mockExecute.mockResolvedValueOnce({
        content: [{ type: 'text', text: '## Research Result\n\nFound interesting data.' }],
        details: { totalTokens: 1234 },
      });

      const ctx = makeCtx();
      await commands.get('research')!.handler('what is typescript', ctx);

      expect(mockExecute).toHaveBeenCalledWith(
        'mock-uuid-123',
        { query: 'what is typescript', depth: 1 },
        undefined,
        undefined,
        expect.any(Object),
      );

      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: 'research-result',
          content: '## Research Result\n\nFound interesting data.',
          display: true,
          details: { totalTokens: 1234 },
        }),
      );
    });

    it('shows a success notification after completion', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      mockExecute.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Done' }],
        details: { totalTokens: 0 },
      });

      const notify = vi.fn();
      const ctx = makeCtx({ ui: { notify } });
      await commands.get('research')!.handler('test query', ctx);

      expect(notify).toHaveBeenCalledWith('Research finished.', 'info');
    });

    it('does nothing when called with empty args', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      const ctx = makeCtx();
      await commands.get('research')!.handler('   ', ctx);

      expect(mockExecute).not.toHaveBeenCalled();
      expect(pi.sendMessage).not.toHaveBeenCalled();
    });

    it('handles tool execution errors gracefully', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      mockExecute.mockRejectedValueOnce(new Error('Model API rate limit (429)'));

      const notify = vi.fn();
      const ctx = makeCtx({ ui: { notify } });
      await commands.get('research')!.handler('broken query', ctx);

      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: 'research-result',
          content: expect.stringContaining('**Research failed**'),
          details: { error: 'Model API rate limit (429)' },
        }),
      );

      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining('Research failed'),
        'error',
      );
    });

    it('handles non-Error throws gracefully', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      mockExecute.mockRejectedValueOnce('string error');

      const notify = vi.fn();
      const ctx = makeCtx({ ui: { notify } });
      await commands.get('research')!.handler('fail', ctx);

      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('string error'),
        }),
      );
    });

    it('sends the error details correctly when research fails', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      mockExecute.mockRejectedValueOnce(new Error('Rate limited'));

      const ctx = makeCtx();
      await commands.get('research')!.handler('test', ctx);

      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: 'research-result',
          details: { error: 'Rate limited' },
        }),
      );
    });
  });

  describe('/knowledge-store slash command', () => {
    it('ignores an empty/whitespace query — no search, no message', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      await commands.get('knowledge-store')!.handler('   ', makeCtx());

      expect(mockKnowledgeExecute).not.toHaveBeenCalled();
      expect(pi.sendMessage).not.toHaveBeenCalled();
    });

    it('searches the knowledge store for a query and delivers the result', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      mockKnowledgeExecute.mockResolvedValueOnce({
        content: [{ type: 'text', text: '## From knowledge store\n\nPreviously researched.' }],
        details: { researchId: 'k1' },
      });

      const ctx = makeCtx();
      await commands.get('knowledge-store')!.handler('what is typescript', ctx);

      expect(mockKnowledgeExecute).toHaveBeenCalledWith(
        'mock-uuid-123',
        { queries: ['what is typescript'] },
        undefined,
        undefined,
        expect.any(Object),
      );
      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: 'knowledge-store',
          content: '## From knowledge store\n\nPreviously researched.',
          display: true,
        }),
      );
    });

    it('reports a search failure to chat', async () => {
      const { pi, commands } = createPiMock();
      await activate(pi as any);

      mockKnowledgeExecute.mockRejectedValueOnce(new Error('store exploded'));

      const ctx = makeCtx();
      await commands.get('knowledge-store')!.handler('boom', ctx);

      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: 'knowledge-store',
          details: { error: 'store exploded' },
        }),
      );
    });
  });
});
