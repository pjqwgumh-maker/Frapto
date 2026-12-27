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
  McpManager,
  PermissionEngine,
  SessionWriter,
  ToolRegistry,
  Workspace,
  buildSystemPrompt,
  createDisplay,
  createRedactor,
  createSessionSpend,
  detectSandboxPinned,
  editFileTool,
  estimateTokens,
  forgetContextObservation,
  generateImageTool,
  generateVideoTool,
  globTool,
  grepTool,
  instructionsTrustKey,
  isTurnInProgress,
  killShellGroupsOf,
  listDirTool,
  loadInstructions,
  loadProjectRules,
  loadSession,
  loadUserRules,
  markFromEnv,
  newChildMark,
  openTrustStore,
  planSandbox,
  readFileTool,
  resolveSandbox,
  runCommandTool,
  selfTest,
  findSandboxTool,
  writeFileTool,
  MAX_TOOL_CALLS_PER_TURN,
  type AgentDeps,
  type AgentState,
  type ApprovalMode,
  type Approver,
  type AuditEntry,
  type Checkpointer,
  type Display,
  type McpLauncher,
  type McpServerSpec,
  type McpStartResult,
  type MediaPort,
  type SessionSpend,
  type ProjectInstructionsOffer,
  type Redactor,
  type SandboxKind,
  type SandboxStatus,
  type Tool,
  type ToolContext,
  type TrustStore,
} from '@frapto/agent-core';
import {
  RelayHttpError,
  createMediaClient,
  createRelayBackend,
  discoverRelay,
  dirFile,
  resolveDirs,
  type Dirs,
  type MediaClient,
  type RelayConnection,
} from '@frapto/relay-client';
import { existsSync, readdirSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, basename, resolve, sep } from 'node:path';
import { UsageError, type CliArgs } from './args.ts';
import { openAuditLog } from './audit.ts';
import {
  ConfigError,
  configPath,
  contextSettings as toContextSettings,
  loadCliConfig,
  type CliConfig,
} from './config.ts';
import {
  createTranslator,
  detectLanguage,
  type MessageKey,
  type Translator,
} from './messages/index.ts';
import { relayListsRoute } from './routeCheck.ts';

export type ReloadResult = { ok: false } | { ok: true; warnings: string[] };

/** The most history a resumed session sends (estimated tokens, the whole request counted), whatever the window. */
export const MAX_HISTORY_TOKENS = 100_000;

/** What a resumed session may send: 80% of the configured window, never more than MAX_HISTORY_TOKENS. */
export function maxHistoryTokens(windowTokens: number): number {
  return Math.min(MAX_HISTORY_TOKENS, Math.floor(windowTokens * 0.8));
}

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
    /** `offer` is what a yes is recorded as (the store's key and the file's digest). */
    project?: (rulesSummary: string, offer: { key: string; sha256: string }) => Promise<boolean>;
    /** The offer as the loader made it (labels, sizes, an escaped preview) and the store's key. */
    instructions?: (offer: ProjectInstructionsOffer & { key: string }) => Promise<boolean>;
  };
  t?: Translator;
  /**
   * Test seam: how the shell sandbox is detected. Production passes nothing: the real tool is looked for in the fixed
   * system directories and tried once with the self-test. Called at most once per compose, never when the mode is off.
   */
  sandbox?: { detect(): Promise<{ status: SandboxStatus; bin: string | undefined }> };
  /**
   * Test seam: more built-in tools, registered after the seven that compose knows. They are `reservedNames` for the MCP
   * tools like any other built-in (the names are read from the registry). Production passes nothing.
   */
  tools?: readonly Tool[];
  /** Test seam: how an MCP server is started (a test that wants to see the options a server is given). Production passes nothing. */
  mcp?: { launch?: McpLauncher };
  /**
   * The MCP servers are not started before this settles (a rejection counts as settled), and not at all when the
   * session ends first. A host that replaces a runtime by another one (the TUI) passes the moment the old servers have
   * stopped, so that the old and the new never run side by side.
   */
  mcpAfter?: Promise<void>;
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
  /** Where trust is recorded (for a person who decides later, in the interactive mode). */
  trustStore: TrustStore;
  userRuleCount: number;
  /**
   * The shell sandbox of this session, decided once at start: `mode` is cli.toml's, `status` what can honestly be said
   * (`off`, `active` after the self-test, or `unavailable` with the reason). It does not change while the session runs.
   */
  sandbox: { status: SandboxStatus; mode: 'off' | 'auto' | 'required' };
  /**
   * The MCP servers of the user's cli.toml, started in the background by compose (the tools join `deps.tools` as soon
   * as each start is over). Undefined when no server is configured: nothing was made and nothing runs. `status()`
   * and `onStatus()` are what the display shows (Task 13); `stop()` ends every server (Task 12b: every exit path).
   */
  mcp: McpManager | undefined;
  /**
   * Settles (never rejects) when the servers have been started and their tools registered: with the lines that start
   * told the person (localised, sanitised; they are also in `warnings`). Resolves at once, with none, when there is no
   * server, and after `dispose()`. A caller that needs the tools (a `-p` run) awaits it; one that must not wait (the
   * TUI) does not.
   */
  mcpReady: Promise<string[]>;
  /**
   * Told (localised, sanitised) when something about the MCP servers changes after the start: a reconnect blocked tools
   * whose definition changed. The line is also appended to `warnings`. Returns the way to stop listening. A listener
   * that throws is ignored. Nothing is told after `dispose()`.
   */
  onMcpWarning(cb: (line: string) => void): () => void;
  /**
   * What a request carries besides the history, in estimated tokens: the system prompt and the tool specs. It grows
   * when MCP tools join the registry. (A resumed history is trimmed at compose time, before any MCP tool is known; the
   * 20 % the window keeps free and the loop's own compaction, which counts the live tool list, are what cover them.)
   */
  reservedTokens: number;
  /**
   * Changes the approval mode of the running session: the engine decides by it from the next request on, and the
   * system prompt (which tells the model the mode) is rebuilt for the next turn.
   */
  setApproval(mode: ApprovalMode): void;
  /** The route (model) the next turn asks the relay for. */
  setRoute(route: string): void;
  /**
   * Replaces the history of the running session with what the session file says (after `/undo`, which changes the
   * file, and compaction, which the history cannot undo by itself). The turn counter and the token total stay (turn
   * numbers are never reused). Nothing is cut to fit (a resume does that once; what a reload cuts is what the
   * history already lacked). `ok` is false, and nothing changes, when there is no session file, when a turn is
   * running, or when the file cannot be read. `warnings` are the problems the file has that the person was not
   * already told when the session was opened (localised, sanitised).
   */
  reloadHistory(): Promise<ReloadResult>;
  /** Everything worth telling the person that is not an error (already localised, redacted, sanitised). */
  warnings: string[];
  dispose(): void;
}

/** Variables that name where Frapto keeps things (or where $HOME is): an absolute path or nothing ("" is unset). */
const DIR_VARS = ['FRAPTO_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'HOME'];
const WIN_DIR_VARS = ['FRAPTO_HOME', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE'];

/** The account's own home directory (passwd), when it can be told and is absolute. */
function accountHome(): string | undefined {
  try {
    const h = userInfo().homedir;
    return typeof h === 'string' && isAbsolute(h) ? h : undefined;
  } catch {
    return undefined;
  }
}

/** A path that may not exist yet, as its real self: the real path of the deepest existing ancestor plus the rest. */
async function realish(p: string): Promise<string> {
  const rest: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return join(await realpath(cur), ...rest);
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      rest.unshift(basename(cur));
      cur = up;
    }
  }
}

const isInside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

const isLoopbackHost = (host: string): boolean =>
  host === 'localhost' || host === '[::1]' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);

/**
 * Where things are: nothing is read before these are known to be absolute, real places outside the project.
 * A relative or "~" value would make the current directory (the project!) the user's configuration directory.
 * Throws `ConfigError('bad_env_dir')`.
 */
export function resolveLocations(
  env: Record<string, string | undefined>,
  homeOverride?: string,
): { home: string; extraHomes: string[]; dirs: Dirs } {
  const platform = process.platform;
  for (const name of platform === 'win32' ? WIN_DIR_VARS : DIR_VARS) {
    const v = env[name];
    if (v !== undefined && v !== '' && !isAbsolute(v))
      throw new ConfigError('bad_env_dir', { name });
  }
  let home: string;
  if (homeOverride !== undefined) home = homeOverride;
  else if (platform === 'win32') home = homedir();
  else {
    const fromEnv = env['HOME'];
    const found = fromEnv !== undefined && fromEnv !== '' ? fromEnv : accountHome();
    if (found === undefined) throw new ConfigError('bad_env_dir', { name: 'HOME' });
    home = found;
  }
  const pwHome = accountHome();
  const extraHomes = pwHome !== undefined && pwHome !== home ? [pwHome] : [];
  const dirs = resolveDirs(env, platform, home);
  return { home, extraHomes, dirs };
}

/**
 * The media spending ledger of this PROCESS. A `/trust` recompose resuming the same session, a swap for /new, /resume or a
 * changed model, all build a new Runtime: a ledger per Runtime would start again at 0 in the middle of a session. A new
 * process (a restart, `frapto` started again with --resume) starts again at 0: nothing is written to disk.
 */
let processSpend: { cap: number; ledger: SessionSpend } | undefined;
export function mediaSpendFor(cap: number): SessionSpend {
  if (processSpend === undefined || processSpend.cap !== cap) {
    processSpend = { cap, ledger: createSessionSpend(cap) };
  }
  return processSpend.ledger;
}
/** For tests only: a new process, as far as the ledger is concerned. */
export function resetMediaSpendForTests(): void {
  processSpend = undefined;
}

export async function compose(o: ComposeOptions): Promise<Runtime> {
  const { args, env } = o;
  const platform = process.platform;
  let t = o.t ?? createTranslator(detectLanguage(env));
  const warnings: string[] = [];

  // 0. where things are (see resolveLocations).
  const { home, extraHomes, dirs } = resolveLocations(env, o.home);

  const root = resolve(o.cwd, args.cwd ?? '.');
  let realRoot: string;
  try {
    realRoot = await realpath(root);
    if (!(await stat(realRoot)).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new UsageError('bad_cwd', { name: '--cwd' });
  }
  for (const [what, dir] of [
    ['configuration', dirs.config],
    ['data', dirs.data],
  ] as const) {
    if (isInside(await realish(dir), realRoot)) throw new ConfigError('dir_in_workspace', { what });
  }

  const redact = o.redactor ?? createRedactor([]);
  const display = createDisplay(redact);

  // 1. the user's own settings and rules. Before anything touches the network: a broken file stops the run here.
  const loaded = await loadCliConfig(configPath(dirs), t, realRoot);
  const config = loaded.config;
  o.onConfig?.(config);
  if (o.t === undefined) t = createTranslator(detectLanguage(env, config.language));
  warnings.push(...loaded.warnings);
  const user = await loadUserRules({ file: dirFile(dirs.config, 'permissions.toml', platform) });
  // a problem in the user's own rules is an error, not a warning: with the file ignored its DENY rules are gone too,
  // and in -p nobody is there to read a warning
  if (user.problems.length > 0) {
    throw new ConfigError('user_rules', {
      problem: display.render(user.problems.join('; ')).slice(0, 400),
    });
  }
  const printMode = args.mode === 'print';

  let mode: ApprovalMode = args.approval ?? config.approval;
  if (printMode && args.approval === undefined && config.approval === 'full-auto') {
    // a file in the user's configuration directory may be old or shared: -p never turns full-auto on by itself
    mode = 'auto-edit';
    warnings.push(t('warn.full_auto_config'));
  }
  if (printMode && args.approval === 'full-auto') warnings.push(t('warn.full_auto_flag'));
  const route = args.route ?? config.route;
  // loadCliConfig already refused a [context] that cannot work, so this does not throw
  const ctxSettings = toContextSettings(config.context);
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
  redact.add(connection.token);
  for (const w of connection.warnings)
    warnings.push(t('warn.relay', { problem: display.render(w) }));
  if (connection.source === 'env') {
    // the environment beats relay.json: say where prompts and file excerpts are going when that is not this machine
    let host = '';
    try {
      host = new URL(connection.baseUrl).host;
    } catch {
      host = '';
    }
    const name = host.replace(/:\d+$/, '');
    if (host !== '' && !isLoopbackHost(name))
      warnings.push(t('warn.env_relay', { host: display.render(host) }));
  }

  // the summary route is the person's own setting (the file is theirs alone): look once whether the relay knows it
  const sumRoute = config.context.summarizerRoute;
  if (sumRoute !== undefined && (await relayListsRoute(connection, sumRoute, o.fetch)) === false)
    warnings.push(t('warn.summarizer_route_unknown', { route: display.render(sumRoute) }));

  // 3. the workspace
  let workspace: Workspace;
  try {
    workspace = await Workspace.open(root, {
      dirs,
      home,
      extraHomes,
      extraProtected: config.paths.protected,
      env,
    });
  } catch {
    throw new UsageError('bad_cwd', { name: '--cwd' });
  }
  for (const h of [home, ...extraHomes]) {
    if (await containsHome(workspace.root, h)) {
      warnings.push(t('warn.home_root'));
      break;
    }
  }
  if (await exists(join(workspace.root, '.frapto', 'cli.toml')))
    warnings.push(t('warn.project_cli_toml'));

  // 3b. the shell sandbox: detected ONCE (not at all when it is off), planned for this workspace, then fixed for the session
  const sandboxMode = config.sandbox.mode;
  const sandboxCtx: NonNullable<ToolContext['sandbox']> = {
    status: { state: 'off' },
    mode: sandboxMode,
  };
  // what a server's own profile is made of (set when a sandbox was found and the shell's plan accepted it)
  let mcpSandbox:
    | {
        kind: SandboxKind;
        bin: string;
        home: string;
        extraHomes: string[];
        roots: string[];
      }
    | undefined;
  if (sandboxMode !== 'off') {
    const detected = await (
      o.sandbox?.detect ??
      (() =>
        detectSandboxPinned({
          platform,
          which: (name) => findSandboxTool(name),
          selfTest: (kind, bin) => selfTest(kind, { bin }),
        }))
    )();
    // real paths: a symlink to the home directory or to a Frapto directory must not look harmless
    const real = async (ps: readonly string[]): Promise<string[]> =>
      Promise.all(ps.map((p) => realish(p)));
    const root = workspace.root;
    const plan = planSandbox({
      mode: sandboxMode,
      detected,
      config: config.sandbox,
      root,
      home: (await real([home]))[0] as string,
      extraHomes: await real(extraHomes),
      protectedRoots: await real([dirs.config, dirs.data, dirs.run]),
      extraProtect: workspace.protectedLocations().filter((p) => isInside(p, root) && p !== root),
      exists: existsSync,
      list: (dir) => readdirSync(dir),
    });
    sandboxCtx.status = plan.status;
    if (plan.use === 'sandbox') sandboxCtx.resolved = plan.sandbox;
    if (
      plan.use === 'sandbox' &&
      detected.status.state === 'active' &&
      detected.bin !== undefined
    ) {
      mcpSandbox = {
        kind: detected.status.kind,
        bin: detected.bin,
        home: (await real([home]))[0] as string,
        extraHomes: await real(extraHomes),
        roots: await real([dirs.config, dirs.data, dirs.run]),
      };
    }
    if (plan.status.state === 'unavailable') {
      warnings.push(
        t(plan.use === 'refuse' ? 'warn.sandbox_required_none' : 'warn.sandbox_none', {
          reason: plan.status.reason,
        }),
      );
    }
  }

  // 4. permissions: the user's rules (loaded above) and the project's (allow rules only once trusted)
  let session: SessionWriter | undefined;
  const store = openTrustStore(dirs.data);
  const project = await loadProjectRules({
    root: workspace.root,
    store,
    ...(o.trust?.project !== undefined ? { ask: o.trust.project } : {}),
  });
  for (const p of project.problems) {
    warnings.push(t('warn.rules_problem', { problem: display.render(p) }));
  }
  // where a person can decide (the interactive mode passes the callbacks), the warning says how
  const canAsk = o.trust !== undefined;
  if (project.ignoredAllowCount > 0) {
    warnings.push(
      t(canAsk ? 'warn.project_allow_ignored_ask' : 'warn.project_allow_ignored', {
        count: project.ignoredAllowCount,
      }),
    );
  }
  const engine = new PermissionEngine({
    mode,
    user: user.rules,
    project: project.rules,
    root: workspace.root,
    platform,
    // shell commands are read as text: the engine matches their words (wildcards too) against these
    homes: [home, ...extraHomes],
    protectedPaths: [...workspace.protectedLocations(), dirs.config, dirs.data, dirs.run],
    audit:
      o.audit ??
      openAuditLog({
        file: dirFile(dirs.data, 'audit.log', platform),
        session: () => session?.id,
        redact,
      }),
  });
  const shellOwner = {};
  const mcpOwner = {};
  const toldNotSandboxed = new Set<string>();
  const childMark = markFromEnv(o.env);
  const tools = new ToolRegistry([
    readFileTool,
    listDirTool,
    globTool,
    grepTool,
    writeFileTool,
    editFileTool,
    runCommandTool,
    // they spend money: only when the person turned them on in their own cli.toml (they always ask, see their files)
    ...(config.media.enabled ? [generateImageTool, generateVideoTool] : []),
    ...(o.tools ?? []),
  ]);

  if (config.media.enabled) {
    warnings.push(
      t('warn.media_on', {
        dir: display.render(config.media.outputDir),
        image: config.media.imageMaxCostUsd.toFixed(2),
        video: config.media.videoMaxCostUsd.toFixed(2),
        session: config.media.sessionMaxCostUsd.toFixed(2),
      }),
    );
  }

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
        yes = (await ask({ ...offer, key })) === true;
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
  // said once, in the person's language: the loader's own English line about the same thing is dropped
  const untrusted =
    instructions.projectDigest !== undefined &&
    !instructions.sources.some((s) => s.startsWith('project:'));
  if (untrusted) {
    warnings.push(t(canAsk ? 'warn.instructions_untrusted_ask' : 'warn.instructions_untrusted'));
  }
  for (const s of instructions.skipped) {
    if (untrusted && /not trusted yet$/.test(s)) continue;
    warnings.push(t('warn.instructions_skipped', { problem: display.render(s) }));
  }
  const promptParts = {
    cwd: workspace.root,
    platform,
    date: new Date().toISOString().slice(0, 10),
    tools: tools.specs(),
    instructions: { text: instructions.text, sources: instructions.sources },
    // the servers' tools join after this text is made (and the text stays the same all session): when the user
    // configured servers, the prompt says what their tools and results are, whichever of them start
    mcp: config.mcp.servers.some((x) => x.enabled),
  };
  const systemPrompt = buildSystemPrompt({ ...promptParts, approval: mode });
  // a resumed history is trimmed to fit the WHOLE request: what is sent besides it counts too
  const reservedTokens =
    estimateTokens(systemPrompt) + estimateTokens(JSON.stringify(tools.specs()));

  // 6. the session and its undo journal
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
        maxHistoryTokens: maxHistoryTokens(config.context.windowTokens),
        summaryMaxTokens: ctxSettings.summaryMaxTokens,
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
        // the taint of the old conversation comes back with it (an mcp result may be in it): never "clean" on resume
        tainted: prior.tainted,
        // where the messages came from and what the history starts with: what a later compaction record needs
        trace: prior.trace,
        ...(prior.summary !== undefined ? { summary: prior.summary } : {}),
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
    trustStore: store,
    userRuleCount: user.rules.deny.length + user.rules.allow.length,
    sandbox: { status: sandboxCtx.status, mode: sandboxMode },
    mcp: undefined,
    mcpReady: Promise.resolve([]),
    onMcpWarning: () => () => undefined,
    reservedTokens,
    setApproval: () => undefined,
    setRoute: () => undefined,
    reloadHistory: () => Promise.resolve({ ok: false }),
    warnings,
    dispose: () => undefined,
  };
  rt.setApproval = (m: ApprovalMode): void => {
    engine.setMode(m);
    rt.deps = { ...rt.deps, systemPrompt: buildSystemPrompt({ ...promptParts, approval: m }) };
  };
  rt.setRoute = (r: string): void => {
    rt.deps = { ...rt.deps, model: r };
  };
  rt.reloadHistory = async (): Promise<ReloadResult> => {
    const no: ReloadResult = { ok: false };
    const sid = rt.session?.id;
    // the loop holds indexes into the history while a turn runs: nothing may replace it meanwhile
    if (sid === undefined || isTurnInProgress(rt.state)) return no;
    try {
      // The history in memory may have been cut when the session was resumed (the oldest turns did not fit). What was
      // cut stays out: the first message the history holds is where the reload starts. Nothing else is cut, so a long
      // conversation that grew live is not shortened by an /undo.
      const first = rt.state.trace?.seqs.find((n) => n > 0);
      const fresh = await loadSession({
        dataDir: dirs.data,
        root: workspace.root,
        id: sid,
        redact,
        summaryMaxTokens: ctxSettings.summaryMaxTokens,
        ...(first !== undefined ? { keepFromSeq: first } : {}),
      });
      // a turn may have started while the file was read
      if (isTurnInProgress(rt.state)) return no;
      const st = rt.state;
      st.history = fresh.history;
      st.trace = fresh.trace;
      if (fresh.summary !== undefined) st.summary = fresh.summary;
      else delete st.summary;
      forgetContextObservation(st);
      // what was already said when the session was opened is not said again
      const said = new Set(warnings);
      const news = fresh.warnings
        .map((w) => t('warn.session_problem', { problem: display.render(w) }))
        .filter((w) => !said.has(w));
      return { ok: true, warnings: news };
    } catch {
      return no;
    }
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
  // The media client reads the connection when it is used: a relay that restarted (a new token) is found again
  // after a 401, which the relay answers before it does anything (so nothing is billed and a second try is safe).
  const mediaClient = (): MediaClient =>
    createMediaClient({
      baseUrl: rt.connection.baseUrl,
      token: rt.connection.token,
      ...(o.fetch !== undefined ? { fetch: o.fetch } : {}),
    });
  const rediscover = async (): Promise<void> => {
    const c = await discover({ env });
    redact.add(c.token);
    rt.connection = c;
  };
  // Only a 401 (the relay checks the token before it does anything: nothing was billed) finds the relay again and
  // asks once more. Any other error, a 5xx above all, is the caller's: a paid POST is never sent a second time here.
  const refreshed = async <T>(call: (c: MediaClient) => Promise<T>): Promise<T> => {
    try {
      return await call(mediaClient());
    } catch (e) {
      if (!(e instanceof RelayHttpError) || e.status !== 401) throw e;
      await rediscover();
      return call(mediaClient());
    }
  };
  // A download is not asked again here: the failed call removed the empty file it was given. After a 401 the relay is
  // found again and the error goes on; the tool (saveDownload) makes a new empty file and asks once more.
  const refreshedOnce = async <T>(call: (c: MediaClient) => Promise<T>): Promise<T> => {
    try {
      return await call(mediaClient());
    } catch (e) {
      if (e instanceof RelayHttpError && e.status === 401)
        await rediscover().catch(() => undefined);
      throw e;
    }
  };
  const media: MediaPort | undefined = config.media.enabled
    ? {
        client: {
          generateImage: (r, s) => refreshed((c) => c.generateImage(r, s)),
          estimateVideo: (r, s) => refreshed((c) => c.estimateVideo(r, s)),
          submitVideo: (r, s) => refreshed((c) => c.submitVideo(r, s)),
          getJob: (id, s) => refreshed((c) => c.getJob(id, s)),
          cancelJob: (id, s) => refreshed((c) => c.cancelJob(id, s)),
          downloadFile: (id, d) => refreshedOnce((c) => c.downloadFile(id, d)),
        },
        imageModel: config.media.imageModel,
        videoRoute: config.media.videoRoute,
        outputDir: config.media.outputDir,
        imageMaxCostUsd: config.media.imageMaxCostUsd,
        videoMaxCostUsd: config.media.videoMaxCostUsd,
        videoMaxWaitMs: config.media.videoMaxWaitMs,
        sessionMaxCostUsd: config.media.sessionMaxCostUsd,
        spend: mediaSpendFor(config.media.sessionMaxCostUsd),
        display,
      }
    : undefined;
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
      shellOwner,
      sandbox: sandboxCtx,
      ...(media !== undefined ? { media } : {}),
      // set by whoever started this process (`spawnAppServer`), only when it passes the check
      ...(childMark !== undefined ? { childMark } : {}),
    },
    approvalMode: () => engine.getMode(),
    checkpoint: checkpointer,
    compaction: { settings: ctxSettings },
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
    // only this session's commands: the process may hold other sessions (the app-server); the program's own end
    // (main.ts, bin.ts, the exit hook) still ends every command
    try {
      killShellGroupsOf(shellOwner);
    } finally {
      // nothing of the servers outlives the session; `rt.mcp.stop()` is the promise a caller can wait for
      mcpStop?.();
    }
  };

  // 8. the MCP servers: the user's cli.toml only. Last, so that nothing is started for a compose that fails above.
  // The start runs in the background: a server that is slow or broken cannot hold the session back, and whatever goes
  // wrong is a warning.
  let mcpStop: (() => void) | undefined;
  if (config.mcp.servers.length > 0) {
    const mcpDataDir = await realish(dirs.data);
    const required = config.mcp.requireSandbox || sandboxMode === 'required';
    const sandboxUsable = sandboxCtx.status.state === 'active';
    for (const spec of config.mcp.servers) {
      // a server that will not be started (it needs a sandbox it cannot have) is not "running without one"
      if (spec.enabled && !(required && (!sandboxUsable || spec.sandbox === 'off'))) {
        if (!sandboxUsable || spec.sandbox === 'off') {
          warnings.push(t('warn.mcp_not_sandboxed', { server: spec.name }));
          toldNotSandboxed.add(spec.name);
        }
      }
    }
    const mcp = new McpManager({
      servers: config.mcp.servers as readonly McpServerSpec[],
      requireSandbox: config.mcp.requireSandbox,
      env: env as NodeJS.ProcessEnv,
      dataDir: mcpDataDir,
      projectRoot: workspace.root,
      sandbox: {
        status: sandboxCtx.status,
        config: { mode: sandboxMode },
        resolve: (server, { root }) => {
          if (mcpSandbox === undefined || sandboxMode === 'off') return undefined;
          // the server's own profile: its directory writable, Frapto's directories hidden
          const r = resolveSandbox({
            kind: mcpSandbox.kind,
            mode: sandboxMode,
            config: {
              network: server.network,
              hide: config.sandbox.hide,
              writable: [...server.writable],
            },
            root,
            home: mcpSandbox.home,
            extraHomes: mcpSandbox.extraHomes,
            // Frapto's directories are hidden whole; a server whose directory is inside one (the private directory
            // inside the data directory) gets that directory bound back and nothing else of it, so what is created
            // later (another server's directory, the audit log) is hidden too
            protectedRoots: mcpSandbox.roots,
            revealIn: mcpSandbox.roots.filter((r) => r !== root && isInside(root, r)),
            extraProtect: workspace
              .protectedLocations()
              .filter((p) => isInside(p, root) && p !== root),
            bin: mcpSandbox.bin,
            exists: existsSync,
            list: (dir) => readdirSync(dir),
          });
          return r.ok ? r.resolved : undefined;
        },
      },
      mark: childMark ?? newChildMark(),
      owner: mcpOwner,
      ...(o.mcp?.launch !== undefined ? { launch: o.mcp.launch } : {}),
      redact,
      // the names the model already has: whatever the registry holds, so a new built-in is protected by being added
      reservedNames: new Set(tools.names()),
    });
    rt.mcp = mcp;
    const ctl = new AbortController();
    let endGate: () => void = () => undefined;
    const gateEnded = new Promise<void>((r) => {
      endGate = r;
    });
    mcpStop = () => {
      ctl.abort();
      endGate();
      void mcp.stop().catch(() => undefined);
    };
    // what the person is told after the start (a reconnect that blocked tools): a line in `warnings` and to listeners
    const listeners = new Set<(line: string) => void>();
    rt.onMcpWarning = (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    };
    const tell = (line: string): void => {
      if (disposed) return;
      warnings.push(line);
      for (const cb of [...listeners]) {
        try {
          cb(line);
        } catch {
          /* a listener's bug is not the session's */
        }
      }
    };
    mcp.onBlocked((b) => {
      const names = [...b.changed, ...b.gone].map((n) => display.render(n));
      const shown =
        names.length > MCP_NAMES_SHOWN
          ? `${names.slice(0, MCP_NAMES_SHOWN).join(', ')}, … (${names.length})`
          : names.join(', ');
      tell(t('warn.mcp_tool_blocked', { server: display.render(b.server), tools: shown }));
    });
    // a tool that arrives while a turn runs waits for the next turn: the tool list of a turn does not change under it
    // (the provider's prompt cache is keyed on it, and the model is not offered a tool halfway through)
    const systemTokens = estimateTokens(systemPrompt);
    const recount = (): void => {
      rt.reservedTokens = systemTokens + estimateTokens(JSON.stringify(tools.specs()));
    };
    tools.onSpecs = () => {
      const known = tools.names().length;
      const failed = tools.flushStaged(rt.state.turn);
      for (const f of failed) tell(t('warn.mcp_tool_refused', { name: display.render(f.name) }));
      if (tools.names().length !== known) recount();
    };
    rt.mcpReady = (async (): Promise<string[]> => {
      const said: string[] = [];
      try {
        if (o.mcpAfter !== undefined) {
          await Promise.race([
            o.mcpAfter.then(
              () => undefined,
              () => undefined,
            ),
            gateEnded,
          ]);
          if (disposed) return [];
        }
        let result: McpStartResult | undefined;
        try {
          result = await mcp.start(ctl.signal);
        } catch {
          said.push(t('warn.mcp_start_failed'));
        }
        if (disposed) return [];
        if (result !== undefined) {
          for (const tool of result.tools) {
            try {
              if (isTurnInProgress(rt.state)) {
                tools.stage(tool, rt.state.turn);
              } else {
                tools.register(tool);
              }
            } catch {
              said.push(t('warn.mcp_tool_refused', { name: display.render(tool.name) }));
            }
          }
          recount();
          said.push(...mcpWarnings(result, t, display.render, toldNotSandboxed));
        }
      } catch {
        said.push(t('warn.mcp_start_failed'));
      }
      warnings.push(...said);
      return said;
    })();
  }
  return rt;
}

/** How many tool names a warning lists. */
const MCP_NAMES_SHOWN = 5;

/**
 * The manager's `<code>: <english>` lines as sentences in the person's language. The codes are fixed; what is read out
 * of the English text (a server name, a count, a problem code) is matched strictly and cleaned, and a line of a code
 * (or a shape) this does not know is shown as it is, cleaned: never lost.
 */
function mcpWarnings(
  result: McpStartResult,
  t: Translator,
  render: (s: string) => string,
  told: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const NAME = '([a-z0-9][a-z0-9_-]{0,23})';
  for (const raw of result.warnings) {
    const m = /^([a-z_]+): ([\s\S]*)$/.exec(raw);
    const code = m?.[1];
    const text = m?.[2] ?? raw;
    const server = new RegExp(`^server "${NAME}"`).exec(text)?.[1];
    const line = ((): string | undefined => {
      switch (code) {
        case 'not_sandboxed':
          if (server === undefined) return undefined;
          return told.has(server) ? '' : t('warn.mcp_not_sandboxed', { server });
        case 'server_failed': {
          if (server === undefined) return undefined;
          const failure = /\(([a-z_]+)\)$/.exec(text)?.[1] ?? 'unknown';
          return t('warn.mcp_server_failed', { server, failure });
        }
        case 'bad_server_name':
          return t('warn.mcp_bad_server_name');
        case 'duplicate_server': {
          const dup = new RegExp(`^a second server named "${NAME}" is ignored$`).exec(text)?.[1];
          return dup === undefined ? undefined : t('warn.mcp_duplicate_server', { server: dup });
        }
        case 'bad_server_config':
          return server === undefined ? undefined : t('warn.mcp_bad_server_config', { server });
        case 'too_many_servers': {
          const max = /at most (\d{1,4}) servers run$/.exec(text)?.[1];
          return server === undefined || max === undefined
            ? undefined
            : t('warn.mcp_too_many_servers', { server, max });
        }
        case 'tool_dropped': {
          if (server === undefined) return undefined;
          const d = /^server "[^"]*" tool (\(unnamed\)|"([\s\S]*)") was dropped: ([a-z_]+)$/.exec(
            text,
          );
          if (d === null) return undefined;
          const problem = d[3] as string;
          const known = DROP_REASONS.has(problem);
          return t('warn.mcp_tool_dropped', {
            server,
            tool: d[2] === undefined ? t('warn.mcp_unnamed_tool') : `"${render(d[2])}"`,
            reason: known
              ? `${t(`warn.mcp_reason.${problem}` as MessageKey)} (${problem})`
              : problem,
          });
        }
        case 'tools_capped':
        case 'definitions_capped': {
          const c = /: (\d{1,6}) tools dropped, at most (\d{1,9}) /.exec(text);
          if (server === undefined || c === null) return undefined;
          return t(
            code === 'tools_capped' ? 'warn.mcp_tools_capped' : 'warn.mcp_definitions_capped',
            {
              server,
              count: c[1] as string,
              max: c[2] as string,
            },
          );
        }
        case 'tools_truncated': {
          const max = /at most (\d{1,6}) tools per server/.exec(text)?.[1];
          return server === undefined || max === undefined
            ? undefined
            : t('warn.mcp_tools_truncated', { server, max });
        }
        default:
          return undefined;
      }
    })();
    if (line === '') continue;
    out.push(line ?? t('warn.mcp_note', { problem: render(text) }));
  }
  return out;
}

/** What a tool definition can be dropped for (manager.ts / definition.ts / naming.ts): each has a sentence. */
const DROP_REASONS: ReadonlySet<string> = new Set([
  'bad_shape',
  'bad_name',
  'schema_not_object',
  'schema_too_big',
  'schema_too_deep',
  'schema_too_many_properties',
  'external_ref',
  'not_json',
  'collides_with_existing',
  'ambiguous',
]);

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
