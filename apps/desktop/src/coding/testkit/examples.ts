// SPDX-License-Identifier: Apache-2.0
// The examples of spec/app-server.protocol.md, copied VERBATIM (values as the document prints them). They are the
// defaults of the fake server (script.ts): the fake says what the protocol's own examples say. fakeServer.test.ts reads
// the document and fails when a value here differs from it or does not fit its schema, so this file cannot drift.
// Plain data, no import: the fake runs in the WebView's test runner and in Node alike.

/** Params of each client request, as the document prints them. */
export const EXAMPLE_PARAMS = {
  initialize: {
    protocolVersion: 1,
    clientInfo: {
      name: 'frapto-desktop',
      version: '0.1.0',
    },
  },
  shutdown: {},
  'session.start': {
    cwd: '/home/user/project',
    approvalMode: 'suggest',
    route: 'frapto/auto',
  },
  'session.resume': {
    cwd: '/home/user/project',
    sessionId: 'latest',
    approvalMode: 'auto-edit',
  },
  'session.list': {
    cwd: '/home/user/project',
  },
  'session.send': {
    sessionId: 's_abcdefghijklmnop',
    text: 'Please add a login page.',
  },
  'session.interrupt': {
    sessionId: 's_abcdefghijklmnop',
  },
  'session.undo': {
    sessionId: 's_abcdefghijklmnop',
    confirmPaths: ['.env'],
    restoreOutsidePaths: [],
  },
  'session.compact': {
    sessionId: 's_abcdefghijklmnop',
    focus: 'keep the open TODOs',
  },
  'session.setApproval': {
    sessionId: 's_abcdefghijklmnop',
    mode: 'full-auto',
    confirmFullAuto: true,
  },
  'session.setRoute': {
    sessionId: 's_abcdefghijklmnop',
    route: 'frapto/fast',
  },
  'session.close': {
    sessionId: 's_abcdefghijklmnop',
  },
  'config.get': {
    cwd: '/home/user/project',
  },
  'trust.get': {
    cwd: '/home/user/project',
  },
  'trust.grant': {
    cwd: '/home/user/project',
    kind: 'permissions',
    sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  },
} as const;

/** The result of each client request. */
export const EXAMPLE_RESULTS = {
  initialize: {
    protocolVersion: 1,
    serverInfo: {
      name: 'frapto',
      version: '0.0.0',
    },
    capabilities: {
      compaction: true,
      undo: true,
      approvalModes: ['suggest', 'auto-edit', 'full-auto'],
      toolOutputDelta: false,
      attachments: false,
    },
    limits: {
      maxLineBytes: 1048576,
      maxSessions: 8,
      approvalTimeoutMs: 600000,
      maxSendTextBytes: 524288,
    },
  },
  shutdown: {},
  'session.start': {
    sessionId: 's_abcdefghijklmnop',
    cwd: '/home/user/project',
    approvalMode: 'suggest',
    route: 'frapto/auto',
    warnings: ['The folder is not under version control.'],
    trust: {
      permissions: 'none',
      instructions: 'untrusted',
    },
    sandbox: {
      state: 'active',
      mode: 'auto',
      kind: 'bubblewrap',
      network: true,
      unixSockets: false,
    },
    mcp: [
      {
        name: 'files',
        state: 'starting',
        tools: 0,
        sandbox: 'active',
        cwd: 'private',
      },
    ],
  },
  'session.resume': {
    sessionId: 's_abcdefghijklmnop',
    cwd: '/home/user/project',
    approvalMode: 'suggest',
    route: 'frapto/auto',
    warnings: ['The folder is not under version control.'],
    trust: {
      permissions: 'none',
      instructions: 'untrusted',
    },
    transcript: [
      {
        kind: 'user',
        turn: 1,
        text: 'Add a login page',
      },
      {
        kind: 'assistant',
        turn: 1,
        text: 'I added src/Login.tsx.',
      },
      {
        kind: 'tool',
        turn: 1,
        tool: 'write_file',
        isError: false,
        text: 'wrote src/Login.tsx',
      },
    ],
  },
  'session.list': {
    sessions: [
      {
        id: 's_abcdefghijklmnop',
        createdAt: '2026-12-26T10:00:00.000Z',
        preview: 'Add a login page',
      },
    ],
  },
  'session.send': {
    turn: 1,
  },
  'session.interrupt': {
    interrupted: true,
  },
  'session.undo': {
    status: 'report',
    turn: 1,
    restored: ['src/Login.tsx'],
    removed: [],
    conflicts: [
      {
        path: 'src/App.tsx',
        reason: 'modified_after',
      },
    ],
    outside: [
      {
        path: '/home/user/.bashrc',
        status: 'left',
        copyKept: true,
      },
    ],
    needsConfirmation: [
      {
        path: '.env',
        flags: ['dotenv'],
      },
    ],
    shellRan: false,
    fullyUndone: false,
    truncated: false,
  },
  'session.compact': {
    status: 'compacted',
    beforeTokens: 90000,
    afterTokens: 12000,
  },
  'session.setApproval': {
    mode: 'full-auto',
  },
  'session.setRoute': {
    route: 'frapto/fast',
  },
  'session.close': {},
  'config.get': {
    route: 'frapto/auto',
    approvalMode: 'suggest',
    language: 'auto',
    limits: {
      maxToolCallsPerTurn: 50,
      sessionTokenBudget: 2000000,
      turnWallClockMs: 3600000,
      toolAbortGraceMs: 2000,
      maxReadBytes: 1048576,
      readDefaultLines: 2000,
      readMaxLineChars: 2000,
      grepMaxMatches: 200,
      grepMaxFilesScanned: 20000,
      grepDeadlineMs: 10000,
      globMaxResults: 1000,
      maxToolResultChars: 30000,
      shellDefaultTimeoutMs: 120000,
      shellMaxTimeoutMs: 600000,
      shellMaxCaptureBytes: 1048576,
      streamRetryMax: 1,
    },
    context: {
      windowTokens: 128000,
      triggerRatio: 0.8,
      hardRatio: 0.95,
      keepRecentTokens: 32000,
      summaryMaxTokens: 4000,
      summarizerInputTokens: 64000,
      summarizerRoute: null,
      summarizerTimeoutMs: 60000,
      minGrowthTokens: 12800,
      maxAutoPerTurn: 3,
      autoCompact: true,
    },
    relay: {
      connected: true,
      source: 'file',
      host: '127.0.0.1:8787',
    },
  },
  'trust.get': {
    permissions: {
      state: 'untrusted',
      sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      allowRules: 2,
      summary: '2 allow rules',
    },
    instructions: {
      state: 'none',
    },
  },
  'trust.grant': {
    granted: true,
    appliesTo: 'new_sessions',
  },
} as const;

/** The params of each notification (every one names its session and `seq`). */
export const EXAMPLE_NOTIFICATIONS = {
  'turn.started': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
  },
  'relay.meta': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    requestId: 'req_1',
    route: 'frapto/auto',
    target: 'anthropic/claude',
    attempts: 1,
  },
  'message.delta': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    text: 'Hello',
  },
  'message.completed': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    text: 'Hello world',
    partial: true,
  },
  'turn.retrying': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    reason: 'the stream broke',
  },
  'tool.proposed': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    toolCallId: 'call_1',
    tool: 'write_file',
    summary: {
      summary: 'Write src/Login.tsx',
      paths: ['src/Login.tsx'],
      diff: '+export {}',
    },
  },
  'approval.resolved': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    toolCallId: 'call_1',
    approvalId: 'a:0123456789abcdef:1',
    decision: 'approve',
  },
  'approval.cancelled': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    approvalId: 'a:0123456789abcdef:1',
    reason: 'timeout',
  },
  'tool.completed': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    toolCallId: 'call_1',
    tool: 'write_file',
    isError: false,
    preview: 'wrote 12 bytes',
  },
  'compaction.started': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    reason: 'auto',
    beforeTokens: 100000,
  },
  'compaction.completed': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    reason: 'auto',
    method: 'summary',
    beforeTokens: 100000,
    afterTokens: 20000,
    replacedMessages: 40,
    generation: 1,
    usage: {
      promptTokens: 50000,
      completionTokens: 2000,
    },
  },
  'compaction.failed': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    reason: 'auto',
    code: 'summarizer_failed',
    message: 'The summary could not be made.',
    fallback: 'continued',
  },
  'turn.error': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    code: 'relay_http',
    message: 'The relay refused the request.',
    httpStatus: 429,
  },
  'turn.completed': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    turn: 1,
    stopReason: 'complete',
    usage: {
      promptTokens: 1200,
      completionTokens: 300,
    },
    toolCalls: 2,
    deniedCount: 0,
  },
  'mcp.status': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    servers: [
      {
        name: 'files',
        state: 'ready',
        tools: 3,
        dropped: 0,
        blocked: 0,
        sandbox: 'active',
        cwd: 'private',
      },
      {
        name: 'web',
        state: 'failed',
        tools: 0,
        sandbox: 'none',
        cwd: 'project',
        failure: 'crashed',
      },
    ],
  },
  'session.warning': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    text: 'The session log is nearly full.',
  },
  'session.closed': {
    sessionId: 's_abcdefghijklmnop',
    seq: 1,
    reason: 'closed',
  },
} as const;

/** The server's request (an approval) and the client's answer. */
export const EXAMPLE_APPROVAL = {
  params: {
    sessionId: 's_abcdefghijklmnop',
    approvalId: 'a:0123456789abcdef:1',
    toolCallId: 'call_1',
    turn: 1,
    tool: 'run_command',
    summary: {
      summary: 'Run a command',
      paths: [],
      command: 'npm install zod',
      previewIncomplete: false,
    },
    reason: 'This command changes the project.',
    canRemember: true,
    hazards: 0,
    nonAscii: 0,
    timeoutMs: 600000,
  },
  result: {
    decision: 'approve',
  },
} as const;
