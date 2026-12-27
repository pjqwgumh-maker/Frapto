// SPDX-License-Identifier: Apache-2.0
// One valid sample of every message of the protocol, for the tests that need a concrete value (validation, the
// differential check against the independent evaluator, the round trip through a real peer). Not exported from the
// package; only *.test.ts files import it. A sample is plain JSON and is deliberately small.

export const SID = 's_abcdefghijklmnop';
export const SID2 = 's_bcdefghijklmnopq';
export const CWD = '/home/user/project';

const trustSummary = { permissions: 'none', instructions: 'untrusted' };
const startResult = {
  sessionId: SID,
  cwd: CWD,
  approvalMode: 'suggest',
  route: 'frapto/auto',
  warnings: ['The folder is not under version control.'],
  trust: trustSummary,
};

export const METHOD_SAMPLES: Record<string, { params: unknown; result: unknown }> = {
  initialize: {
    params: { protocolVersion: 1, clientInfo: { name: 'frapto-desktop', version: '0.1.0' } },
    result: {
      protocolVersion: 1,
      serverInfo: { name: 'frapto', version: '0.0.0' },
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
  },
  shutdown: { params: {}, result: {} },
  'session.start': {
    params: { cwd: CWD, approvalMode: 'suggest', route: 'frapto/auto' },
    result: startResult,
  },
  'session.resume': {
    params: { cwd: CWD, sessionId: 'latest', approvalMode: 'auto-edit' },
    result: {
      ...startResult,
      transcript: [
        { kind: 'user', turn: 1, text: 'Add a login page' },
        { kind: 'assistant', turn: 1, text: 'I added src/Login.tsx.' },
        { kind: 'tool', turn: 1, tool: 'write_file', isError: false, text: 'wrote src/Login.tsx' },
      ],
    },
  },
  'session.list': {
    params: { cwd: CWD },
    result: {
      sessions: [{ id: SID, createdAt: '2026-12-26T10:00:00.000Z', preview: 'Add a login page' }],
    },
  },
  'session.send': {
    params: { sessionId: SID, text: 'Please add a login page.' },
    result: { turn: 1 },
  },
  'session.interrupt': { params: { sessionId: SID }, result: { interrupted: true } },
  'session.undo': {
    params: { sessionId: SID, confirmPaths: ['.env'], restoreOutsidePaths: [] },
    result: {
      status: 'report',
      turn: 1,
      restored: ['src/Login.tsx'],
      removed: [],
      conflicts: [{ path: 'src/App.tsx', reason: 'modified_after' }],
      outside: [{ path: '/home/user/.bashrc', status: 'left', copyKept: true }],
      needsConfirmation: [{ path: '.env', flags: ['dotenv'] }],
      shellRan: false,
      fullyUndone: false,
      truncated: false,
    },
  },
  'session.compact': {
    params: { sessionId: SID, focus: 'keep the open TODOs' },
    result: { status: 'compacted', beforeTokens: 90000, afterTokens: 12000 },
  },
  'session.setApproval': {
    params: { sessionId: SID, mode: 'full-auto', confirmFullAuto: true },
    result: { mode: 'full-auto' },
  },
  'session.setRoute': {
    params: { sessionId: SID, route: 'frapto/fast' },
    result: { route: 'frapto/fast' },
  },
  'session.close': { params: { sessionId: SID }, result: {} },
  'config.get': {
    params: { cwd: CWD },
    result: {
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
      relay: { connected: true, source: 'file', host: '127.0.0.1:8787' },
    },
  },
  'trust.get': {
    params: { cwd: CWD },
    result: {
      permissions: {
        state: 'untrusted',
        sha256: 'a'.repeat(64),
        allowRules: 2,
        summary: '2 allow rules',
      },
      instructions: { state: 'none' },
    },
  },
  'trust.grant': {
    params: { cwd: CWD, kind: 'permissions', sha256: 'a'.repeat(64) },
    result: { granted: true, appliesTo: 'new_sessions' },
  },
};

export const SERVER_REQUEST_SAMPLES: Record<string, { params: unknown; result: unknown }> = {
  'approval.request': {
    params: {
      sessionId: SID,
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
    result: { decision: 'approve' },
  },
};

const base = { sessionId: SID, seq: 1 };
export const NOTIFICATION_SAMPLES: Record<string, unknown> = {
  'turn.started': { ...base, turn: 1 },
  'relay.meta': {
    ...base,
    turn: 1,
    requestId: 'req_1',
    route: 'frapto/auto',
    target: 'anthropic/claude',
    attempts: 1,
  },
  'message.delta': { ...base, turn: 1, text: 'Hello' },
  'message.completed': { ...base, turn: 1, text: 'Hello world', partial: true },
  'turn.retrying': { ...base, turn: 1, reason: 'the stream broke' },
  'tool.proposed': {
    ...base,
    turn: 1,
    toolCallId: 'call_1',
    tool: 'write_file',
    summary: { summary: 'Write src/Login.tsx', paths: ['src/Login.tsx'], diff: '+export {}' },
  },
  'approval.resolved': {
    ...base,
    turn: 1,
    toolCallId: 'call_1',
    approvalId: 'a:0123456789abcdef:1',
    decision: 'approve',
  },
  'approval.cancelled': { ...base, approvalId: 'a:0123456789abcdef:1', reason: 'timeout' },
  'tool.completed': {
    ...base,
    turn: 1,
    toolCallId: 'call_1',
    tool: 'write_file',
    isError: false,
    preview: 'wrote 12 bytes',
  },
  'compaction.started': { ...base, turn: 1, reason: 'auto', beforeTokens: 100000 },
  'compaction.completed': {
    ...base,
    turn: 1,
    reason: 'auto',
    method: 'summary',
    beforeTokens: 100000,
    afterTokens: 20000,
    replacedMessages: 40,
    generation: 1,
    usage: { promptTokens: 50000, completionTokens: 2000 },
  },
  'compaction.failed': {
    ...base,
    turn: 1,
    reason: 'auto',
    code: 'summarizer_failed',
    message: 'The summary could not be made.',
    fallback: 'continued',
  },
  'turn.error': {
    ...base,
    turn: 1,
    code: 'relay_http',
    message: 'The relay refused the request.',
    httpStatus: 429,
  },
  'turn.completed': {
    ...base,
    turn: 1,
    stopReason: 'complete',
    usage: { promptTokens: 1200, completionTokens: 300 },
    toolCalls: 2,
    deniedCount: 0,
  },
  'mcp.status': {
    ...base,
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
  'session.warning': { ...base, text: 'The session log is nearly full.' },
  'session.closed': { ...base, reason: 'closed' },
};
