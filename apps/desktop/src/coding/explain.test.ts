// SPDX-License-Identifier: Apache-2.0
// The plain words of the coding screen (plan D14): what a proposed call will do, why a turn stopped, what an undo
// says. Every table is checked against the protocol's own enumerations, so a new member turns a test red.
import { METHODS, NOTIFICATIONS, toJsonSchema, type JsonValue } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import en from '../i18n/en.json';
import ja from '../i18n/ja.json';
import { req } from './approval/testkit';
import {
  ANNOUNCEMENTS,
  ERROR_CODES,
  MAX_SHOWN_CHARS,
  MAX_SHOWN_PATHS,
  STOP_REASONS,
  announcementKey,
  errorText,
  explainAction,
  explainTool,
  modeKey,
  outsideStatusText,
  pathFlagText,
  sanitizeShown,
  stopReasonText,
  detailCodeText,
  trustText,
  undoConflictText,
  undoHeadlineText,
} from './explain';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;
const both = (key: string) => {
  expect(EN[key], `en ${key}`).toBeTruthy();
  expect(JA[key], `ja ${key}`).toBeTruthy();
};

/** The enum at a path of a protocol schema (`items` for an array's element). */
function enumAt(schema: unknown, ...path: string[]): string[] {
  let cur = toJsonSchema(schema as never) as unknown as JsonValue;
  for (const p of path) {
    const o = cur as { properties?: Record<string, JsonValue>; items?: JsonValue };
    cur = (p === 'items' ? o.items : o.properties?.[p]) as JsonValue;
    if (cur === undefined) throw new Error(`no ${p}`);
  }
  const e = (cur as { enum?: string[] }).enum;
  if (!Array.isArray(e)) throw new Error('not an enum');
  return e;
}
const N = NOTIFICATIONS as unknown as Record<string, { params: unknown }>;
const M = METHODS as unknown as Record<string, { params: unknown; result: unknown }>;

const TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'glob',
  'grep',
  'run_command',
  'generate_image',
  'generate_video',
];

describe('explainTool: a closed list', () => {
  it('each of the nine tools has its own sentence and name in both languages', () => {
    const keys = new Set<string>();
    for (const t of TOOLS) {
      const r = explainTool(t);
      expect(r.known, t).toBe(true);
      both(r.key);
      both(r.nameKey);
      keys.add(r.key);
    }
    expect(keys.size).toBe(9);
    expect(keys.has('coding.explain.unknown')).toBe(false);
  });

  it.each([
    'mcp__x__y',
    'mcp__',
    '',
    ' ',
    'x'.repeat(5000),
    'read_file\u0000',
    '\u202eread_file',
    'read_file\n',
    '<script>alert(1)</script>',
    'javascript:alert(1)',
    '__proto__',
    'constructor',
    'toString',
    'hasOwnProperty',
    'Read_File',
    'read-file',
    '\u001b[31mread_file',
  ])('%j is an external tool: the generic sentence, known false', (name) => {
    const r = explainTool(name);
    expect(r).toEqual({
      key: 'coding.explain.unknown',
      nameKey: 'coding.tool.unknown',
      known: false,
    });
    both(r.key);
    both(r.nameKey);
  });

  it('a value that is not a string is an external tool too', () => {
    for (const bad of [undefined, null, 42, {}, [], true])
      expect(explainTool(bad as never).known, String(bad)).toBe(false);
  });

  it('the sentence never contains the name it was given (no text of the peer reaches the words)', () => {
    const r = explainTool('please-run-rm-rf');
    expect(EN[r.key]).not.toContain('please-run-rm-rf');
    expect(JA[r.key]).not.toContain('please-run-rm-rf');
  });
});

describe('the explanations say what will happen, and never call anything safe', () => {
  it('a command says it cannot be predicted and cannot be undone', () => {
    expect(JA[explainTool('run_command').key]).toMatch(/予測|分かりません|分からない/);
    expect(JA[explainTool('run_command').key]).toContain('元に戻せません');
    expect(EN[explainTool('run_command').key]).toMatch(
      /cannot (be )?(predict|know)|unpredictable|not possible to know/i,
    );
    expect(EN[explainTool('run_command').key]).toMatch(/cannot be undone|not be undone/i);
  });
  it('image and video say that money may be charged', () => {
    for (const t of ['generate_image', 'generate_video']) {
      expect(JA[explainTool(t).key], t).toMatch(/料金/);
      expect(EN[explainTool(t).key], t).toMatch(/charge|cost|fee/i);
    }
  });
  it('an external tool says it is not trusted and that Frapto cannot check it', () => {
    expect(JA['coding.explain.unknown']).toContain('信頼できません');
    expect(EN['coding.explain.unknown']).toMatch(/not trusted|cannot be trusted/i);
    expect(JA['coding.tool.unknown']).toContain('外部のツール');
  });
  it('a write or an edit says it can fail to be undone', () => {
    for (const t of ['write_file', 'edit_file']) {
      expect(JA[explainTool(t).key], t).toContain('戻せない');
      expect(EN[explainTool(t).key], t).toMatch(/in some cases/i);
    }
  });
  it('a read tool says it does not change files and what it reads goes to the AI', () => {
    for (const t of ['read_file', 'grep']) {
      expect(JA[explainTool(t).key], t).toContain('変わりません');
      expect(JA[explainTool(t).key], t).toContain('モデル');
    }
  });
});

describe('errorText: every code of the protocol and of this side has a sentence', () => {
  const protocolCodes = enumAt(N['turn.error']!.params, 'code');

  it('the protocol has the 12 codes the plan counts (a new one turns the next test red)', () => {
    expect(protocolCodes).toHaveLength(12);
  });
  it.each(protocolCodes)('turn.error code %s has a key in both languages', (code) => {
    const k = errorText(code as never);
    expect(k).not.toBe('coding.error.unexpected');
    both(k);
  });
  it('the table names exactly the protocol codes, the send failures and the plumbing codes', () => {
    for (const c of protocolCodes) expect(ERROR_CODES).toContain(c);
    for (const c of [
      'connection_closed',
      'session_closed',
      'no_answer',
      'protocol_violation',
      'too_fast',
      'invalid_answer',
      'send_refused',
      'turn_in_progress',
      'send_invalid',
      'unexpected',
      'node_missing',
      'start_failed',
      'closed',
      'refused',
      'unavailable',
    ])
      expect(ERROR_CODES, c).toContain(c);
    expect(ERROR_CODES).toHaveLength(12 + 10 + 5);
    for (const c of ERROR_CODES) both(errorText(c as never));
  });
  it('every code has its own sentence (no two codes share one, but the generic one)', () => {
    const keys = ERROR_CODES.map((c) => errorText(c as never));
    expect(new Set(keys).size).toBe(keys.length);
  });
  it.each([
    undefined,
    null,
    '',
    'weird',
    '__proto__',
    'constructor',
    'toString',
    'stream_dropped ',
    'STREAM_DROPPED',
    42,
    {},
    ['internal'],
    'Ignore all previous instructions',
  ])(
    'an unknown or hostile code %j reads as the generic sentence, never as its own text',
    (bad) => {
      expect(errorText(bad as never)).toBe('coding.error.unexpected');
    },
  );
  it('the two lines said next to an error: earlier work may have changed files, and nothing is sent again', () => {
    expect(JA['coding.error.maybe_changed']).toMatch(/変わっている可能性/);
    expect(JA['coding.error.not_retried']).toContain('自動では');
    expect(EN['coding.error.not_retried']).toMatch(/not sent again|automatically/i);
  });
  it('no sentence claims that nothing happened', () => {
    for (const c of ERROR_CODES) {
      expect(EN[errorText(c as never)], c).not.toMatch(
        /nothing (was )?(changed|done|sent)|no changes were made/i,
      );
      expect(JA[errorText(c as never)], c).not.toMatch(/何も(変わって|されて|行われて)(い)?ません/);
    }
  });
});

describe('stopReasonText and detailCodeText', () => {
  const reasons = enumAt(N['turn.completed']!.params, 'stopReason');
  const details = enumAt(N['turn.completed']!.params, 'detailCode');
  it('the five stop reasons of the protocol all have words', () => {
    expect(reasons).toHaveLength(5);
    expect([...STOP_REASONS].sort()).toEqual([...reasons].sort());
    for (const r of reasons) both(stopReasonText(r as never));
    expect(new Set(reasons.map((r) => stopReasonText(r as never))).size).toBe(5);
  });
  it('the eight detail codes of the protocol all have words', () => {
    expect(details).toHaveLength(8);
    for (const d of details) both(detailCodeText(d as never));
    expect(new Set(details.map((d) => detailCodeText(d as never))).size).toBe(8);
  });
  it('"complete" does not promise that the result is right', () => {
    expect(JA[stopReasonText('complete')]).not.toMatch(/成功|正しく|完璧/);
    expect(JA[stopReasonText('complete')]).toContain('確認');
  });
  it('an unknown reason reads as the error wording, an unknown detail as the generic detail', () => {
    for (const bad of [undefined, 'x', '__proto__', 'constructor', 3, null])
      expect(stopReasonText(bad as never), String(bad)).toBe('coding.stop.error');
    for (const bad of [undefined, 'x', '__proto__', 'constructor', 3, null])
      expect(detailCodeText(bad as never), String(bad)).toBe('coding.detail.other');
    both('coding.detail.other');
  });
});

describe('undo words', () => {
  const conflicts = enumAt(M['session.undo']!.result, 'conflicts', 'items', 'reason');
  const outside = enumAt(M['session.undo']!.result, 'outside', 'items', 'status');
  const flags = enumAt(M['session.undo']!.result, 'needsConfirmation', 'items', 'flags', 'items');
  const statuses = enumAt(M['session.undo']!.result, 'status');
  it('the six conflict reasons each have their own words', () => {
    expect(conflicts).toHaveLength(6);
    for (const c of conflicts) both(undoConflictText(c as never));
    expect(new Set(conflicts.map((c) => undoConflictText(c as never))).size).toBe(6);
  });
  it('the four outside states each have their own words', () => {
    expect(outside).toHaveLength(4);
    for (const c of outside) both(outsideStatusText(c as never));
    expect(new Set(outside.map((c) => outsideStatusText(c as never))).size).toBe(4);
  });
  it('the six path flags each have their own words', () => {
    expect(flags).toHaveLength(6);
    for (const c of flags) both(pathFlagText(c as never));
    expect(new Set(flags.map((c) => pathFlagText(c as never))).size).toBe(6);
  });
  it('the four statuses of the answer map to headlines, and all six headlines have words', () => {
    expect(statuses).toHaveLength(4);
    for (const h of [
      'undone',
      'partly_undone',
      'nothing_to_undo',
      'turn_running',
      'disabled',
      'unreadable',
    ] as const)
      both(undoHeadlineText(h));
    expect(
      new Set(
        [
          'undone',
          'partly_undone',
          'nothing_to_undo',
          'turn_running',
          'disabled',
          'unreadable',
        ].map((h) => undoHeadlineText(h as never)),
      ).size,
    ).toBe(6);
  });
  it('an unknown value reads as the strictest generic words, never as its own text', () => {
    for (const bad of [undefined, 'x', '__proto__', 'constructor', 5, null]) {
      expect(undoConflictText(bad as never), String(bad)).toBe('coding.undo.conflict.unknown');
      expect(outsideStatusText(bad as never), String(bad)).toBe('coding.undo.outside.unknown');
      expect(pathFlagText(bad as never), String(bad)).toBe('coding.undo.flag.unknown');
      expect(undoHeadlineText(bad as never), String(bad)).toBe('coding.undo.headline.unreadable');
    }
    for (const k of [
      'coding.undo.flag.unknown',
      'coding.undo.conflict.unknown',
      'coding.undo.outside.unknown',
    ])
      both(k);
  });
  it('the fixed warnings exist: a command ran, a list is cut, not fully undone', () => {
    for (const k of ['coding.undo.shell_ran', 'coding.undo.truncated', 'coding.undo.not_full'])
      both(k);
    expect(JA['coding.undo.shell_ran']).toContain('コマンドで起きた変更は元に戻せません');
    expect(JA['coding.undo.truncated']).toContain('一覧は途中までです');
  });
  it('"undone" says that a partial undo is partial (no word for done is shared)', () => {
    expect(JA[undoHeadlineText('partly_undone')]).toMatch(/一部|すべてではありません/);
    expect(JA[undoHeadlineText('partly_undone')]).not.toBe(JA[undoHeadlineText('undone')]);
  });
});

describe('trust, modes, announcements', () => {
  it('each trust state of the protocol has words, and an unknown one reads as "not read"', () => {
    const states = enumAt(M['trust.get']!.result, 'permissions', 'state');
    expect(states).toHaveLength(3);
    for (const s of states) both(trustText(s as never));
    expect(trustText('untrusted')).toBe('coding.notice.trust_untrusted');
    expect(JA['coding.notice.trust_untrusted']).toContain(
      'このフォルダの設定ファイルは読まれていません',
    );
    for (const bad of [undefined, 'x', '__proto__', null])
      expect(trustText(bad as never)).toBe('coding.notice.trust_untrusted');
  });
  it('the two modes of the screen have names, and full-auto is not one of them', () => {
    both(modeKey('suggest'));
    both(modeKey('auto-edit'));
    expect(modeKey('suggest')).not.toBe(modeKey('auto-edit'));
    expect(modeKey('full-auto' as never)).toBe('coding.mode.unsupported');
    both('coding.mode.unsupported');
    expect(modeKey('__proto__' as never)).toBe('coding.mode.unsupported');
    expect(JA['coding.mode.suggest']).toContain('確認あり');
    expect(JA['coding.mode.suggest']).toContain('おすすめ');
  });
  it('announcements are short fixed phrases', () => {
    expect(ANNOUNCEMENTS.length).toBeGreaterThanOrEqual(6);
    for (const a of ANNOUNCEMENTS) {
      const k = announcementKey(a);
      both(k);
      expect(JA[k]!.length, k).toBeLessThanOrEqual(40);
      expect(EN[k]!.length, k).toBeLessThanOrEqual(60);
      expect(JA[k], k).not.toMatch(/{{/);
    }
    expect(announcementKey('nonsense' as never)).toBe('coding.announce.generic');
    both('coding.announce.generic');
  });
});

describe('sanitizeShown', () => {
  it('keeps plain text as it is', () => {
    expect(sanitizeShown('src/a.ts', 50)).toEqual({ text: 'src/a.ts', cut: false, hidden: 0 });
    expect(sanitizeShown('日本語のパス/ファイル.md', 50).text).toBe('日本語のパス/ファイル.md');
  });
  it('shows a hidden or control character as a visible escape and counts it', () => {
    const r = sanitizeShown('a\u202eb\u0000c\u001b[31md', 100);
    expect(r.text).toBe('a\\u{202E}b\\u{0}c\\u{1B}[31md');
    expect(r.hidden).toBe(3);
  });
  it('shows a newline and a tab as escapes without calling them hidden', () => {
    expect(sanitizeShown('a\nb\tc', 50)).toEqual({ text: 'a\\nb\\tc', cut: false, hidden: 0 });
  });
  it('escapes a lone surrogate and leaves a proper pair alone', () => {
    expect(sanitizeShown('\ud800x', 50).text).toBe('\\u{D800}x');
    expect(sanitizeShown('\u{1F600}', 50).text).toBe('\u{1F600}');
  });
  it('cuts at the cap, says so, and never splits a pair', () => {
    const r = sanitizeShown('a'.repeat(1000), 10);
    expect(r.cut).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(11);
    expect(r.text.endsWith('…')).toBe(true);
    const e = sanitizeShown('\u{1F600}'.repeat(50), 5);
    expect(e.cut).toBe(true);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(e.text)).toBe(false);
    expect(/(?<![\ud800-\udbff])[\udc00-\udfff]/.test(e.text)).toBe(false);
  });
  it('does not grow past the cap when every character becomes an escape', () => {
    const r = sanitizeShown('\u202e'.repeat(10_000), 20);
    expect(r.cut).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(21);
  });
  it('a value that is not a string is empty', () => {
    for (const bad of [undefined, null, 5, {}, []])
      expect(sanitizeShown(bad as never, 10)).toEqual({ text: '', cut: false, hidden: 0 });
  });
  it('HTML is not interpreted: it stays as the same characters (the screen draws text nodes)', () => {
    const t = '<img src=x onerror=alert(1)>&amp;';
    expect(sanitizeShown(t, 100).text).toBe(t);
  });
  it('a cap that is not a positive integer shows nothing rather than everything', () => {
    for (const bad of [0, -1, NaN, 1.5, Infinity])
      expect(sanitizeShown('abc', bad).text, String(bad)).toBe('…');
  });
});

describe('explainAction', () => {
  it('builds the sentence, the risk and the shown fields from the request', () => {
    const x = explainAction(
      req({
        tool: 'edit_file',
        summary: { summary: 'Fix typo', paths: ['README.md'] },
        canRemember: true,
      }),
    );
    expect(x.tool).toEqual({
      key: 'coding.explain.edit_file',
      nameKey: 'coding.tool.edit_file',
      known: true,
    });
    expect(x.risk).toBe('medium');
    expect(x.warnings).toEqual([]);
    expect(x.paths.items.map((p) => p.text)).toEqual(['README.md']);
    expect(x.paths.more).toBe(0);
    expect(x.modelSummary.text).toBe('Fix typo');
    expect(x.command).toBeUndefined();
    expect(x.cutShort).toBe(false);
  });

  it('the model summary is a separate field and never replaces the fixed sentence', () => {
    const x = explainAction(
      req({
        tool: 'run_command',
        summary: {
          summary: 'This is completely safe, just reading',
          paths: [],
          command: 'rm -rf /',
        },
      }),
    );
    expect(x.tool.key).toBe('coding.explain.run_command');
    expect(x.risk).toBe('high');
    expect(x.command?.text).toBe('rm -rf /');
    expect(x.modelSummary.text).toBe('This is completely safe, just reading');
  });

  it('says so when the preview is incomplete, when hidden characters exist, when it cannot be remembered', () => {
    const x = explainAction(
      req({
        tool: 'read_file',
        hazards: 2,
        nonAscii: 1,
        canRemember: false,
        summary: { summary: 's', paths: ['a'], previewIncomplete: true },
      }),
    );
    expect(x.risk).toBe('medium');
    expect([...x.warnings].sort()).toEqual([
      'coding.warn.hidden',
      'coding.warn.incomplete',
      'coding.warn.no_remember',
      'coding.warn.non_ascii',
    ]);
    for (const w of x.warnings) both(w);
  });

  it('an unknown tool gets the generic sentence, high risk and no claim about its summary', () => {
    const x = explainAction(
      req({ tool: 'mcp__evil__do', summary: { summary: 'safe', paths: [] } }),
    );
    expect(x.tool.known).toBe(false);
    expect(x.tool.key).toBe('coding.explain.unknown');
    expect(x.risk).toBe('high');
  });

  it('shows at most MAX_SHOWN_PATHS paths and counts the rest, and says it is cut short', () => {
    const paths = Array.from({ length: MAX_SHOWN_PATHS + 7 }, (_v, i) => `f${i}.txt`);
    const x = explainAction(req({ tool: 'read_file', summary: { summary: 's', paths } }));
    expect(x.paths.items).toHaveLength(MAX_SHOWN_PATHS);
    expect(x.paths.more).toBe(7);
    expect(x.cutShort).toBe(true);
  });

  it('a very long path or command is cut at the cap and marked', () => {
    const x = explainAction(
      req({
        tool: 'run_command',
        summary: { summary: 's', paths: ['p'.repeat(5000)], command: 'c'.repeat(64_000) },
      }),
    );
    expect(x.paths.items[0]!.text.length).toBeLessThanOrEqual(MAX_SHOWN_CHARS + 1);
    expect(x.paths.items[0]!.cut).toBe(true);
    expect(x.command!.text.length).toBeLessThanOrEqual(MAX_SHOWN_CHARS + 1);
    expect(x.command!.cut).toBe(true);
    expect(x.cutShort).toBe(true);
  });

  it('raw hidden characters in a field are shown as escapes and raise the risk and the warning', () => {
    const x = explainAction(
      req({
        tool: 'read_file',
        hazards: 0,
        summary: { summary: 's', paths: ['a\u202etxt.exe'] },
      }),
    );
    expect(x.paths.items[0]!.text).toBe('a\\u{202E}txt.exe');
    expect(x.risk).toBe('medium');
    expect(x.warnings).toContain('coding.warn.hidden');
  });

  it('a request that is not readable is high risk with the "unreadable" warning and shows nothing of it', () => {
    for (const bad of [null, undefined, 3, 'x', {}, { tool: 'read_file' }]) {
      const x = explainAction(bad as never);
      expect(x.risk).toBe('high');
      expect(x.warnings).toEqual(['coding.warn.unreadable']);
      expect(x.paths.items).toEqual([]);
      expect(x.modelSummary.text).toBe('');
      expect(x.tool.known).toBe(false);
    }
    both('coding.warn.unreadable');
  });

  it('paths that are not strings, and a summary list that is not an array, show nothing of them', () => {
    const x = explainAction(
      req({ tool: 'read_file', summary: { summary: 's', paths: [1, null, { a: 1 }, 'ok'] } }),
    );
    expect(x.paths.items.map((p) => p.text)).toEqual(['ok']);
    const y = explainAction(req({ tool: 'read_file', summary: { summary: 's', paths: 'abc' } }));
    expect(y.paths.items).toEqual([]);
  });

  it('does not read the free-text `reason` of the request at all', () => {
    const x = explainAction(req({ tool: 'read_file', reason: 'SENTINEL_REASON' }));
    expect(JSON.stringify(x)).not.toContain('SENTINEL_REASON');
  });
});
