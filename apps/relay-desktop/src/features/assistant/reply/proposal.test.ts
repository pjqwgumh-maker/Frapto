// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkProposal, MAX_PROPOSAL_CHARS, type ProposalReject } from './proposal';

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
});
