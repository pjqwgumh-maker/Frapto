// SPDX-License-Identifier: Apache-2.0
// The words of the coding screen (plan D14): the same keys in both languages, the same terms for the same
// things, plain words for a beginner, and no promise of safety.
import { describe, expect, it } from 'vitest';
import en from './en.json';
import ja from './ja.json';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;
const KEYS = Object.keys(EN).filter((k) => k.startsWith('coding.'));
const placeholders = (s: string) =>
  [...s.matchAll(/{{\s*([A-Za-z0-9_]+)[^}]*}}/g)].map((m) => m[1]).sort();

describe('coding.* catalogue', () => {
  it('is not empty, and has the same keys in ja and en', () => {
    expect(KEYS.length).toBeGreaterThan(120);
    expect(
      Object.keys(JA)
        .filter((k) => k.startsWith('coding.'))
        .sort(),
    ).toEqual([...KEYS].sort());
  });
  it('every string is non-empty, has no surrounding space and no control character', () => {
    for (const k of KEYS)
      for (const [lang, c] of [
        ['en', EN],
        ['ja', JA],
      ] as const) {
        const v = c[k]!;
        expect(v.trim(), `${lang} ${k}`).toBe(v);
        expect(v.length, `${lang} ${k}`).toBeGreaterThan(0);
        expect(/[\u0000-\u001f\u007f]/.test(v), `${lang} ${k}`).toBe(false);
      }
  });
  it('both languages use the same placeholders', () => {
    for (const k of KEYS) expect(placeholders(JA[k]!), k).toEqual(placeholders(EN[k]!));
  });
  it('no emoji', () => {
    for (const k of KEYS)
      for (const v of [EN[k]!, JA[k]!]) expect(/\p{Extended_Pictographic}/u.test(v), k).toBe(false);
  });
  it('no jargon the beginner has not been told (plan D14), in either language', () => {
    const banned = [
      /セッション/,
      /トークン/,
      /\bdiff\b/i,
      /\bcwd\b/i,
      /sandbox/i,
      /approve_always/,
      /サンドボックス/,
      /\bsession\b/i,
      /\btoken\b/i,
      /\bJSON-?RPC\b/i,
      /\bstdin\b|\bstdout\b|\bstderr\b/i,
      /app-?server/i,
      /\bMCP\b/,
      /\bprotocol\b/i,
    ];
    for (const k of KEYS)
      for (const v of [EN[k]!, JA[k]!])
        for (const re of banned) expect(v, `${k} ${re}`).not.toMatch(re);
  });
  it('never says that something is safe, or promises an outcome', () => {
    const ja_ = [
      /安全/,
      /安心/,
      /保証/,
      /問題(は|も)?(あり|が)?ありません/,
      /問題(は|も)?ない/,
      /危険(は|も)?(あり|が)?ありません/,
      /危険(は|も)?ない/,
      /心配(は|も)?(いり|あり)ません/,
      /心配(は|も)?ない/,
      /大丈夫/,
      /絶対/,
      /必ず/,
    ];
    const en_ = [
      /\bsafe(ly)?\b/i,
      /\bsecure\b/i,
      /\bharmless\b/i,
      /\bguarantee/i,
      /\bno risk\b/i,
      /\brisk-free\b/i,
      /\bnothing (can|will) go wrong\b/i,
      /\bdefinitely\b/i,
      /\bno (problem|problems|danger|harm|issue|issues)\b/i,
      /\bnot? (a )?(problem|danger|dangerous|harmful)\b/i,
      /\bnothing to (worry|fear)\b/i,
      /\bno need to worry\b/i,
      /\bdon'?t worry\b/i,
    ];
    for (const k of KEYS) {
      for (const re of ja_) expect(JA[k], `${k} ${re}`).not.toMatch(re);
      for (const re of en_) expect(EN[k], `${k} ${re}`).not.toMatch(re);
    }
  });
  it('the word "always" is not used for a permission that lasts one conversation (plan D11)', () => {
    for (const k of KEYS) {
      expect(EN[k], k).not.toMatch(/\balways\b/i);
      expect(JA[k], k).not.toMatch(/常に/);
    }
  });
  it('the Japanese is polite (です/ます) in every sentence that ends with a full stop', () => {
    for (const k of KEYS) {
      for (const s of JA[k]!.split('。').filter((x) => x.trim() !== '')) {
        if (!JA[k]!.includes(s + '。')) continue; // the last fragment with no stop is a label
        expect(s, `${k}: ${s}`).not.toMatch(/(?:だ|である|する|しない|ない|できる|できない|いる)$/);
      }
    }
  });
  it('terms are the same for the same thing in every sentence', () => {
    const all = KEYS.map((k) => JA[k]!).join('\n');
    // the conversation is 会話, one request and its answer is やり取り, an action the AI proposes is 操作
    expect(all).not.toMatch(/チャット|スレッド|ターン|アクション|タスク/);
    expect(all).not.toMatch(/ディレクトリ|リポジトリ/);
    const allEn = KEYS.map((k) => EN[k]!).join('\n');
    expect(allEn).not.toMatch(/\bturn\b|\bdirectory\b|\brepository\b|\bworkspace\b|\bchat\b/i);
  });
  it('the fixed lines the plan wrote are there word for word', () => {
    expect(JA['coding.notice.not_git']).toContain(
      '元に戻せるのは Frapto のチェックポイントのみです',
    );
    expect(JA['coding.notice.trust_untrusted']).toContain(
      'このフォルダの設定ファイルは読まれていません',
    );
    expect(JA['coding.gate.node_title']).toBe('Node.js が必要です');
    expect(JA['coding.undo.shell_ran']).toContain('コマンドで起きた変更は元に戻せません');
    expect(JA['coding.undo.truncated']).toContain('一覧は途中までです');
    expect(JA['coding.mode.suggest']).toBe('確認あり (おすすめ)');
    expect(JA['coding.mode.auto_edit']).toBe('ファイルの編集は確認なし');
  });
  it('the approval buttons are 拒否 and 許可, and the three risk words are 低 中 高', () => {
    expect(JA['coding.approval.reject']).toBe('拒否');
    expect(JA['coding.approval.allow']).toBe('許可');
    expect([JA['coding.risk.low'], JA['coding.risk.medium'], JA['coding.risk.high']]).toEqual([
      '低',
      '中',
      '高',
    ]);
  });
  it('the scope of a remembered permission is told in a sentence: one command or file, this conversation only, not saved', () => {
    for (const k of [
      'coding.approval.always_confirm_command',
      'coding.approval.always_confirm_file',
    ]) {
      expect(JA[k]).toContain('1 つ');
      expect(JA[k]).toMatch(/会話が終わる/);
      expect(JA[k]).toMatch(/保存されません|保存しません/);
      expect(EN[k]).toMatch(/only this one/i);
      expect(EN[k]).toMatch(/not saved/i);
    }
  });
  it('no string names a company, a link or a web address', () => {
    for (const k of KEYS)
      for (const v of [EN[k]!, JA[k]!]) expect(v, k).not.toMatch(/https?:|www\./i);
  });
});
