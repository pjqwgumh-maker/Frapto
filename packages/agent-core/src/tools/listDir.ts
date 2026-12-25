// SPDX-License-Identifier: Apache-2.0
//
// `list_dir`: the entries of one directory. Names only (no sizes, no times, no link targets: a target can lead
// anywhere and is nobody's business here). Symbolic links are marked and never followed. Protected entries are
// left out and counted, so the listing of a directory that contains the Frapto run directory does not reveal
// more than that "1 protected entry" exists.

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ToolArgError,
  type ActionSummary,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from '../types.js';
import {
  ABORTED_TEXT,
  LineBudget,
  argsObject,
  bodyBudget,
  describedPath,
  optionalString,
  plural,
  resolveDirForRead,
  safeName,
} from './common.js';
import { describeFsError, isFraptoTempName } from './fsutil.js';
import { listDirectory, MAX_DIR_ENTRIES } from './walk.js';

/** Entries one `list_dir` result shows. */
export const LIST_DIR_MAX_ENTRIES = 1000;

interface ListDirArgs {
  path?: string;
}

const SUFFIX: Record<string, string> = { dir: '/', symlink: '@', special: '' };

export const listDirTool: Tool<ListDirArgs> = {
  name: 'list_dir',
  description:
    'List the entries of one directory (not recursive), sorted by name, one per line. A directory ends in `/`, ' +
    'a symbolic link in `@` (links are never followed). At most 1000 entries are shown; the footer gives the ' +
    'total. Protected entries (secrets, SSH keys, Frapto configuration) are not shown and are counted in the ' +
    'footer. `path` is relative to the workspace root or absolute (default: the workspace root). For a tree ' +
    'use glob; to read a file use read_file.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory to list. Default: the workspace root.',
      },
    },
    additionalProperties: false,
  },
  kind: 'read',
  trust: 'local',
  parse(args: unknown): ListDirArgs {
    const o = argsObject(args, ['path']);
    const path = optionalString(o, 'path');
    if (path === '') throw new ToolArgError('"path" must not be empty');
    return path === undefined ? {} : { path };
  },
  async describe(args: ListDirArgs, ctx: ToolContext): Promise<ActionSummary> {
    const where = args.path ?? '.';
    return { summary: `List ${where}`, paths: [await describedPath(ctx, where)] };
  },
  async run(args: ListDirArgs, ctx: ToolContext): Promise<ToolOutput> {
    if (ctx.signal.aborted) return { content: ABORTED_TEXT, isError: true };
    const start = await resolveDirForRead(ctx, args.path ?? '.');
    if (!start.ok) return { content: start.error, isError: true };
    const dir = start.verdict.real;
    await ctx.workspace.prepare();

    let listing: Awaited<ReturnType<typeof listDirectory>>;
    try {
      listing = await listDirectory(dir);
    } catch (e) {
      return { content: `the directory cannot be listed: ${describeFsError(e)}`, isError: true };
    }
    // plain name order (listDirectory sorts directories as `name/`, which is the order a walk needs)
    const entries = [...listing.entries].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    const budget = new LineBudget(bodyBudget(ctx.limits.maxToolResultChars));
    let shown = 0;
    let hidden = 0;
    let temps = 0;
    let total = 0;
    let stoppedBy: 'count' | 'output' | undefined;
    for (const ent of entries) {
      if (ctx.signal.aborted) return { content: ABORTED_TEXT, isError: true };
      const real = join(dir, ent.name);
      if (ent.kind === 'file' && isFraptoTempName(ent.name)) {
        temps++; // what an interrupted write left behind: not content
        continue;
      }
      if (ctx.workspace.isProtectedPath(real)) {
        hidden++;
        continue;
      }
      if (ent.kind === 'file') {
        try {
          const st = await lstat(real, { bigint: true });
          if (ctx.workspace.isProtectedFile(real, st)) {
            hidden++;
            continue;
          }
        } catch {
          // gone since it was listed: not shown
          continue;
        }
      }
      total++;
      if (stoppedBy !== undefined) continue;
      if (shown >= LIST_DIR_MAX_ENTRIES) {
        stoppedBy = 'count';
        continue;
      }
      if (!budget.add(safeName(ent.name) + (SUFFIX[ent.kind] ?? ''))) {
        stoppedBy = 'output';
        continue;
      }
      shown++;
    }

    const lines =
      budget.lines.length > 0
        ? [...budget.lines]
        : [hidden > 0 ? '(no entries to show)' : '(empty directory)'];
    const totalText = listing.capped ? `at least ${total}` : String(total);
    if (stoppedBy === 'count') {
      lines.push(`[truncated: showing the first ${shown} of ${totalText} entries]`);
    } else if (stoppedBy === 'output') {
      lines.push(
        `[truncated: showing the first ${shown} of ${totalText} entries (output size limit)]`,
      );
    } else if (listing.capped) {
      lines.push(
        `[truncated: the directory has more than ${MAX_DIR_ENTRIES} entries; some are not listed]`,
      );
    }
    if (hidden > 0)
      lines.push(`[${plural(hidden, 'protected entry', 'protected entries')} not shown]`);
    if (temps > 0)
      lines.push(`[${plural(temps, 'unfinished write file')} (.frapto-*.tmp) not shown]`);
    return { content: lines.join('\n') };
  },
};
