// SPDX-License-Identifier: Apache-2.0
//
// An MCP tool as an agent-core `Tool`. Every one is untrusted: `alwaysAsk` (no mode, rule or earlier approval
// lets it run unasked; "always allow" is never offered), `trust: 'external'` (taking its result in taints the
// session) and kind `network`. The description the model sees is `describeForModel` (behind the untrusted marker).
//
//  - `parse` accepts a JSON object of at most 64 KiB and hands back a round-tripped copy. Checking the arguments
//    against the server's schema is `ToolRegistry.validateArgs`' job (it reads a small keyword subset and never
//    compiles a `pattern`); the call itself is not made here.
//  - `describe` has no side effect and asks nobody anything: it shows the server, the tool, a short hash of the
//    definition and the arguments (redacted, hidden characters escaped, cut with `previewIncomplete`).
//  - `run` does not call the server unless it is `ready` and the definition still has the hash the host pinned.
//    A failure is a FIXED sentence: neither the server's text nor an error's text reaches the model.
//  - The turn's abort signal goes to the host, which owns the timeout (`McpClient.callTool`).

import { capText, escapeForDisplay } from '../terminal.js';
import {
  ToolArgError,
  type ActionSummary,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from '../types.js';
import type { McpToolDefinition } from './definition.js';
import { describeForModel } from './definition.js';
import { renderResult, safeName, type McpCallResult } from './output.js';
import { McpError } from './peer.js';

/** The manager (Tasks 11a, 11b) implements this; a tool knows nothing of connections. */
export interface McpToolHost {
  call(
    server: string,
    tool: string,
    args: unknown,
    o: { signal: AbortSignal },
  ): Promise<McpCallResult>;
  /**
   * Brings an `idle` (or `reconnecting`) server back (the host decides when and how often: one attempt at most, bounded in time) and
   * answers when it has ended or the caller's signal came; `state` says what came of it. A host without it is asked
   * nothing and such a server is refused.
   */
  reconnect?(server: string, o: { signal: AbortSignal }): Promise<void>;
  pinnedHash(server: string, tool: string): string | undefined;
  state(server: string): 'starting' | 'ready' | 'idle' | 'reconnecting' | 'failed' | 'disabled';
}

/** The arguments of one call, as JSON text. */
export const MAX_MCP_ARGS_BYTES = 65_536;
/** Characters of the arguments the approval screen carries. */
export const MAX_MCP_DIFF_CHARS = 4000;

const NOT_READY: Record<string, string> = {
  starting: 'server starting',
  idle: 'server disconnected',
  reconnecting: 'server reconnecting',
  failed: 'server failed',
  disabled: 'server disabled',
};

const fail = (content: string): ToolOutput => ({ content, isError: true });

function failureText(e: unknown, aborted: boolean): string {
  if (aborted) return 'call cancelled';
  if (!(e instanceof McpError)) return 'the call failed';
  switch (e.code) {
    case 'timeout':
      return 'the call timed out';
    case 'aborted':
      return 'call cancelled';
    case 'closed':
      return 'server connection closed';
    case 'too_large':
      return 'the server answer was too large';
    case 'protocol':
      return 'the server answered badly';
    case 'server_error':
      return typeof e.rpcCode === 'number' && Number.isSafeInteger(e.rpcCode)
        ? `the server returned an error (code ${e.rpcCode})`
        : 'the server returned an error';
    default:
      return 'the call failed';
  }
}

export function makeMcpTool(
  def: McpToolDefinition,
  modelName: string,
  host: McpToolHost,
  o: { redact: (s: string) => string; maxResultBytes: number },
): Tool {
  if (!Number.isSafeInteger(o.maxResultBytes) || o.maxResultBytes < 1)
    throw new RangeError('maxResultBytes must be a positive integer');
  const { serverName: server, toolName: tool, sha256 } = def;
  const summary = `${safeName(server)} / ${safeName(tool)}: MCP tool (untrusted external code) [${sha256.slice(0, 8)}]`;

  return {
    name: modelName,
    description: describeForModel(def),
    parameters: structuredClone(def.parameters),
    kind: 'network',
    trust: 'external',
    alwaysAsk: true,

    parse(args: unknown): Record<string, unknown> {
      if (typeof args !== 'object' || args === null || Array.isArray(args))
        throw new ToolArgError('The arguments must be a JSON object.');
      let json: string | undefined;
      try {
        json = JSON.stringify(args);
      } catch {
        json = undefined;
      }
      if (typeof json !== 'string')
        throw new ToolArgError('The arguments could not be turned into JSON.');
      if (Buffer.byteLength(json, 'utf8') > MAX_MCP_ARGS_BYTES)
        throw new ToolArgError('The arguments are larger than 64 KiB.');
      const copy: unknown = JSON.parse(json);
      if (typeof copy !== 'object' || copy === null || Array.isArray(copy))
        throw new ToolArgError('The arguments must be a JSON object.');
      return copy as Record<string, unknown>;
    },

    describe(args: unknown): Promise<ActionSummary> {
      const text = JSON.stringify(args, null, 2) ?? '{}';
      const capped = capText(o.redact(text), MAX_MCP_DIFF_CHARS);
      return Promise.resolve({
        summary,
        paths: [],
        diff: escapeForDisplay(capped.text).text,
        ...(capped.truncated ? { previewIncomplete: true } : {}),
      });
    },

    async run(args: unknown, ctx: ToolContext): Promise<ToolOutput> {
      if (ctx.signal.aborted) return fail('call cancelled');
      let state: string;
      try {
        state = host.state(server);
      } catch {
        state = 'failed';
      }
      if ((state === 'idle' || state === 'reconnecting') && host.reconnect !== undefined) {
        try {
          await host.reconnect(server, { signal: ctx.signal });
        } catch {
          // nothing the host says is shown: the state says what is the matter
        }
        if (ctx.signal.aborted) return fail('call cancelled');
        try {
          state = host.state(server);
        } catch {
          state = 'failed';
        }
      }
      if (state !== 'ready') return fail(NOT_READY[state] ?? 'server unavailable');
      let pinned: string | undefined;
      try {
        pinned = host.pinnedHash(server, tool);
      } catch {
        pinned = undefined;
      }
      if (pinned !== sha256) return fail('definition changed');
      let result: McpCallResult;
      try {
        result = await host.call(server, tool, args, { signal: ctx.signal });
      } catch (e) {
        return fail(failureText(e, ctx.signal.aborted));
      }
      return renderResult(result, {
        redact: o.redact,
        maxBytes: o.maxResultBytes,
        server,
        tool,
      });
    },
  };
}
