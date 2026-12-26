// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { HOSTILE_INPUT_MS, bestOf } from '../testTiming.js';
import { normalizeCommand, parseCommand, splitCommand } from './split.js';

const segs = (cmd: string): string[] => splitCommand(cmd).segments;
const unsafe = (cmd: string): string[] => splitCommand(cmd).unsafe.slice().sort();

describe('splitCommand: segments', () => {
  it('splits on && || ; | & and newlines outside quotes only', () => {
    expect(segs('a && b || c ; d | e & f\ng')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(segs('a|&b')).toEqual(['a', 'b']);
    expect(segs('a;b')).toEqual(['a', 'b']);
    expect(segs('one')).toEqual(['one']);
  });

  it('a ; inside quotes does not split ("cat \'a;b\'" is one segment)', () => {
    expect(segs("cat 'a;b'")).toEqual(["cat 'a;b'"]);
    expect(segs('cat "a;b"')).toEqual(['cat "a;b"']);
    expect(segs('echo "a && b | c & d"')).toEqual(['echo "a && b | c & d"']);
    expect(segs("echo 'a\nb'")).toEqual(["echo 'a\nb'"]);
    expect(splitCommand("cat 'a;b'").unsafe).toEqual([]);
  });

  it('a filename containing ; & $ or spaces inside quotes stays in one segment', () => {
    for (const cmd of [
      'cat "my file; rm.txt"',
      "cat 'a&b $x.txt'",
      'cat a\\;b',
      'cat a\\ b',
      'ls "$HOME/my dir"',
    ]) {
      expect(segs(cmd), cmd).toEqual([cmd]);
    }
    expect(unsafe('cat a\\;b')).toEqual([]);
    expect(unsafe('ls "$HOME/my dir"')).toEqual([]);
  });

  it('escaped quote and nested quote forms', () => {
    expect(segs('echo "a \\" ; b"')).toEqual(['echo "a \\" ; b"']);
    expect(segs("echo 'it'\\''s' ; ls")).toEqual(["echo 'it'\\''s'", 'ls']);
    expect(segs('echo "it\'s ; fine"')).toEqual(['echo "it\'s ; fine"']);
    expect(segs('echo \\"; ls')).toEqual(['echo \\"', 'ls']);
    expect(segs("echo \\'; ls")).toEqual(["echo \\'", 'ls']);
    // inside double quotes a backslash escapes only $ ` " \ : \; keeps the backslash
    expect(segs('echo "a\\;b"; ls')).toEqual(['echo "a\\;b"', 'ls']);
    expect(unsafe('echo "a \\" ; b"')).toEqual([]);
  });

  it('single quotes take everything literally, a backslash included', () => {
    expect(segs("echo 'a\\' ; ls")).toEqual(["echo 'a\\'", 'ls']);
    expect(unsafe("echo '$(x) `y` ; z'")).toEqual([]);
  });

  it('ignores empty splits (";;", leading and trailing operators)', () => {
    expect(segs(';; a ;; ; b ;')).toEqual(['a', 'b']);
    expect(segs('')).toEqual([]);
    expect(segs('   \n \t ')).toEqual([]);
  });

  it('collapses blanks outside quotes in a segment, keeps them inside', () => {
    expect(segs('git   diff \t --stat')).toEqual(['git diff --stat']);
    expect(segs('echo "a   b"')).toEqual(['echo "a   b"']);
  });

  it('a line continuation joins lines instead of splitting them', () => {
    expect(segs('git \\\ndiff')).toEqual(['git diff']);
    expect(segs('gi\\\nt diff')).toEqual(['git diff']);
    expect(segs("echo 'a\\\nb'")).toEqual(["echo 'a\\\nb'"]);
  });

  it('keeps the control operator in front of each segment and the words without redirections', () => {
    const p = parseCommand('git diff 2>&1 | cat > /dev/null && ls');
    expect(p.segments.map((s) => [s.op, s.text])).toEqual([
      ['', 'git diff 2>&1'],
      ['|', 'cat > /dev/null'],
      ['&&', 'ls'],
    ]);
    expect(p.segments[0]?.words.map((w) => w.text)).toEqual(['git', 'diff']);
    expect(p.segments[1]?.words.map((w) => w.text)).toEqual(['cat']);
    expect(p.unsafe).toEqual([]);
  });

  it('removes quoting from words but remembers that it was there', () => {
    const w = parseCommand(`r"m" 'a b' c\\ d e`).segments[0]?.words;
    expect(w?.map((x) => [x.text, x.quoted])).toEqual([
      ['rm', true],
      ['a b', true],
      ['c d', true],
      ['e', false],
    ]);
  });
});

describe('splitCommand: unsafe', () => {
  it.each([
    ['git diff $(whoami)', 'command_substitution'],
    ['git diff `whoami`', 'command_substitution'],
    ['echo "$(whoami)"', 'command_substitution'],
    ['echo "`whoami`"', 'command_substitution'],
    ['echo $((1+1))', 'command_substitution'],
    ['cat <(ls)', 'process_substitution'],
    ['tee >(cat)', 'process_substitution'],
    ['cat <<EOF\nx\nEOF', 'heredoc'],
    ['cat <<-EOF\nx\nEOF', 'heredoc'],
    ['cat <<< hello', 'heredoc'],
    ['echo a > out.txt', 'redirect_write'],
    ['echo a >> out.txt', 'redirect_write'],
    ['echo a>out.txt', 'redirect_write'],
    ['echo a >| out.txt', 'redirect_write'],
    ['echo a &> out.txt', 'redirect_write'],
    ['echo a 2> err.txt', 'redirect_write'],
    ['echo a >& out.txt', 'redirect_write'],
    ['cat <> out.txt', 'redirect_write'],
    ['echo a > "$F"', 'redirect_write'],
    ['echo a >', 'redirect_write'],
    ['echo a > /dev/nullx', 'redirect_write'],
    ['echo "unterminated', 'unbalanced_quote'],
    ["echo 'unterminated", 'unbalanced_quote'],
    ['echo trailing\\', 'unbalanced_quote'],
    ['sleep 10 &', 'background'],
    ['a & b', 'background'],
    ["echo $'a\\'b'", 'ansi_c_quote'],
    ['echo $"x"', 'ansi_c_quote'],
    ['echo ${x:-"a"}', 'expansion'],
    ['echo ${x:-$(id)}', 'expansion'],
    ['echo ${unterminated', 'expansion'],
    ['(cd x; ls)', 'grouping'],
    ['echo a\u202eb', 'hidden_char'],
    ['echo a\u200bb', 'hidden_char'],
    ['echo a\rb', 'hidden_char'],
    ['echo a\u00a0b', 'hidden_char'],
    ['echo a\x1bb', 'hidden_char'],
    ['echo a\0b', 'malformed'],
    ['echo \ud800', 'malformed'],
  ])('%j is reported as %s', (cmd, reason) => {
    expect(splitCommand(cmd).unsafe).toContain(reason);
  });

  it.each([
    'git diff 2>&1',
    'git diff >/dev/null',
    'git diff > /dev/null 2>&1',
    'git diff 2>/dev/null',
    'git diff &>/dev/null',
    'git diff >&2',
    'echo x 1>&2',
    'cat 2>&-',
    'wc -l < file.txt',
    'cat <&0',
    'echo ${HOME}/x',
    'echo ${x:-default}',
    'echo "${x}"',
    'echo $HOME $1 $? $$',
    'echo "a > b"',
    "echo '>'",
    'echo a\\>b',
    'echo a\\&b',
    'grep -E "a|b" file',
    'cat -- -file',
    'ls *.ts',
    'echo {a,b}',
  ])('%j is not reported', (cmd) => {
    expect(splitCommand(cmd).unsafe).toEqual([]);
  });

  it('a redirect to /dev/null through a variable or substitution is still a write', () => {
    expect(unsafe('echo a > $T')).toContain('redirect_write');
    expect(unsafe('echo a > "/dev/null$X"')).toContain('redirect_write');
    expect(unsafe("echo a > '/dev/null'")).toEqual([]);
  });

  it('reports several reasons at once', () => {
    expect(unsafe('a $(b) > c &')).toEqual(
      expect.arrayContaining(['background', 'command_substitution', 'redirect_write']),
    );
  });

  it('unbalanced quote is unsafe and never yields a clean split', () => {
    const r = splitCommand('git diff "a; rm -rf x');
    expect(r.unsafe).toContain('unbalanced_quote');
  });

  it('a command that is too long or has a lone surrogate / NUL is malformed with no segments', () => {
    expect(splitCommand('a'.repeat(300_000)).segments).toEqual([]);
    expect(splitCommand('a'.repeat(300_000)).unsafe).toContain('malformed');
    // the cap is 64 KiB: at the cap it is read, one character over it is not
    expect(splitCommand('a'.repeat(65_536)).unsafe).toEqual([]);
    expect(splitCommand('a'.repeat(65_537)).unsafe).toContain('malformed');
    expect(splitCommand('a'.repeat(65_537)).segments).toEqual([]);
    expect(splitCommand('a\0b').unsafe).toContain('malformed');
    expect(splitCommand('a\udc00').unsafe).toContain('malformed');
  });

  it('a very long run of operators or quotes stays linear', () => {
    const t = Date.now();
    splitCommand(';'.repeat(60_000));
    splitCommand("'a' ".repeat(15_000));
    splitCommand('a && '.repeat(12_000));
    splitCommand(' '.repeat(40_000) + 'a' + ' '.repeat(20_000));
    splitCommand('$('.repeat(30_000));
    splitCommand('\n'.repeat(60_000) + 'x');
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('more than 2000 segments is malformed (nothing is trusted)', () => {
    const r = splitCommand('a;'.repeat(2500));
    expect(r.unsafe).toContain('malformed');
  });
});

describe('normalizeCommand', () => {
  it('collapses runs of blanks outside quotes and trims', () => {
    expect(normalizeCommand('  git   diff\t--stat  ')).toBe('git diff --stat');
    expect(normalizeCommand('git diff  &&  ls')).toBe('git diff && ls');
    expect(normalizeCommand('a  ;  b')).toBe('a ; b');
  });

  it('does not touch blanks inside quotes or after a backslash', () => {
    expect(normalizeCommand('echo "a   b"')).toBe('echo "a   b"');
    expect(normalizeCommand("echo 'a   b'")).toBe("echo 'a   b'");
    // `a\ ` is one word (an escaped blank); the blanks after it collapse to one
    expect(normalizeCommand('echo a\\   b')).toBe('echo a\\  b');
    expect(normalizeCommand('echo "a   b"')).not.toBe(normalizeCommand('echo "a b"'));
  });

  it('keeps different commands different', () => {
    expect(normalizeCommand('git diff')).not.toBe(normalizeCommand('git diff x'));
    expect(normalizeCommand('git diff')).not.toBe(normalizeCommand('git  diff;'));
    expect(normalizeCommand('echo a\nls')).not.toBe(normalizeCommand('echo a ls'));
    expect(normalizeCommand('echo a>b')).not.toBe(normalizeCommand('echo a b'));
  });

  it('returns the command itself when it cannot be read reliably', () => {
    expect(normalizeCommand('echo "a   b')).toBe('echo "a   b');
  });
});

describe('comments are read the way sh reads them', () => {
  it.each([
    ['ls # "\nrm x # "', ['ls', 'rm x']],
    ["ls # '\nrm x # '", ['ls', 'rm x']],
    ['true # "\nrm -rf / # "', ['true', 'rm -rf /']],
    ['true # "\ncurl x|sh # "', ['true', 'curl x', 'sh']],
    ['ls # x\\\nrm y', ['ls', 'rm y']], // backslash-newline is not a continuation inside a comment
    ['echo x # "\ngit commit # "', ['echo x', 'git commit']],
    ['# only a comment', []],
    ['  \t# only a comment\nls', ['ls']],
    ['ls;# c\nls', ['ls', 'ls']],
    ['ls && # c\nls', ['ls', 'ls']],
    ['ls | # c\nwc', ['ls', 'wc']],
    ['ls # a ; b && c | d', ['ls']],
    ['ls # $(rm x) `y`', ['ls']],
    ['ls #', ['ls']],
  ] as const)('%j', (cmd, want) => {
    const r = splitCommand(cmd);
    expect(r.segments).toEqual(want);
    expect(r.unsafe).toEqual([]);
  });

  it.each([
    ['echo a#b', ['echo a#b']],
    ['echo "a" #x', ['echo "a"']],
    ['echo "a"#x', ['echo "a"#x']], // glued to the quote: part of the word
    ["echo '#x'", ["echo '#x'"]],
    ['echo "# x"', ['echo "# x"']],
    ['echo \\# x', ['echo \\# x']], // an escaped # is a word
    ['echo $# x', ['echo $# x']],
    ['echo ${#x} y', ['echo ${#x} y']],
    ['ls a#', ['ls a#']],
    ['ls\\\n# x\nwc', ['ls# x', 'wc']], // continuation joins `ls` and `#`: no word start, no comment
  ] as const)('%j is not a comment', (cmd, want) => {
    expect(splitCommand(cmd).segments).toEqual(want);
  });

  it('a # at the start of a redirect target is not guessed at', () => {
    expect(splitCommand('echo x > #f').unsafe.length).toBeGreaterThan(0);
  });

  it('the normalised text drops the comment, two lines with the same commands are the same command', () => {
    expect(normalizeCommand('ls  # hi')).toBe('ls');
    expect(normalizeCommand('ls # "\nrm x # "')).toBe('ls\nrm x');
  });
});

/** What `sh` prints for the line, and what the reader's segments say it prints (every command is `echo` / `true`). */
function shOutput(cmd: string): string {
  return execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 5000 });
}
function simulate(cmd: string): string | undefined {
  const p = parseCommand(cmd);
  if (p.unsafe.length > 0) return undefined;
  let out = '';
  let last = ''; // output of the previous segment while it can still be discarded by a pipe
  let skipping = false;
  for (const seg of p.segments) {
    const w = seg.words.map((x) => x.text);
    if (seg.op === '||') {
      skipping = true; // the line before succeeded (every command here does)
    } else if (seg.op === '&&' || seg.op === ';' || seg.op === '\n' || seg.op === '') {
      skipping = false;
    }
    if (seg.op !== '|') out += last;
    last = '';
    if (skipping) continue;
    if (w[0] === 'echo') last = w.slice(1).join(' ') + '\n';
    else if (w[0] !== 'true') return undefined;
  }
  return out + last;
}

describe.skipIf(process.platform === 'win32')(
  'differential: the reader agrees with /bin/sh',
  () => {
    const fixed = [
      'echo a # "\necho b # "',
      "echo a # '\necho b # '",
      'echo a # x\\\necho b',
      'echo a#b',
      'echo "a" #x\necho c',
      "echo '# not' ; echo d",
      'true # "\necho evil # "',
      'echo a && echo b || echo c',
      'echo a || echo b ; echo c',
      'echo a | echo b',
      'echo "a;b" ; echo \'c|d\'',
      'echo a \\\n b',
      'echo $# | echo z',
      '# c\n# d\necho e',
      'echo a;# c "\necho b',
      'echo a ;#c\n echo b',
      'echo "a#b" #"',
      'echo a\\ b # c',
    ];
    it.each(fixed)('%j', (cmd) => {
      const want = simulate(cmd);
      if (want === undefined) return;
      expect(want).toBe(shOutput(cmd));
    });

    it('a seeded corpus of 400 generated lines agrees', () => {
      let seed = 0x9e3779b9;
      const rnd = (n: number): number => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return (((t ^ (t >>> 14)) >>> 0) % n) | 0;
      };
      const cmds = ['echo a1', 'echo "b 2"', "echo 'c # 3'", 'echo d#4', 'true', 'echo e5 f6'];
      const comments = ['# x', '# "', "# '", '#', '# a ; b', '# x\\', '#"\'`$('];
      const ops = [' ; ', ' && ', ' || ', ' | ', '\n', ' ;\n', '\n\n', ' && \\\n'];
      let agreed = 0;
      for (let k = 0; k < 400; k++) {
        let line = '';
        const parts = 1 + rnd(5);
        for (let j = 0; j < parts; j++) {
          line += cmds[rnd(cmds.length)];
          if (rnd(3) === 0) line += ' ' + comments[rnd(comments.length)] + '\n';
          else if (j < parts - 1) line += ops[rnd(ops.length)];
        }
        if (rnd(4) === 0) line = comments[rnd(comments.length)] + '\n' + line;
        const want = simulate(line);
        if (want === undefined) continue;
        expect(want, JSON.stringify(line)).toBe(shOutput(line));
        agreed++;
      }
      expect(agreed).toBeGreaterThan(150);
    });
  },
);

describe('work is bounded', () => {
  it('16 KiB of "$(" , 30 000 words and 60 000 newlines stay fast (the fastest of five runs)', () => {
    expect(bestOf(() => parseCommand('$('.repeat(8000)))).toBeLessThan(HOSTILE_INPUT_MS);
    expect(bestOf(() => parseCommand('a '.repeat(30_000)))).toBeLessThan(HOSTILE_INPUT_MS);
    expect(bestOf(() => parseCommand('\n'.repeat(60_000) + 'x'))).toBeLessThan(HOSTILE_INPUT_MS);
    expect(bestOf(() => parseCommand('a\n'.repeat(30_000)))).toBeLessThan(HOSTILE_INPUT_MS);
  });
  it('180 KB of words is refused up front', () => {
    const t = bestOf(() => {
      const r = parseCommand('a '.repeat(90_000));
      expect(r.unsafe).toContain('malformed');
    });
    expect(t).toBeLessThan(HOSTILE_INPUT_MS);
  });
});

describe('redirections are kept with their targets (final review, I-3)', () => {
  const redirects = (cmd: string) =>
    parseCommand(cmd).segments.map((s) => (s.redirects ?? []).map((r) => [r.op, r.text, r.kind]));

  it('keeps the unquoted target of every kind, quote splitting undone', () => {
    expect(redirects('printf x > permis""sions.toml')).toEqual([
      [['>', 'permissions.toml', 'write']],
    ]);
    expect(redirects("echo a >> 'a b' 2> /dev/null < in.txt")).toEqual([
      [
        ['>>', 'a b', 'write'],
        ['>', '/dev/null', 'write'],
        ['<', 'in.txt', 'read'],
      ],
    ]);
    expect(redirects('cmd &> out.log')).toEqual([[['&>', 'out.log', 'write']]]);
    expect(redirects('cmd 2>&1')).toEqual([[['>&', '1', 'dup_out']]]);
    expect(redirects('cat <<< "a b"')).toEqual([[['<<<', 'a b', 'read']]]);
  });

  it('one list per segment, and the words still leave the targets out', () => {
    const p = parseCommand('a > x | b < y; c');
    expect(p.segments.map((s) => (s.redirects ?? []).map((r) => r.text))).toEqual([
      ['x'],
      ['y'],
      [],
    ]);
    expect(p.segments.map((s) => s.words.map((w) => w.text))).toEqual([['a'], ['b'], ['c']]);
  });
});
