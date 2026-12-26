// SPDX-License-Identifier: Apache-2.0
//
// The look of the terminal UI as named values (docs/cli-tui-design.md). Components ask for a ROLE ("kept", "gate"),
// never for a colour, so that NO_COLOR, 16 colours, an ASCII-only terminal and a screen reader all come from here.
//
//   proof   the blue pencil: the agent is working, the user's rail
//   gate    the highlighter: something needs a person
//   kept    the green tick: done, an added line
//   struck  the red pencil: failed, a removed line
//   quiet   graphite: everything secondary
//   band    the inverse title of the approval gate (nothing else on screen is inverse)
//   strong  bold only
//
// Body text has no role: it keeps the terminal's own foreground.

export type ColorLevel = 'none' | 'ansi16' | 'truecolor';
export type Role = 'proof' | 'gate' | 'kept' | 'struck' | 'quiet' | 'band' | 'strong' | 'body';

/** The props `<Text>` takes for a role (spread them; absent means "leave it as the terminal has it"). */
export interface Paint {
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
  inverse?: boolean;
}

export type GlyphName =
  | 'running'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'declined'
  | 'user'
  | 'bar'
  | 'caret'
  | 'ellipsis'
  | 'warn'
  | 'pointer'
  | 'note'
  | 'compact';

const UNICODE_GLYPHS: Record<GlyphName, string> = {
  running: '●',
  waiting: '◐',
  done: '✓',
  failed: '×',
  declined: '○',
  user: '▎',
  bar: '▌',
  caret: '›',
  ellipsis: '…',
  warn: '!',
  pointer: '›',
  note: '·',
  compact: '◇',
};

const ASCII_GLYPHS: Record<GlyphName, string> = {
  running: '*',
  waiting: '?',
  done: '+',
  failed: 'x',
  declined: 'o',
  user: '|',
  bar: '|',
  caret: '>',
  ellipsis: '...',
  warn: '!',
  pointer: '>',
  note: '-',
  compact: '~',
};

const TRUECOLOR: Record<Role, Paint> = {
  proof: { color: '#5B8CFF' },
  gate: { color: '#FFB02E' },
  kept: { color: '#3DBE8B' },
  struck: { color: '#F0544F' },
  quiet: { color: '#8B93A1' },
  band: { color: '#FFB02E', inverse: true, bold: true },
  strong: { bold: true },
  body: {},
};

const ANSI16: Record<Role, Paint> = {
  proof: { color: 'blueBright' },
  gate: { color: 'yellowBright' },
  kept: { color: 'green' },
  struck: { color: 'red' },
  quiet: { dimColor: true },
  band: { color: 'yellowBright', inverse: true, bold: true },
  strong: { bold: true },
  body: {},
};

const NONE: Record<Role, Paint> = {
  proof: {},
  gate: { bold: true },
  kept: {},
  struck: {},
  quiet: { dimColor: true },
  band: { inverse: true, bold: true },
  strong: { bold: true },
  body: {},
};

export interface Theme {
  color: ColorLevel;
  /** False: only ASCII is drawn (no block, box or other symbol characters). */
  unicode: boolean;
  /** A screen reader is in use: linear text, no bars, no colour. */
  plain: boolean;
  /** Anything that changes by itself (the elapsed-time counter). Off for reduced motion, plain mode and pipes. */
  motion: boolean;
  glyph(name: GlyphName): string;
  paint(role: Role): Paint;
}

export interface TerminalInfo {
  isTTY?: boolean;
  /** `tty.WriteStream.getColorDepth`: 1, 4, 8 or 24 */
  getColorDepth?: (env?: object) => number;
}

type Env = Record<string, string | undefined>;
const set = (v: string | undefined): boolean => v !== undefined && v !== '';

/** The first non-empty of LC_ALL, LC_CTYPE, LANG (the order the C library uses). */
function localeOf(env: Env): string {
  for (const k of ['LC_ALL', 'LC_CTYPE', 'LANG']) if (set(env[k])) return env[k] ?? '';
  return '';
}

export function detectTheme(env: Env, term: TerminalInfo = {}): Theme {
  const plain = env['INK_SCREEN_READER'] === 'true' || env['FRAPTO_PLAIN'] === '1';
  const dumb = (env['TERM'] ?? '') === 'dumb';

  let unicode = /utf-?8/i.test(localeOf(env)) && !dumb;
  if (env['FRAPTO_ASCII'] === '1') unicode = false;
  else if (env['FRAPTO_UNICODE'] === '1') unicode = true;
  if (plain) unicode = false;

  let color: ColorLevel;
  if (plain || set(env['NO_COLOR']) || dumb || env['FORCE_COLOR'] === '0') {
    color = 'none';
  } else {
    let depth = 1;
    try {
      depth = term.getColorDepth?.(env) ?? (term.isTTY === true ? 4 : 1);
    } catch {
      depth = 1;
    }
    const ct = (env['COLORTERM'] ?? '').toLowerCase();
    if (depth >= 24 || ct === 'truecolor' || ct === '24bit') color = 'truecolor';
    else if (depth >= 8)
      color = 'truecolor'; // 256 colours: the renderer picks the nearest, the hues are far apart
    else if (depth >= 4) color = 'ansi16';
    else color = 'none';
  }

  const motion = !plain && term.isTTY === true && env['FRAPTO_REDUCE_MOTION'] !== '1';
  const table = color === 'truecolor' ? TRUECOLOR : color === 'ansi16' ? ANSI16 : NONE;
  const glyphs = unicode ? UNICODE_GLYPHS : ASCII_GLYPHS;
  return {
    color,
    unicode,
    plain,
    motion,
    glyph: (n) => glyphs[n],
    paint: (r) => table[r],
  };
}

/** Text wider than this is hard to read: wide terminals get a left-aligned column, not a stretched one. */
export const MAX_TEXT_COLUMNS = 100;
export const textWidth = (columns: number): number =>
  Math.max(20, Math.min(columns, MAX_TEXT_COLUMNS));
