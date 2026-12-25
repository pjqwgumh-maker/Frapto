// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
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
    expect(splitCommand('a\0b').unsafe).toContain('malformed');
    expect(splitCommand('a\udc00').unsafe).toContain('malformed');
  });

  it('a very long run of operators or quotes stays linear', () => {
    const t = Date.now();
    splitCommand(';'.repeat(100_000));
    splitCommand("'a' ".repeat(30_000));
    splitCommand('a && '.repeat(30_000));
    splitCommand(' '.repeat(100_000) + 'a' + ' '.repeat(50_000));
    splitCommand('$('.repeat(50_000));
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
