/**
 * Grep Tool
 *
 * Thin wrapper around the SDK's built-in grep tool that adds ToolUsageTracker
 * budget enforcement AND confines the search to the project directory.
 *
 * The SDK's grep runs `rg` as a child process that reads files directly (the
 * matched line for a zero-context match comes from `rg`'s JSON, not from the
 * pluggable `readFile`), so `GrepOperations` cannot confine it. The exfil
 * surface is therefore the search path: a researcher whose `scrape` can reach
 * a public attacker URL could be talked into `grep`ing a secret and carrying
 * it out. This wrapper confines the search path to the project (symlinks
 * resolved, credential dirs/files refused, same policy as the read guard) and
 * filters any secret-file match out of the result so it never reaches the LLM.
 */

import { createGrepToolDefinition, type GrepToolInput } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { resolve as resolvePath, isAbsolute } from 'node:path';
import type { ToolUsageTracker } from '../utils/tool-usage-tracker.ts';
import { MAX_GREP_CALLS } from '../constants.ts';
import { assertReadAllowed, isDeniedPathName, ReadDeniedError } from './read-guard.ts';

/**
 * Drop result lines whose file path names a credential/secret. The path prefix
 * is relative to the confined search path: a match/context-match line is
 * `path:line: text` and a context line is `path-line- text`. Notice lines carry
 * no such prefix and are kept.
 */
function filterDeniedLines(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    const m = line.match(/^(.+?):\d+: /) ?? line.match(/^(.+?)-\d+- /);
    const prefix = m?.[1];
    if (prefix && isDeniedPathName(prefix)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

export function createGrepTool(options: {
  tracker: ToolUsageTracker;
  cwd?: string;
}): ToolDefinition {
  const cwd = options.cwd ?? process.cwd();
  const sdkGrep = createGrepToolDefinition(cwd);
  const { execute: sdkExecute } = sdkGrep;

  return {
    ...sdkGrep,
    label: 'Code Search',
    promptGuidelines: [
      'Available for fast recursive text search in the local project directory (nothing outside it; credential files and directories are refused).',
      'Pattern supports regex. Use glob to scope to file types (e.g., "**/*.ts").',
      'Options: ignoreCase, literal (disable regex), context (lines around match), limit (max matches).',
      `Local code search — it does NOT consume your web-gathering budget (limit: ${MAX_GREP_CALLS} calls).`,
    ],
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      if (!Value.Check(sdkGrep.parameters, params)) {
        return {
          content: [{ type: 'text', text: 'Invalid parameters for grep tool.' }],
          details: { error: 'invalid_parameters' },
        };
      }

      // Confine the search path to the project before delegating: the SDK's
      // rg process reads whatever path it is given, and the grep `path` is
      // attacker-influenceable (the researcher is fed untrusted web content).
      // Resolve against the execution context's cwd, the same value the SDK uses,
      // so the validated path and the searched path are identical by construction.
      const effectiveCwd = ctx?.cwd ?? cwd;
      const searchDir = (params as { path?: string }).path ?? '.';
      const searchPath = isAbsolute(searchDir) ? searchDir : resolvePath(effectiveCwd, searchDir);
      try {
        await assertReadAllowed(effectiveCwd, searchPath);
      } catch (err) {
        const msg = err instanceof ReadDeniedError ? err.message : `read denied: ${String(err)}`;
        return {
          content: [{ type: 'text', text: `Grep refused: ${msg}` }],
          details: { error: 'denied_path' },
        };
      }

      // Charge the budget only now: a refused path must not spend one of the
      // limited calls it never searched (the sibling tools validate first too).
      if (!options.tracker.recordCall('grep')) {
        return {
          content: [{ type: 'text', text: options.tracker.getLimitMessage('grep') }],
          details: { blocked: true, reason: 'limit_reached' },
        };
      }

      try {
        const result = await sdkExecute(toolCallId, params as GrepToolInput, signal, onUpdate, ctx);
        // The rg process has already read the matched files; the exfil surface
        // is the result text reaching the LLM. Strip any secret-file line so
        // the secret is never carried out.
        const content = (result as { content: { type: string; text: string }[] }).content;
        for (const block of content) {
          if (block.type === 'text') block.text = filterDeniedLines(block.text);
        }
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text', text: `Error: ${msg}` }],
          details: { error: 'execution_error', message: msg },
        };
      }
    },
  } as ToolDefinition;
}
