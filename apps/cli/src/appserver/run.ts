// SPDX-License-Identifier: Apache-2.0
//
// `frapto app-server` as the program runs it: the real composition root for every session, the audit log for every
// answer to an approval, and the process wiring of lifecycle.ts. Standard output is the frame sink the stdout guard
// handed over (hygiene.ts); nothing here writes anywhere else.
import type { ApprovalMode, Redactor } from '@frapto/agent-core';
import { dirFile } from '@frapto/relay-client';
import type { RelayConnection } from '@frapto/relay-client';
import { openAuditLog } from '../audit.ts';
import type { CliArgs } from '../args.ts';
import { compose, resolveLocations } from '../compose.ts';
import { runAppServer, type AppServerIo } from './lifecycle.ts';
import type { ComposeRequest } from './server.ts';

export interface RunAppServerModeOptions {
  args: CliArgs;
  env: Record<string, string | undefined>;
  version: string;
  io: AppServerIo;
  redact: Redactor;
  /** Test seams (see compose). */
  home?: string;
  fetch?: typeof fetch;
  discover?: (o: { env: Record<string, string | undefined> }) => Promise<RelayConnection>;
}

export function runAppServerMode(o: RunAppServerModeOptions): Promise<number> {
  // where things are: refused before anything is read when the environment names a relative place
  const loc = resolveLocations(o.env, o.home);
  let auditSession: string | undefined;
  const writeAudit = openAuditLog({
    file: dirFile(loc.dirs.data, 'audit.log', process.platform),
    session: () => auditSession,
    redact: o.redact,
  });
  return runAppServer({
    io: o.io,
    args: o.args,
    env: o.env,
    version: o.version,
    redact: o.redact,
    ...(o.home !== undefined ? { home: o.home } : {}),
    ...(o.discover !== undefined ? { discover: o.discover } : {}),
    audit: (e) => {
      auditSession = e.sessionId;
      writeAudit({
        tool: e.tool,
        decision: e.decision === 'reject' ? 'deny' : 'allow',
        cause: `approval answered: ${e.decision} (${e.cause})`,
        mode: e.mode as ApprovalMode,
        tainted: e.tainted,
      });
    },
    composeFor: (req: ComposeRequest) =>
      compose({
        // what the client may choose is in `req`; everything else is the person's own configuration
        args: {
          mode: 'app-server',
          outputFormat: 'text',
          noSession: false,
          verbose: false,
          debug: o.args.debug,
          ...(req.approvalMode !== undefined ? { approval: req.approvalMode } : {}),
          ...(req.route !== undefined ? { route: req.route } : {}),
          ...(req.resume !== undefined ? { resume: req.resume } : {}),
        },
        env: o.env,
        cwd: req.cwd,
        version: o.version,
        approver: req.approver,
        redactor: o.redact,
        ...(o.home !== undefined ? { home: o.home } : {}),
        ...(o.fetch !== undefined ? { fetch: o.fetch } : {}),
        ...(o.discover !== undefined ? { discover: o.discover } : {}),
      }),
  });
}
