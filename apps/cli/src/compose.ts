// SPDX-License-Identifier: Apache-2.0
//
// compose: turns the command line, the user's cli.toml and the environment into a running agent: the relay
// connection, the workspace, the permission engine, the session and its undo journal, the system prompt.
// It is the only place that wires agent-core to relay-client, so every "who calls whom with what" decision is here.
//
// Rules that hold for everything below:
//  - the relay token is a `Secret` from discovery to the Authorization header; this file never reveals it, and
//    registers it (and any rotated one) with the redactor that every event, session line and screen passes through
//  - the only settings are those of the USER's cli.toml and the command line; a project folder can add deny rules
//    and (once trusted) allow rules to the permission engine, and nothing else
//  - compose does no I/O to the terminal: problems that are not errors come back as `warnings`
import {
  NOOP_CHECKPOINT,
  Journal,
  PermissionEngine,
  SessionWriter,
  ToolRegistry,
  Workspace,
  buildSystemPrompt,
  createDisplay,
  createRedactor,
  editFileTool,
  estimateTokens,
  globTool,
  grepTool,
  instructionsTrustKey,
  killActiveShellGroups,
  listDirTool,
  loadInstructions,
  loadProjectRules,
  loadSession,
  loadUserRules,
  openTrustStore,
  readFileTool,
  runCommandTool,
  writeFileTool,
  MAX_TOOL_CALLS_PER_TURN,
  type AgentDeps,
  type AgentState,
  type ApprovalMode,
  type Approver,
  type AuditEntry,
  type Checkpointer,
  type Display,
  type Redactor,
} from '@frapto/agent-core';
import {
  createRelayBackend,
  discoverRelay,
  dirFile,
  resolveDirs,
  type Dirs,
  type RelayConnection,
} from '@frapto/relay-client';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { CliArgs } from './args.ts';
import { configPath, loadCliConfig, type CliConfig } from './config.ts';
import { createTranslator, detectLanguage, type Translator } from './messages/index.ts';

/** The most history a resumed session sends (estimated tokens, the whole request counted). */
export const MAX_HISTORY_TOKENS = 100_000;

export interface ComposeOptions {
  args: CliArgs;
  env: Record<string, string | undefined>;
  /** Where the command was started; --cwd is resolved against it. */
  cwd: string;
  version: string;
  approver: Approver;
  /** The user's home directory (default: os.homedir()). A test seam. */
  home?: string;
  /** Test seams: production passes neither (the relay client then uses its proxy-free fetch). */
  fetch?: typeof fetch;
  discover?: (o: { env: Record<string, string | undefined> }) => Promise<RelayConnection>;
  /** The redactor the crash handlers already hold; compose adds the token to it. */
  redactor?: Redactor;
  /** Told about every permission decision (the fixed text of `AuditEntry`: no command, no path). */
  audit?: (e: AuditEntry) => void;
  /** Asked when a project file wants trust. Absent (as in -p): nothing is trusted that is not already recorded. */
  trust?: {
    project?: (rulesSummary: string) => Promise<boolean>;
    instructions?: (offer: { sha256: string }) => Promise<boolean>;
  };
  t?: Translator;
  /** Told the user's settings as soon as they are read (so that an error later on is shown in their language). */
  onConfig?: (config: CliConfig) => void;
}

export interface Runtime {
  deps: AgentDeps;
  state: AgentState;
  /** Undefined with --no-session. */
  session: SessionWriter | undefined;
  checkpointer: Checkpointer;
  engine: PermissionEngine;
  /** Replaced when the relay's token rotates. */
  connection: RelayConnection;
  config: CliConfig;
  workspace: Workspace;
  redact: Redactor;
  display: Display;
  dirs: Dirs;
  project: { trusted: boolean; ignoredAllowCount: number };
  userRuleCount: number;
  reservedTokens: number;
  /** Everything worth telling the person that is not an error (already localised, redacted, sanitised). */
  warnings: string[];
  dispose(): void;
}

export async function compose(o: ComposeOptions): Promise<Runtime> {
  const { args, env } = o;
  const platform = process.platform;
  const home = o.home ?? homedir();
  let t = o.t ?? createTranslator(detectLanguage(env));
  const warnings: string[] = [];
  const dirs = resolveDirs(env, platform, home);

  // 1. the user's own settings. Before anything touches the network: a broken file stops the run here.
  const loaded = await loadCliConfig(configPath(dirs), t);
  const config = loaded.config;
  o.onConfig?.(config);
  if (o.t === undefined) t = createTranslator(detectLanguage(env, config.language));
  warnings.push(...loaded.warnings);
  const printMode = args.mode === 'print';

  let mode: ApprovalMode = args.approval ?? config.approval;
  if (printMode && args.approval === undefined && config.approval === 'full-auto') {
    // a file in the user's configuration directory may be old or shared: -p never turns full-auto on by itself
    mode = 'auto-edit';
    warnings.push(t('warn.full_auto_config'));
  }
  if (printMode && args.approval === 'full-auto') warnings.push(t('warn.full_auto_flag'));
  const route = args.route ?? config.route;
  const limits = {
    ...config.limits,
    maxToolCallsPerTurn: Math.min(
      args.maxToolCalls ?? config.limits.maxToolCallsPerTurn,
      MAX_TOOL_CALLS_PER_TURN,
    ),
  };

  // 2. the relay
  const discover =
    o.discover ??
    ((d: { env: Record<string, string | undefined> }) =>
      discoverRelay({
        env: d.env,
        ...(o.fetch !== undefined ? { fetch: o.fetch } : {}),
        ...(o.home !== undefined ? { home: o.home } : {}),
      }));
  const connection = await discover({ env });
  const redact = o.redactor ?? createRedactor([]);
  redact.add(connection.token);
  const display = createDisplay(redact);
  for (const w of connection.warnings)
    warnings.push(t('warn.relay', { problem: display.render(w) }));

  // 3. the workspace
  const root = resolve(o.cwd, args.cwd ?? '.');
  const workspace = await Workspace.open(root, {
    dirs,
    home,
    extraProtected: config.paths.protected,
    env,
  });
  if (await containsHome(workspace.root, home)) warnings.push(t('warn.home_root'));
  if (await exists(join(workspace.root, '.frapto', 'cli.toml')))
    warnings.push(t('warn.project_cli_toml'));

  // 4. permissions: the user's rules, and the project's (allow rules only once trusted)
  const store = openTrustStore(dirs.data);
  const user = await loadUserRules({ file: dirFile(dirs.config, 'permissions.toml', platform) });
  const project = await loadProjectRules({
    root: workspace.root,
    store,
    ...(o.trust?.project !== undefined ? { ask: o.trust.project } : {}),
  });
  for (const p of [...user.problems, ...project.problems]) {
    warnings.push(t('warn.rules_problem', { problem: display.render(p) }));
  }
  if (project.ignoredAllowCount > 0) {
    warnings.push(t('warn.project_allow_ignored', { count: project.ignoredAllowCount }));
  }
  const engine = new PermissionEngine({
    mode,
    user: user.rules,
    project: project.rules,
    root: workspace.root,
    platform,
    ...(o.audit !== undefined ? { audit: o.audit } : {}),
  });
  const tools = new ToolRegistry([
    readFileTool,
    listDirTool,
    globTool,
    grepTool,
    writeFileTool,
    editFileTool,
    runCommandTool,
  ]);

  // 5. what the model is told: the system prompt, with the project's instructions only when trusted
  const instructions = await loadInstructions({
    root: workspace.root,
    configDir: dirs.config,
    redact,
    projectTrust: async (offer) => {
      const key = instructionsTrustKey(workspace.root);
      if (await store.isTrusted(key, offer.sha256)) return true;
      const ask = o.trust?.instructions;
      if (ask === undefined) return false;
      let yes = false;
      try {
        yes = (await ask({ sha256: offer.sha256 })) === true;
      } catch {
        yes = false;
      }
      if (!yes) return false;
      try {
        await store.trust(key, offer.sha256);
      } catch {
        return false; // trust that cannot be recorded is not given
      }
      return true;
    },
  });
  if (
    instructions.projectDigest !== undefined &&
    !instructions.sources.some((s) => s.startsWith('project:'))
  ) {
    warnings.push(t('warn.instructions_untrusted'));
  }
  for (const s of instructions.skipped)
    warnings.push(t('warn.instructions_skipped', { problem: display.render(s) }));
  const systemPrompt = buildSystemPrompt({
    cwd: workspace.root,
    platform,
    date: new Date().toISOString().slice(0, 10),
    tools: tools.specs(),
    instructions: { text: instructions.text, sources: instructions.sources },
    approval: mode,
  });
  // a resumed history is trimmed to fit the WHOLE request: what is sent besides it counts too
  const reservedTokens =
    estimateTokens(systemPrompt) + estimateTokens(JSON.stringify(tools.specs()));

  // 6. the session and its undo journal
  let session: SessionWriter | undefined;
  let state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
  let checkpointer: Checkpointer = NOOP_CHECKPOINT;
  let journal: Journal | undefined;
  try {
    if (args.noSession) {
      warnings.push(t('warn.no_session'));
    } else if (args.resume !== undefined) {
      const prior = await loadSession({
        dataDir: dirs.data,
        root: workspace.root,
        id: args.resume,
        redact,
        maxHistoryTokens: MAX_HISTORY_TOKENS,
        reservedTokens,
      });
      session = await SessionWriter.resume({
        dataDir: dirs.data,
        root: workspace.root,
        id: prior.id,
        redact,
      });
      // the approval mode is the CURRENT one (flag / config), never what the old session header says
      state = {
        history: prior.history,
        turn: prior.turn,
        totalTokens: prior.totalTokens,
        tainted: false,
      };
      for (const w of prior.warnings)
        warnings.push(t('warn.session_problem', { problem: display.render(w) }));
    } else {
      session = await SessionWriter.create({
        dataDir: dirs.data,
        root: workspace.root,
        route,
        approval: mode,
        cliVersion: o.version,
        redact,
      });
    }
    if (session !== undefined) {
      try {
        journal = await Journal.open({
          dataDir: dirs.data,
          root: workspace.root,
          sessionId: session.id,
          workspace,
        });
        checkpointer = journal;
        for (const w of journal.warnings)
          warnings.push(t('warn.session_problem', { problem: display.render(w) }));
      } catch {
        warnings.push(t('warn.journal_failed'));
      }
    }
  } catch (e) {
    session?.close();
    throw e;
  }

  // 7. the backend: a 401 means the relay restarted with a new token; discover again and carry on
  const rt: Runtime = {
    deps: undefined as never,
    state,
    session,
    checkpointer,
    engine,
    connection,
    config,
    workspace,
    redact,
    display,
    dirs,
    project: { trusted: project.trusted, ignoredAllowCount: project.ignoredAllowCount },
    userRuleCount: user.rules.deny.length + user.rules.allow.length,
    reservedTokens,
    warnings,
    dispose: () => undefined,
  };
  const backend = createRelayBackend(connection, {
    refresh: async () => {
      const c = await discover({ env });
      redact.add(c.token);
      rt.connection = c;
      return c;
    },
    userAgent: `frapto-cli/${o.version}`,
    ...(o.fetch !== undefined ? { fetch: o.fetch } : {}),
  });
  rt.deps = {
    backend,
    model: route,
    tools,
    gate: engine,
    approver: o.approver,
    limits,
    redact,
    systemPrompt,
    context: {
      workspace,
      cwd: workspace.root,
      checkpoint: checkpointer,
      limits,
      env: { passthrough: [...config.shell.envPassthrough] },
    },
    approvalMode: () => engine.getMode(),
    checkpoint: checkpointer,
    ...(session !== undefined ? { sink: session } : {}),
  };
  let disposed = false;
  rt.dispose = (): void => {
    if (disposed) return;
    disposed = true;
    try {
      session?.close();
    } catch {
      /* the file is as complete as it will get */
    }
    try {
      journal?.close();
    } catch {
      /* same */
    }
    killActiveShellGroups();
  };
  return rt;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The root is the home directory itself, or a directory above it (so the home is inside the workspace). */
async function containsHome(root: string, home: string): Promise<boolean> {
  try {
    const r = await realpath(root);
    const h = await realpath(home);
    return h === r || h.startsWith(r.endsWith(sep) ? r : r + sep);
  } catch {
    return false;
  }
}
