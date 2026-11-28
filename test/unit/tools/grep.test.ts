import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { createGrepTool } from '../../../src/tools/grep.ts';
import { ToolUsageTracker } from '../../../src/utils/tool-usage-tracker.ts';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const createMockTracker = () => new ToolUsageTracker({ gathering: 6 });

describe('tools/grep', () => {

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates tool with correct metadata', () => {
    const tool = createGrepTool({ tracker: createMockTracker() });
    expect(tool.name).toBe('grep');
    expect(tool.label).toBe('Code Search');
  });

  it('records call in tracker on each execution', async () => {
    const tracker = createMockTracker();
    const spy = vi.spyOn(tracker, 'recordCall');
    const tool = createGrepTool({ tracker });
    await tool.execute('id', { pattern: 'createGrepTool', path: 'src/tools/grep.ts' }, undefined, undefined, {} as any);
    expect(spy).toHaveBeenCalledWith('grep');
  });

  it('returns limit-reached block when its own grep budget is exceeded', async () => {
    // grep has a dedicated budget, separate from the shared gathering pool.
    const tracker = new ToolUsageTracker({ grep: 1 });
    tracker.recordCall('grep');
    const tool = createGrepTool({ tracker });
    const result = await tool.execute('id', { pattern: 'x' }, undefined, undefined, {} as any);
    expect(result.details).toMatchObject({ blocked: true, reason: 'limit_reached' });
    expect((result.content[0] as any).text).toContain('CODE SEARCH LIMIT REACHED');
  });

  it('is NOT blocked by an exhausted gathering budget (grep is local/free)', async () => {
    const tracker = new ToolUsageTracker({ gathering: 1, grep: 30 });
    tracker.recordCall('search'); // exhausts the gathering pool
    const tool = createGrepTool({ tracker });
    const result = await tool.execute(
      'id',
      { pattern: 'createGrepTool', path: 'src/tools/grep.ts' },
      undefined,
      undefined,
      {} as any,
    );
    expect(result.details).not.toMatchObject({ blocked: true });
    expect((result.content[0] as any).text).toContain('createGrepTool');
  });

  it('returns error for invalid parameters', async () => {
    const tool = createGrepTool({ tracker: createMockTracker() });
    const result = await tool.execute('id', { notAPattern: 'x' }, undefined, undefined, {} as any);
    expect((result.content[0] as any).text).toContain('Invalid parameters');
  });

  it('executes a real search and returns matching content', async () => {
    const tool = createGrepTool({ tracker: createMockTracker() });
    const result = await tool.execute(
      'id',
      { pattern: 'createGrepTool', path: 'src/tools/grep.ts' },
      undefined,
      undefined,
      {} as any,
    );
    expect((result.content[0] as any).text).toContain('createGrepTool');
  });
});

describe('tools/grep confinement', () => {
  let base: string;
  let proj: string;
  let outside: string;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'pi-grep-confine-'));
    proj = join(base, 'proj');
    outside = join(base, 'outside');
    mkdirSync(proj, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(proj, 'code.ts'), 'const secret = "hunter2";\n');
    writeFileSync(join(proj, '.env'), 'DB_PASSWORD=hunter2\n');
    writeFileSync(join(outside, 'secret.txt'), 'AKIA=outside-secret\n');
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('denies a search path outside the project', async () => {
    const tool = createGrepTool({ tracker: createMockTracker(), cwd: proj });
    const r = await tool.execute('id', { pattern: 'AKIA', path: outside }, undefined, undefined, {} as any);
    expect(r.details).toMatchObject({ error: 'denied_path' });
    expect((r.content[0] as any).text).toContain('Grep refused');
  });

  it('does not spend the grep budget on a refused path', async () => {
    // Validate-before-charge: a denied path searched nothing, so charging it would
    // let an attacker-influenced probe burn the researcher's local-search budget.
    const tracker = new ToolUsageTracker({ gathering: 0, grep: 1 });
    const tool = createGrepTool({ tracker, cwd: proj });

    const denied = await tool.execute('id', { pattern: 'AKIA', path: outside }, undefined, undefined, {} as any);
    expect(denied.details).toMatchObject({ error: 'denied_path' });

    const allowed = await tool.execute('id', { pattern: 'secret' }, undefined, undefined, {} as any);
    expect(allowed.details).not.toMatchObject({ blocked: true });
  });

  it('denies a secret file search path inside the project', async () => {
    const tool = createGrepTool({ tracker: createMockTracker(), cwd: proj });
    const r = await tool.execute('id', { pattern: 'DB_PASSWORD', path: '.env' }, undefined, undefined, {} as any);
    expect(r.details).toMatchObject({ error: 'denied_path' });
    expect((r.content[0] as any).text).toContain('Grep refused');
  });

  it('filters a secret-file match out of an in-project result', async () => {
    const tool = createGrepTool({ tracker: createMockTracker(), cwd: proj });
    const r = await tool.execute('id', { pattern: 'hunter2' }, undefined, undefined, {} as any);
    const text = (r.content[0] as any).text;
    // the .env match (a secret) is stripped; the ordinary code.ts match is kept
    expect(text).not.toContain('DB_PASSWORD');
    expect(text).not.toContain('.env');
    expect(text).toContain('code.ts');
  });

  it('still returns ordinary project matches', async () => {
    const tool = createGrepTool({ tracker: createMockTracker(), cwd: proj });
    const r = await tool.execute('id', { pattern: 'secret' }, undefined, undefined, {} as any);
    const text = (r.content[0] as any).text;
    expect(text).toContain('code.ts');
  });
});
