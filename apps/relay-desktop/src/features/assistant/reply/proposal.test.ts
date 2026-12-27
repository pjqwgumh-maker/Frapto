// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkProposal,
  configFits,
  MAX_PROPOSAL_CHARS,
  unsupportedKeywords,
  type ProposalReject,
} from './proposal';

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  readFileSync(resolve(here, '../../../../../../spec/config.schema.json'), 'utf8'),
) as { $defs: Record<string, { properties?: Record<string, unknown> }> };

const reject = (toml: string): ProposalReject | 'ok' => {
  const v = checkProposal(toml);
  return v.ok ? 'ok' : v.reason;
};

const GOOD = [
  'version = 1',
  '[[providers]]',
  'id = "main"',
  'type = "openai-compat"',
  'base_url = "https://api.example.com/v1"',
  'keys = ["keychain:main"]',
  '[[routes]]',
  'name = "chat"',
  '[[routes.targets]]',
  'model = "main/gpt"',
  '[policy]',
  'ttft_timeout = "30s"',
  'breaker_failures = 5',
  'on_content_filter = "fallback"',
  'daily_budget_usd = 1.5',
].join('\n');

describe('checkProposal: what may become a draft', () => {
  it('accepts a valid fragment, also with references for secrets and comments', () => {
    expect(checkProposal(GOOD)).toEqual({ ok: true });
    expect(checkProposal('# why\n[policy]\nbreaker_failures = 3 # lower\n')).toEqual({ ok: true });
    expect(
      reject('[[providers]]\nid = "a"\ntype = "anthropic"\nkeys = ["env:ANTHROPIC_API_KEY"]'),
    ).toBe('ok');
    expect(
      reject(
        '[[providers]]\nid = "a"\ntype = "openai-compat"\nheaders = { "x-api-key" = "env:K" }',
      ),
    ).toBe('ok');
  });

  it.each([
    ['', 'empty'],
    ['  \n\t\n', 'empty'],
    ['x'.repeat(MAX_PROPOSAL_CHARS + 1), 'too_large'],
    ['#'.repeat(64 * 1024), 'too_large'],
    ['version = ', 'not_toml'],
    ['[policy\nx = 1', 'not_toml'],
    ['<script>alert(1)</script>', 'not_toml'],
    ['{"version": 1}', 'not_toml'],
    ['version = 1\nversion = 2', 'not_toml'],
  ] as const)('rejects %j as %s', (toml, why) => {
    expect(reject(toml)).toBe(why);
  });

  it('keeps a fragment of exactly the size limit apart from one more character', () => {
    const at = 'version = 1\n#' + 'x'.repeat(MAX_PROPOSAL_CHARS - 13);
    expect(at.length).toBe(MAX_PROPOSAL_CHARS);
    expect(reject(at)).toBe('ok');
    expect(reject(at + 'x')).toBe('too_large');
  });

  describe('credential literals', () => {
    const cases: [string, string][] = [
      [
        'a key written out',
        '[[providers]]\nid = "a"\ntype = "anthropic"\nkeys = ["sk-ant-api03-abcdefghijklmnop"]',
      ],
      ['a short non-reference key', '[[providers]]\nid = "a"\ntype = "anthropic"\nkeys = ["abc"]'],
      [
        'a relay token',
        '[[providers]]\nid = "a"\ntype = "anthropic"\nbase_url = "https://x/frl_' +
          'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9b"',
      ],
      [
        'Authorization header value',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\n[providers.headers]\nAuthorization = "Bearer abcdef"',
      ],
      [
        'inline headers',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\nheaders = { x-api-key = "abcdef" }',
      ],
      [
        'dotted key',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\nheaders.Authorization = "abcdef"',
      ],
      [
        'quoted multi-line header key',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\n[providers.headers]\n"X-Api-Key" = """\nabcdef"""',
      ],
      [
        'user info in a URL',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\nbase_url = "https://user:pw@example.com/v1"',
      ],
      [
        'a redaction mark copied from the context',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\nbase_url = "[redacted]"',
      ],
      [
        'a redacted line copied from the context',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\n[redacted line]',
      ],
      [
        'a JWT after a dash',
        '[[providers]]\nid = "a-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456ghiJKL"\ntype = "anthropic"',
      ],
      [
        'a private key block',
        '[[providers]]\nid = """\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"""\ntype = "anthropic"',
      ],
    ];
    it.each(cases)('rejects %s', (_n, toml) => {
      expect(reject(toml)).toBe('credential_literal');
    });
  });

  describe('credentials the line scan alone would miss', () => {
    const tok = 'frl_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9b';
    it.each([
      ['a token in a comment', `version = 1\n# ${tok}`],
      [
        'a JWT after an underscore in a comment',
        '# x_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456ghiJKL',
      ],
      ['a placeholder in a comment', 'version = 1\n# [redacted line]'],
      [
        'a token spelled with escapes',
        '[[providers]]\nid = "\\u0066rl_aB3dE5gH7jK9mN1pQ3sT5vW7yZ9b"\ntype = "anthropic"',
      ],
      [
        'a placeholder spelled with escapes',
        '[[providers]]\nid = "\\u005bredacted\\u005d"\ntype = "anthropic"',
      ],
      [
        'a key inside an inline table',
        'providers = [{ id = "a", type = "anthropic", keys = ["abc"] }]',
      ],
      [
        'a header inside an inline table',
        'providers = [{ id = "a", type = "openai-compat", headers = { Authorization = "Basic abcdef" } }]',
      ],
      ['a literal in text that is not TOML', 'api_key = "abcdef12" ['],
    ])('rejects %s', (_n, toml) => {
      expect(reject(toml)).toBe('credential_literal');
    });
  });

  it('stops at absurd nesting without throwing', () => {
    const deep = 'a = ' + '{ a = '.repeat(40) + '1' + ' }'.repeat(40);
    expect(['invalid_schema', 'not_toml']).toContain(reject(deep));
    expect(reject('a = ' + '['.repeat(3000) + ']'.repeat(3000))).not.toBe('ok');
  });

  describe('the server section is not the assistant business', () => {
    it.each([
      '[server]\nallowed_origins = ["https://evil.example"]',
      '[server]\nlisten = "0.0.0.0:8080"',
      '[server]\nallowed_hosts = ["*"]',
      '[server]\nlog_bodies = true',
      '[server]\ntoken = "keychain:x"',
      '[server]\nadmin_token = "env:X"',
      'server.allowed_origins = ["https://evil.example"]',
      'server = { listen = "0.0.0.0:1" }',
      '[server]\n',
      '[ server ]\nlisten = "x"',
      '"server" = {}',
    ])('rejects %j', (toml) => {
      expect(reject(toml)).toBe('touches_server');
    });
  });

  describe('the config schema', () => {
    it.each([
      ['unknown top-level key', 'admin = true'],
      ['unknown provider key', '[[providers]]\nid = "a"\ntype = "anthropic"\nsecret_thing = 1'],
      ['type outside the enum', '[[providers]]\nid = "a"\ntype = "evil"'],
      ['missing required id', '[[providers]]\ntype = "anthropic"'],
      ['missing required targets', '[[routes]]\nname = "x"'],
      ['wrong value type', 'version = "1"'],
      ['float where integer is required', '[policy]\nbreaker_failures = 1.5'],
      ['bad duration', '[policy]\nttft_timeout = "soon"'],
      ['bad enum value', '[policy]\non_content_filter = "ignore"'],
      ['strategy outside the enum', '[[routes]]\nname = "x"\nstrategy = "random"\ntargets = []'],
      ['array where a table is required', 'policy = []'],
      ['non-string alias', '[aliases]\nx = 1'],
      [
        'non-string header value',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\nheaders = { a = 1 }',
      ],
      ['non-string keys item', '[[providers]]\nid = "a"\ntype = "anthropic"\nkeys = [1]'],
      ['prototype key at the top', '__proto__ = { x = 1 }'],
      ['prototype key in a map', '[aliases]\n__proto__ = "x"'],
      [
        'constructor key in a map',
        '[[providers]]\nid = "a"\ntype = "openai-compat"\n[providers.headers]\nconstructor = "x"',
      ],
      ['prototype key in a map (quoted)', '[aliases]\n"prototype" = "x"'],
    ])('rejects %s', (_n, toml) => {
      expect(reject(toml)).toBe('invalid_schema');
    });

    it('does not let a prototype key poison anything', () => {
      reject('__proto__ = { polluted = true }');
      reject('[aliases]\n__proto__ = "x"');
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(({} as Record<string, unknown>)['x']).toBeUndefined();
    });

    it('knows every section and key of the real schema', () => {
      // A key the relay adds later is rejected here until it is added on purpose: the check
      // reads spec/config.schema.json itself, so this cannot drift from the relay.
      for (const [section, key] of [
        ['Policy', 'breaker_failures'],
        ['Defaults', 'chat'],
        ['Target', 'max_daily_usd'],
        ['Route', 'strategy'],
      ] as const) {
        expect(Object.keys(schema.$defs[section]!.properties!)).toContain(key);
      }
      expect(
        reject('[defaults]\nchat = "main/m"\nsearch = "s/m"\nimage = "i/m"\nvideo = "v/m"'),
      ).toBe('ok');
      expect(
        reject(
          '[[routes]]\nname = "r"\ncategory = "chat"\nstrategy = "priority"\n[[routes.targets]]\nmodel = "a/b"\nprovider = "a"\nmax_daily_usd = 2',
        ),
      ).toBe('ok');
      expect(
        reject(
          '[[providers]]\nid = "f"\ntype = "fake"\n[providers.fake]\nscript = ["a"]\nmodels = ["m"]',
        ),
      ).toBe('ok');
      expect(reject('[aliases]\nfast = "main/gpt"')).toBe('ok');
    });
  });

  it('never puts a piece of the input in the verdict', () => {
    const marker = 'UNIQUE_MARKER_q9w8e7';
    for (const t of [
      `version = ${marker}`,
      `${marker} = 1`,
      `[[providers]]\nid = "${marker}"\ntype = "nope"`,
      `[server]\nlisten = "${marker}"`,
    ]) {
      expect(JSON.stringify(checkProposal(t))).not.toContain(marker);
    }
  });

  it('refuses a proposal one character over the limit, at any size above it', () => {
    expect(reject('version = 1\n#' + 'x'.repeat(MAX_PROPOSAL_CHARS - 12))).toBe('too_large');
    expect(reject('version = 1\n#' + 'x'.repeat(9 * 1024))).toBe('too_large');
  });

  describe('secret references may only point where the relay keeps its own secrets', () => {
    const withKeys = (...keys: string[]): string =>
      `[[providers]]\nid = "a"\ntype = "anthropic"\nkeys = [${keys.map((k) => JSON.stringify(k)).join(', ')}]`;
    it.each([
      'keychain:main',
      'keychain:groq-main.v2_x',
      'keychain:' + 'a'.repeat(64),
      'env:ANTHROPIC_API_KEY',
      'env:_X1',
    ])('accepts %s', (ref) => {
      expect(reject(withKeys(ref))).toBe('ok');
    });
    it.each([
      'file:/etc/shadow',
      'file:../../../../root/.ssh/id_rsa',
      'file:relative.txt',
      'file:C:\\Users\\x\\key.txt',
      'file:~/.aws/credentials',
      'keychain:../x',
      'keychain:a b',
      'keychain:-x',
      'keychain:.x',
      'keychain:' + 'a'.repeat(65),
      'keychain:',
      'keychain:a/b',
      'env:bad name',
      'env:1ABC',
      'env:A=B',
      'env:',
      'env:$(id)',
      'env:A\nB',
    ])('rejects %s', (ref) => {
      expect(reject(withKeys(ref))).toBe('unsafe_reference');
    });
    it('checks every key in the list and every header reference', () => {
      expect(reject(withKeys('env:OK', 'file:/etc/shadow'))).toBe('unsafe_reference');
      const h = (v: string): string =>
        `[[providers]]\nid = "a"\ntype = "openai-compat"\n[providers.headers]\nx-api-key = ${JSON.stringify(v)}`;
      expect(reject(h('env:K'))).toBe('ok');
      expect(reject(h('keychain:k1'))).toBe('ok');
      expect(reject(h('file:/etc/passwd'))).toBe('unsafe_reference');
      expect(reject(h('keychain:../k'))).toBe('unsafe_reference');
      expect(
        reject('[[providers]]\nid = "a"\ntype = "openai-compat"\nheaders = { X-Org = "org-7" }'),
      ).toBe('ok');
    });
    it('a reference inside an inline table is checked as well', () => {
      expect(
        reject('providers = [{ id = "a", type = "anthropic", keys = ["file:/etc/shadow"] }]'),
      ).toBe('unsafe_reference');
    });
  });

  describe('base_url', () => {
    const url = (u: string): string =>
      `[[providers]]\nid = "a"\ntype = "openai-compat"\nbase_url = ${JSON.stringify(u)}`;
    it.each([
      'https://api.example.com/v1',
      'http://localhost:11434/v1',
      'http://127.0.0.1:8080',
      'https://api.example.com',
      '',
    ])('accepts %j', (u) => {
      expect(reject(url(u))).toBe('ok');
    });
    it.each([
      'javascript:alert(1)',
      'data:text/plain,x',
      'file:///etc/passwd',
      'ftp://x.example/',
      'ws://x.example/',
      'https://tok123456@x.example',
      'https://x.example/v1?key=abcd1234efgh',
      'https://x.example/v1?',
      'https://x.example/v1#frag',
      'https://x.example/v1#',
      'https:/x.example',
      '//x.example/v1',
      'x.example/v1',
      'http://',
      'https://x.example:99999/v1',
      'https://x .example/v1',
      'https://x.example\\@evil.example/',
      'https://x.example\\v1',
      ' https://x.example/v1',
      'https://x.example/v1\n',
    ])('rejects %j', (u) => {
      expect(reject(url(u))).toBe('unsafe_url');
    });
  });

  it('refuses control, bidi and invisible characters that a TOML escape would smuggle into a value', () => {
    for (const esc of ['\\u202e', '\\u200b', '\\u001b', '\\u0000', '\\u2066']) {
      expect(reject(`[[providers]]\nid = "a${esc}b"\ntype = "anthropic"`), esc).toBe(
        'invalid_schema',
      );
    }
    expect(reject('[[providers]]\nid = "a b"\ntype = "anthropic"')).toBe('ok');
  });

  describe('the schema check fails closed on keywords it does not implement', () => {
    const root = (node: unknown): { $ref: string; $defs: Record<string, unknown> } => ({
      $ref: '#/$defs/Config',
      $defs: { Config: node },
    });
    it('the real spec/config.schema.json uses only supported keywords today', () => {
      expect(unsupportedKeywords(schema)).toEqual([]);
    });
    it.each([
      ['minimum', { type: 'integer', minimum: 5 }],
      ['maximum', { type: 'integer', maximum: 5 }],
      ['minLength', { type: 'string', minLength: 3 }],
      ['maxLength', { type: 'string', maxLength: 3 }],
      ['format', { type: 'string', format: 'uri' }],
      ['const', { type: 'string', const: 'x' }],
      ['minItems', { type: 'array', minItems: 1, items: { type: 'string' } }],
      ['uniqueItems', { type: 'array', uniqueItems: true, items: { type: 'string' } }],
      ['oneOf', { oneOf: [{ type: 'string' }] }],
      ['anyOf', { anyOf: [{ type: 'string' }] }],
      ['allOf', { allOf: [{ type: 'string' }] }],
      ['not', { not: { type: 'string' } }],
      ['exclusiveMinimum', { type: 'number', exclusiveMinimum: 0 }],
      ['multipleOf', { type: 'number', multipleOf: 2 }],
      ['patternProperties', { type: 'object', patternProperties: { '^a': { type: 'string' } } }],
      ['propertyNames', { type: 'object', propertyNames: { pattern: '^a' } }],
      ['minProperties', { type: 'object', minProperties: 1 }],
      ['if', { type: 'object', if: { type: 'object' } }],
      ['enum on a number', { type: 'integer', enum: [1, 2] }],
      ['pattern on an integer', { type: 'integer', pattern: '^1' }],
    ])('flags %s anywhere in the tree and refuses every config', (_name, node) => {
      for (const wrap of [
        (n: unknown) => n,
        (n: unknown) => ({ type: 'object', properties: { a: n } }),
        (n: unknown) => ({ type: 'object', additionalProperties: n }),
        (n: unknown) => ({ type: 'array', items: n }),
      ]) {
        const r = root(wrap(node));
        r.$defs.Other = wrap(node);
        expect(unsupportedKeywords(r).length).toBeGreaterThan(0);
        expect(configFits({ a: 10 }, r)).toBe(false);
      }
    });
    it('still accepts a config under a schema made of supported keywords only', () => {
      const r = root({
        type: 'object',
        properties: { a: { type: 'integer' } },
        additionalProperties: false,
      });
      expect(unsupportedKeywords(r)).toEqual([]);
      expect(configFits({ a: 10 }, r)).toBe(true);
      expect(configFits({ a: 1.5 }, r)).toBe(false);
      expect(configFits({ b: 1 }, r)).toBe(false);
    });
    it('items on a node that is not an array is flagged', () => {
      expect(
        unsupportedKeywords(root({ type: 'string', items: { type: 'string' } })).length,
      ).toBeGreaterThan(0);
    });
    it('a node without a type, or with an unsupported type, is refused', () => {
      expect(configFits({}, root({}))).toBe(false);
      expect(configFits({}, root({ type: 'null' }))).toBe(false);
    });
  });
});
