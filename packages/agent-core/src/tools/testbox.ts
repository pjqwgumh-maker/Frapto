// SPDX-License-Identifier: Apache-2.0
//
// Test support for the read-only tools: a real temporary directory tree (workspace, outside, home, Frapto home)
// and a ToolContext on top of a real Workspace. Not part of the package's public surface.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDirs } from '@frapto/relay-client';
import { DEFAULT_LIMITS, type Limits } from '../limits.js';
import type { ActionSummary, CheckpointHook, Tool, ToolContext, ToolOutput } from '../types.js';
import { Workspace, type WorkspaceOptions } from '../workspace.js';

export interface Box {
  base: string;
  /** The workspace root. */
  proj: string;
  outside: string;
  home: string;
  /** FRAPTO_HOME: lives INSIDE the workspace, so its run directory is something a search can walk into. */
  fh: string;
  cleanup(): void;
}

export function makeBox(): Box {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-rt-')));
  chmodSync(base, 0o700);
  const proj = join(base, 'proj');
  const outside = join(base, 'outside');
  const home = join(base, 'home');
  const fh = join(proj, 'fh');
  for (const d of [proj, outside, home, fh]) mkdirSync(d);
  return {
    base,
    proj,
    outside,
    home,
    fh,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

const noopCheckpoint: CheckpointHook = {
  beforeWrite: () => Promise.resolve(),
  afterWrite: () => Promise.resolve(),
  noteDirCreated: () => undefined,
  noteShell: () => undefined,
};

export async function openWorkspace(
  box: Box,
  extra: Partial<WorkspaceOptions> = {},
): Promise<Workspace> {
  return Workspace.open(box.proj, {
    dirs: resolveDirs({ FRAPTO_HOME: box.fh }, process.platform, box.home),
    home: box.home,
    env: {},
    ...extra,
  });
}

export async function makeCtx(
  box: Box,
  opts: {
    limits?: Partial<Limits>;
    signal?: AbortSignal;
    workspace?: Partial<WorkspaceOptions>;
  } = {},
): Promise<ToolContext> {
  const workspace = await openWorkspace(box, opts.workspace);
  return {
    workspace,
    signal: opts.signal ?? new AbortController().signal,
    cwd: box.proj,
    checkpoint: noopCheckpoint,
    limits: { ...DEFAULT_LIMITS, ...opts.limits },
    env: { passthrough: [] },
    turn: 1,
    toolCallId: 'call_test',
  };
}

/** A checkpoint hook that records what it was told (`log`), with optional behaviour per call. */
export function recordingCheckpoint(
  log: string[],
  over: Partial<CheckpointHook> = {},
): CheckpointHook {
  return {
    beforeWrite: (p) => {
      log.push(`before:${p}`);
      return Promise.resolve();
    },
    afterWrite: (p) => {
      log.push(`after:${p}`);
      return Promise.resolve();
    },
    noteDirCreated: (p) => {
      log.push(`dir:${p}`);
    },
    noteShell: () => undefined,
    ...over,
  };
}

/** What the loop does for a call that is approved: describe, then run with the fingerprint of the preview. */
export async function describeAndRun<A>(
  tool: Tool<A>,
  rawArgs: unknown,
  ctx: ToolContext,
): Promise<{ summary: ActionSummary; result: ToolOutput }> {
  const args = tool.parse(rawArgs);
  const summary = await tool.describe(args, ctx);
  const result = await tool.run(args, {
    ...ctx,
    ...(summary.fingerprint !== undefined ? { fingerprint: summary.fingerprint } : {}),
  });
  return { summary, result };
}
