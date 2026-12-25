// SPDX-License-Identifier: Apache-2.0

/** What a secret reference looks like: it names where the secret is, it is not the secret. */
const REF = /^(keychain|env|file):/;
const NAME = /(authorization|api[-_]?key|apikey|token|secret|password|passwd|credential|cookie)/i;
/** `name = "value"`, also inside an inline table, with the name bare or quoted. */
const PAIR = /(?:^|[\s,{])(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const URL_USER = /:\/\/[^/\s"'@:]+:[^/\s"'@]+@/;
const STRING = /"([^"]*)"|'([^']*)'/g;

/**
 * Does the config text hold credentials written out instead of referred to?
 * The relay says so in a response header, but a browser reads that header only
 * when the relay lists it for cross-origin reads, so the screen looks at the text
 * as well. The text is only scanned in memory; nothing here logs or stores it.
 */
export function hasCredentialLiterals(text: string): boolean {
  let inKeys = false;
  for (const raw of text.split('\n')) {
    const line = raw.trimStart();
    if (line.startsWith('#')) continue;
    if (URL_USER.test(line)) return true;
    let rest = line;
    if (inKeys || /^keys\s*=/.test(line)) {
      const open: string = !inKeys ? line.slice(line.indexOf('=') + 1) : line;
      for (const m of open.matchAll(STRING)) {
        const v = m[1] ?? m[2] ?? '';
        if (v !== '' && !REF.test(v)) return true;
      }
      const stripped: string = open.replace(STRING, '');
      inKeys = !stripped.includes(']') && (inKeys || stripped.includes('['));
      rest = '';
    }
    if (rest === '') continue;
    for (const m of rest.matchAll(PAIR)) {
      const name = m[1] ?? m[2] ?? m[3] ?? '';
      const value = m[4] ?? m[5] ?? '';
      if (NAME.test(name) && value !== '' && !REF.test(value)) return true;
    }
  }
  return false;
}
