// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import en from './en.json';
import ja from './ja.json';

/**
 * The floor under the words of the app, enforced on the source itself so that a screen added
 * later cannot skip it:
 *  - every key a screen uses exists in both languages, and no key is left without a user;
 *  - a Japanese string is not the English one with a different key (proper names excepted);
 *  - the Japanese wording stays consistent (one spelling per term);
 *  - every screen has its loading, error and empty words;
 *  - words the person reads are never typed into code, and the newest features never print
 *    what the relay or the model said (`message` of an error) instead of a fixed sentence.
 * Dynamic keys are found as patterns (`t(\`logs.kind.${k}\`)`) and must match at least one key;
 * a key that is only built elsewhere is named in a comment: `// i18n-keys: a.b, c.d`.
 * A key kept on purpose without a user: `// i18n-spare: a.b`.
 */
const SRC = join(import.meta.dirname, '..');
const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;
const KEYS = Object.keys(EN);
const NAMESPACES = new Set(KEYS.map((k) => k.split('.')[0]!));
const KEYLIKE = /^[a-z][A-Za-z]*(\.[A-Za-z0-9_]+)+$/;
const PLURAL = /_(zero|one|two|few|many|other)$/;
const base = (k: string) => k.replace(PLURAL, '');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

const isTest = (p: string) => /\.test\.tsx?$/.test(p) || /[/\\]testkit[^/\\]*$/.test(p);
const FILES = walk(SRC).filter(
  (p) => !isTest(p) && !/^(i18n|test)\//.test(relative(SRC, p).split('\\').join('/')),
);

interface Lit {
  file: string;
  line: number;
  text: string;
  /** Parent chain helpers for the hard-coded string rule. */
  context: string;
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

const SOURCES = new Map(FILES.map((f) => [f, parse(f)]));

function inTypePosition(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return true;
    if (ts.isLiteralTypeNode(p) || ts.isTypeNode(p)) return true;
  }
  return false;
}

/** Every string the code can hold, with where it is (type positions and import paths are not data). */
function literals(): Lit[] {
  const out: Lit[] = [];
  for (const [file, sf] of SOURCES) {
    const visit = (n: ts.Node) => {
      if (ts.isStringLiteralLike(n) && !inTypePosition(n)) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart());
        out.push({ file, line: line + 1, text: n.text, context: ts.SyntaxKind[n.parent.kind]! });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** Template literals with a hole: `logs.kind.${k}` becomes a pattern over the key space. */
function patterns(): { file: string; line: number; re: RegExp; shown: string }[] {
  const out: { file: string; line: number; re: RegExp; shown: string }[] = [];
  for (const [file, sf] of SOURCES) {
    const visit = (n: ts.Node) => {
      if (ts.isTemplateExpression(n) && !inTypePosition(n)) {
        const parts = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)];
        const head = parts[0]!;
        const stem = head.replace(/\.$/, '');
        if ((KEYLIKE.test(stem) || NAMESPACES.has(stem)) && NAMESPACES.has(stem.split('.')[0]!)) {
          const re = new RegExp(
            '^' +
              parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[A-Za-z0-9_.-]+') +
              '$',
          );
          const { line } = sf.getLineAndCharacterOfPosition(n.getStart());
          out.push({ file, line: line + 1, re, shown: parts.join('${…}') });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

function annotated(tag: 'i18n-keys' | 'i18n-spare'): string[] {
  const out: string[] = [];
  const re = new RegExp(`//\\s*${tag}:\\s*([^\\n]+)`, 'g');
  for (const f of FILES)
    for (const m of readFileSync(f, 'utf8').matchAll(re))
      out.push(
        ...m[1]!
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
  return out;
}

/** Strings shaped like a key that are something else: the relay's event type. */
const NOT_KEYS = new Set(['config.reloaded']);
const exists = (k: string) => k in EN || `${k}_other` in EN;

describe('i18n coverage: what the code uses and what the files hold', () => {
  const lits = literals();
  const used = lits.filter(
    (l) => KEYLIKE.test(l.text) && NAMESPACES.has(l.text.split('.')[0]!) && !NOT_KEYS.has(l.text),
  );

  it('every key the code names exists in both languages', () => {
    const missing = [
      ...used.filter((l) => !exists(l.text)).map((l) => `${rel(l.file)}:${l.line} ${l.text}`),
      ...annotated('i18n-keys')
        .filter((k) => !exists(k))
        .map((k) => `annotation ${k}`),
    ];
    expect(missing).toEqual([]);
    for (const l of used) {
      const k = l.text in EN ? l.text : `${l.text}_other`;
      expect(k in JA, `${l.text} missing in ja`).toBe(true);
    }
  });

  it('every dynamic key pattern matches at least one key', () => {
    const dead = patterns()
      .filter((p) => !KEYS.some((k) => p.re.test(base(k)) || p.re.test(k)))
      .map((p) => `${rel(p.file)}:${p.line} ${p.shown}`);
    expect(dead).toEqual([]);
  });

  it('no key in en/ja is unused', () => {
    const literal = new Set(used.map((l) => l.text));
    for (const k of annotated('i18n-keys')) literal.add(k);
    for (const k of annotated('i18n-spare')) literal.add(k);
    const pats = patterns().map((p) => p.re);
    const unused = KEYS.filter(
      (k) =>
        !literal.has(k) &&
        !literal.has(base(k)) &&
        !pats.some((re) => re.test(base(k)) || re.test(k)),
    );
    expect(unused).toEqual([]);
  });

  it('ja strings are not copies of the English ones (proper names and code excepted)', () => {
    // Words that are the same in both languages on purpose: product and vendor names, formats.
    const SAME_ON_PURPOSE = new Set([
      'shell.appName',
      'config.mode.toml',
      'config.mode.json',
      'logs.outcome.n',
      'test.status',
      'assistant.stamp', // the machine-printed stamp word is Latin in both languages by design
    ]);
    const copies = KEYS.filter(
      (k) => JA[k] === EN[k] && !SAME_ON_PURPOSE.has(k) && !k.startsWith('providers.type.'),
    );
    expect(copies).toEqual([]);
  });

  it('ja has no English sentence left in it (three or more Latin words in a row)', () => {
    const ALLOWED = /Frapto Relay Desktop|Frapto Relay|Black Forest Labs/;
    const left = KEYS.filter((k) => {
      const s = JA[k]!.replace(/\{\{[^}]*\}\}/g, '').replace(ALLOWED, '');
      return (
        /(?:[A-Za-z][A-Za-z\-./_0-9]*\s+){2,}[A-Za-z]+/.test(s) && !k.startsWith('providers.type.')
      );
    });
    expect(left).toEqual([]);
  });
});

describe('ja wording is consistent', () => {
  const entries = Object.entries(JA);
  const offenders = (re: RegExp) => entries.filter(([, v]) => re.test(v)).map(([k]) => k);

  it('the product is always "Relay", never リレー', () => {
    expect(offenders(/リレー/)).toEqual([]);
  });

  it('Latin words next to Japanese are set off by a space, as elsewhere in the app', () => {
    expect(
      offenders(/[\u3040-\u30ff\u4e00-\u9fff]Relay|Relay[\u3040-\u30ff\u4e00-\u9fff]/),
    ).toEqual([]);
  });

  it('a fallback is always フォールバック (not 代替)', () => {
    expect(offenders(/代替/)).toEqual([]);
  });

  it('katakana words keep their long vowel: サーバー, ユーザー, エディター, プロバイダー', () => {
    expect(
      offenders(
        /(サーバ|ユーザ|エディタ|プロバイダ|ブラウザ|ヘッダ|フォルダ|アダプタ|パラメータ|ルータ|ドライバ)(?!ー)/,
      ),
    ).toEqual([]);
  });

  it('a request is リクエスト and a record of requests is ログ (not 要求)', () => {
    expect(offenders(/要求/)).toEqual([]);
  });

  it('no apology, no exclamation, no plain-form sentence (the voice says what happened and what to do)', () => {
    const enBad = KEYS.filter((k) => /sorry|oops|unfortunately|whoops|uh-oh|!/i.test(EN[k]!));
    const jaBad = KEYS.filter((k) =>
      /申し訳|すみません|ごめん|残念|[!！]|(である|だ)。/.test(JA[k]!),
    );
    expect([...enBad, ...jaBad]).toEqual([]);
  });

  it('placeholders and plural forms line up', () => {
    const ph = (s: string) =>
      (s.match(/{{\s*[\w, ]+}}/g) ?? [])
        .map((x) => x.replace(/\s/g, ''))
        .sort()
        .join(',');
    const bad = KEYS.filter((k) => ph(JA[k]!) !== ph(EN[k]!));
    expect(bad).toEqual([]);
  });
});

/** The words a screen needs in its three unhappy or waiting moments. */
const SCREEN_STATES: Record<string, { loading: string[]; error: string[]; empty: string[] }> = {
  dashboard: {
    loading: ['dashboard.loading'],
    error: ['dashboard.error.title', 'dashboard.error.body', 'dashboard.error.retry'],
    empty: [
      'dashboard.requests.empty.title',
      'dashboard.requests.empty.body',
      'dashboard.keys.empty.title',
      'dashboard.keys.empty.body',
    ],
  },
  providers: {
    loading: ['providers.loading'],
    error: ['providers.error.title', 'providers.error.body', 'providers.error.retry'],
    empty: ['providers.empty.title', 'providers.empty.body', 'providers.empty.action'],
  },
  keys: {
    loading: ['keys.loading'],
    error: ['keys.error.title', 'keys.error.body', 'keys.error.retry'],
    empty: ['keys.empty.title', 'keys.empty.body'],
  },
  routes: {
    loading: ['routes.loading'],
    error: ['routes.error.title', 'routes.error.body', 'routes.error.retry'],
    empty: ['routes.empty.title', 'routes.empty.body', 'routes.empty.action'],
  },
  'routes simulate': {
    loading: ['routes.simulate.running'],
    error: ['routes.simulate.error.title', 'routes.simulate.error.unexpected'],
    empty: ['routes.simulate.result.empty'],
  },
  logs: {
    loading: ['logs.loading'],
    error: ['logs.error.title', 'logs.error.body', 'logs.error.retry', 'logs.readfail.title'],
    empty: ['logs.empty.title', 'logs.empty.body', 'logs.nomatch.title', 'logs.nomatch.body'],
  },
  'logs detail': {
    loading: ['logs.detail.loading'],
    error: ['logs.detail.error.title', 'logs.detail.error.body', 'logs.detail.error.retry'],
    empty: ['logs.detail.gone.title', 'logs.detail.gone.body'],
  },
  test: {
    loading: ['test.loading'],
    error: ['test.error.title', 'test.error.body', 'test.error.retry'],
    empty: ['test.empty.title', 'test.empty.body'],
  },
  config: {
    loading: ['config.loading'],
    error: ['config.loadFailed.title', 'config.loadFailed.body', 'config.loadFailed.retry'],
    empty: ['config.problem.empty', 'config.diff.empty'],
  },
  assistant: {
    loading: ['assistant.route.loading'],
    error: [
      'assistant.route.error',
      'assistant.error.unexpected.title',
      'assistant.error.unexpected.step',
    ],
    empty: [
      'assistant.empty.title',
      'assistant.empty.body',
      'assistant.empty.noRoutes.title',
      'assistant.empty.noRoutes.body',
    ],
  },
  onboarding: {
    loading: ['onboarding.loading'],
    error: ['readError.invalidConfig.title', 'readError.invalidConfig.body'],
    empty: ['onboarding.title'],
  },
};

describe('every screen has its loading, error and empty words, in both languages', () => {
  for (const [screen, s] of Object.entries(SCREEN_STATES)) {
    it(screen, () => {
      const absent: string[] = [];
      for (const k of [...s.loading, ...s.error, ...s.empty])
        for (const [lang, d] of [
          ['en', EN],
          ['ja', JA],
        ] as const)
          if (!(k in d) || d[k]!.trim() === '') absent.push(`${lang}:${k}`);
      expect(absent).toEqual([]);
    });
  }

  it('an error title says what happened and its body says what to do (it ends a sentence, not a shrug)', () => {
    const vague = /^(error|failed|something went wrong|エラー|失敗)\.?$/i;
    for (const k of KEYS.filter((x) => /\.error\.title$|\.readfail\.title$/.test(x)))
      for (const d of [EN, JA]) expect(vague.test(d[k]!.trim()), k).toBe(false);
  });

  it('the screens named here are the screens the app has (a new screen must be added above)', () => {
    const screens = readdirSync(join(SRC, 'features'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((n) => readdirSync(join(SRC, 'features', n)).some((f) => /Screen\.tsx$/.test(f)));
    const covered = new Set(Object.keys(SCREEN_STATES).map((k) => k.split(' ')[0]));
    // `config` is the settings screen, `connect` is the pre-connection gate (its errors are keys of its own)
    const missing = screens.filter((n) => !covered.has(n) && n !== 'connect');
    expect(missing).toEqual([]);
  });
});

/** A string that reads like a sentence or a label, found in code instead of in a language file. */
const PROSE = /[\u3040-\u30ff\u4e00-\u9fff]|[A-Za-z]{2,}\s+[A-Za-z]{2,}/;
/** Where the words are not for the person: what the model is told and shown, commands, CSS, internal errors. */
const NOT_FOR_PEOPLE: { file: RegExp; why: string; only?: string }[] = [
  {
    file: /features[/\\]assistant[/\\]reply[/\\]prompt\.ts$/,
    why: 'the system prompt is for the model',
  },
  {
    file: /features[/\\]assistant[/\\]context[/\\]pack\.ts$/,
    why: 'the context pack is text for the model (its review shows exactly this)',
  },
  { file: /features[/\\]config[/\\]cmTheme\.ts$/, why: 'CSS values' },
  {
    file: /features[/\\]connect[/\\]RelayMissing\.tsx$/,
    why: 'a shell command',
    only: 'frapto-relay serve',
  },
  {
    file: /app[/\\]shell[/\\]Theme\.tsx$/,
    why: 'a language is named in its own language',
    only: '日本語',
  },
];

describe('no words typed into code', () => {
  const lits = literals();
  const isClassList = (s: string) => /^[a-z0-9_-]+(\s+[a-z0-9_-]+)+$/.test(s) && /[_-]/.test(s);
  // Internal errors (thrown, never rendered) and the fixed codes a peer is mapped to.
  const internal = (l: Lit) => {
    const sf = SOURCES.get(l.file)!;
    let found = false;
    const visit = (n: ts.Node) => {
      if (
        ts.isStringLiteralLike(n) &&
        sf.getLineAndCharacterOfPosition(n.getStart()).line + 1 === l.line &&
        n.text === l.text
      ) {
        for (let p: ts.Node | undefined = n.parent; p && !found; p = p.parent) {
          if (
            (ts.isNewExpression(p) &&
              /^(Error|NetworkError|TypeError|RangeError)$/.test(p.expression.getText(sf))) ||
            (ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.SuperKeyword) ||
            (ts.isPropertyAssignment(p) && p.name.getText(sf) === 'message') ||
            (ts.isCallExpression(p) && /^(console\.\w+|invariant)$/.test(p.expression.getText(sf)))
          )
            found = true;
          if (ts.isStatement(p)) break;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  };

  it('code holds no sentence or label that a person would read', () => {
    const bad = lits
      .filter((l) => PROSE.test(l.text))
      .filter((l) => !isClassList(l.text))
      .filter(
        (l) => !NOT_FOR_PEOPLE.some((a) => a.file.test(l.file) && (!a.only || a.only === l.text)),
      )
      .filter((l) => !internal(l))
      .map((l) => `${rel(l.file)}:${l.line} ${JSON.stringify(l.text.slice(0, 60))}`);
    expect(bad).toEqual([]);
  });

  it('no text-bearing prop or attribute is given a literal (one word is text too)', () => {
    const TEXT_PROPS =
      /^(label|title|hint|placeholder|alt|description|heading|body|caption|legend|summary|tooltip|emptyText|aria-label|aria-description|aria-roledescription|aria-valuetext|aria-placeholder)$/;
    const bad: string[] = [];
    for (const [file, sf] of SOURCES) {
      const visit = (n: ts.Node) => {
        if (
          ts.isJsxAttribute(n) &&
          TEXT_PROPS.test(n.name.getText(sf)) &&
          n.initializer &&
          ts.isStringLiteral(n.initializer) &&
          /[A-Za-z\u3040-\u30ff\u4e00-\u9fff]/.test(n.initializer.text)
        ) {
          const { line } = sf.getLineAndCharacterOfPosition(n.getStart());
          bad.push(`${rel(file)}:${line + 1} ${n.getText(sf).slice(0, 60)}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(bad).toEqual([]);
  });

  it('the allowance for machine-facing text does not hide a screen', () => {
    for (const a of NOT_FOR_PEOPLE) {
      const hit = FILES.filter((f) => a.file.test(f));
      expect(hit.length, a.why).toBe(1);
      // a whole-file allowance is only for files that hold no screen text at all
      if (!a.only)
        expect(readFileSync(hit[0]!, 'utf8').includes('useTranslation'), a.why).toBe(false);
    }
  });
});

describe('the newest features never print what a peer said', () => {
  // Relay, a provider and the model all write text we do not control. The assistant, the
  // simulation and the log show a fixed sentence chosen by a code (type, class, status).
  const DIRS = [
    join(SRC, 'features', 'assistant'),
    join(SRC, 'features', 'routes', 'simulate'),
    join(SRC, 'features', 'routes', 'SimulateSlot.tsx'),
    join(SRC, 'features', 'logs'),
  ];
  const scope = FILES.filter((f) => DIRS.some((d) => f === d || f.startsWith(d + '/')));
  // Reads of `.message` that are a parser's own code, not a peer's words.
  const CODE_FIELDS = new Set(['features/assistant/reply/proposal.ts']);

  it('there are files in scope', () => {
    expect(scope.length).toBeGreaterThan(20);
  });

  it('no `.message`, `.detail` or `.problems` of an error or reply reaches the screen', () => {
    const bad: string[] = [];
    for (const f of scope) {
      if (CODE_FIELDS.has(rel(f))) continue;
      const sf = SOURCES.get(f)!;
      const visit = (n: ts.Node) => {
        if (
          ts.isPropertyAccessExpression(n) &&
          /^(message|detail|problems|stack)$/.test(n.name.text)
        ) {
          const { line } = sf.getLineAndCharacterOfPosition(n.getStart());
          bad.push(`${rel(f)}:${line + 1} ${n.getText(sf)}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(bad).toEqual([]);
  });
});

function rel(f: string): string {
  return relative(SRC, f).split('\\').join('/');
}
