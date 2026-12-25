// SPDX-License-Identifier: Apache-2.0
//
// Instruction files: guidance for the model that lives in files.
//
//   <config>/FRAPTO.md   the user's own            (label `user:FRAPTO.md`)
//   <root>/FRAPTO.md     the project's             (label `project:FRAPTO.md`)
//   <root>/AGENTS.md     the project's, shared with other tools (label `project:AGENTS.md`)
//
// Exactly these three paths are looked at: nothing is searched for, no parent directory is read (a file above the
// workspace root is not the workspace's), and the labels carry no absolute path.
//
// THE PROJECT'S FILES ARE UNTRUSTED. Whoever wrote them is not necessarily the person at the keyboard (a cloned
// repository, a pull request). They reach the model only as text inside a fence that says so (prompt.ts), and
// this loader makes sure they are small and plain: at most 32 KiB per file, a regular file (never a link, a pipe,
// a device or a directory: opened with O_NOFOLLOW and O_NONBLOCK and checked on the open descriptor), not binary,
// every control, escape, bidirectional and invisible character removed (terminal sanitiser; newline and tab stay),
// secrets masked when the caller gives the session redactor. Nothing in a file can change permissions, trust or
// the rules of the prompt: the files are never parsed, only quoted. A symbolic link is not followed even when it
// points inside the project: a link into `.git/` or to a credentials file would turn "read AGENTS.md" into
// "read anything".
//
// WHETHER project files are used at all is the caller's decision: `projectTrust` is asked (once, with a digest of
// the files' bytes) and anything but `true` leaves the project files out. Task 14 wires it to the trust store
// (`trusted-projects.json`) under `instructionsTrustKey(root)`; `-p` has nobody to ask and passes a gate that
// answers from the store only. Without a gate the files are loaded (the plan's interface); a caller that is
// not interactive and has no store should pass `() => false`.

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeForTerminal } from './terminal.js';

/** Each file is read up to this many bytes. */
export const MAX_INSTRUCTION_BYTES = 32 * 1024;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/**
 * The key under which trust in a project's instruction files is recorded in the trust store: a different key from
 * the project path itself (the same store holds trust in `.frapto/permissions.toml` under the plain path, one
 * hash per key), so trusting one does not replace the other.
 */
export function instructionsTrustKey(root: string): string {
  return `${root}\u0000frapto-instructions`;
}

export interface InstructionsResult {
  /** The files' text, one section per file, in order: user, project FRAPTO.md, project AGENTS.md. */
  text: string;
  /** Labels (not paths) of the files that contributed. */
  sources: string[];
  /** Any file was longer than 32 KiB and cut. */
  truncated: boolean;
  /** Files that exist but were not used, and why (fixed text, no file content). */
  skipped: string[];
  /** SHA-256 over the labels and bytes of the project files that were read; absent when there are none. */
  projectDigest?: string;
}

interface Source {
  label: string;
  path: string;
  project: boolean;
}

type Read =
  | { kind: 'missing' }
  | { kind: 'skip'; why: string }
  | { kind: 'ok'; text: string; truncated: boolean; sha256: string };

async function readSource(
  path: string,
  redact: ((s: string) => string) | undefined,
): Promise<Read> {
  let before;
  try {
    before = await lstat(path);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'skip', why: 'cannot be inspected' };
  }
  if (before.isSymbolicLink()) return { kind: 'skip', why: 'is a symbolic link' };
  if (!before.isFile()) return { kind: 'skip', why: 'is not a regular file' };
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (e) {
    return {
      kind: 'skip',
      why:
        (e as NodeJS.ErrnoException).code === 'ELOOP' ? 'is a symbolic link' : 'cannot be opened',
    };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) {
      return { kind: 'skip', why: 'is not a regular file' };
    }
    const buf = Buffer.alloc(MAX_INSTRUCTION_BYTES + 1);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const truncated = got > MAX_INSTRUCTION_BYTES;
    const bytes = buf.subarray(0, Math.min(got, MAX_INSTRUCTION_BYTES));
    if (bytes.includes(0)) return { kind: 'skip', why: 'is not a text file' };
    let text = bytes.toString('utf8');
    if (truncated && text.endsWith('\ufffd')) text = text.slice(0, -1); // a character cut in half
    text = sanitizeForTerminal(text).replace(/\r\n?/g, '\n');
    if (redact !== undefined) text = redact(text);
    text = text.replace(/[ \t]+$/gm, '').trim();
    if (truncated) {
      text += `\n[truncated: only the first ${MAX_INSTRUCTION_BYTES / 1024} KiB of this file was read]`;
    }
    return {
      kind: 'ok',
      text,
      truncated,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    return { kind: 'skip', why: 'cannot be read' };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export async function loadInstructions(o: {
  root: string;
  configDir: string;
  /** The session's redactor; applied to every file. */
  redact?: (s: string) => string;
  /** Asked once when project files exist; anything but `true` (or a throw) leaves them out. */
  projectTrust?: (project: { sha256: string; files: string[] }) => boolean | Promise<boolean>;
}): Promise<InstructionsResult> {
  const order: Source[] = [
    { label: 'user:FRAPTO.md', path: join(o.configDir, 'FRAPTO.md'), project: false },
    { label: 'project:FRAPTO.md', path: join(o.root, 'FRAPTO.md'), project: true },
    { label: 'project:AGENTS.md', path: join(o.root, 'AGENTS.md'), project: true },
  ];
  const skipped: string[] = [];
  const found: { src: Source; text: string; truncated: boolean; sha256: string }[] = [];
  for (const src of order) {
    const r = await readSource(src.path, o.redact);
    if (r.kind === 'skip') skipped.push(`${src.label} ${r.why}; it was not used`);
    else if (r.kind === 'ok' && r.text !== '') found.push({ src, ...r });
  }

  const project = found.filter((f) => f.src.project);
  let projectDigest: string | undefined;
  let use = found;
  if (project.length > 0) {
    const h = createHash('sha256');
    for (const f of project) h.update(`${f.src.label}\u0000${f.sha256}\n`);
    projectDigest = h.digest('hex');
    if (o.projectTrust !== undefined) {
      let ok = false;
      try {
        ok =
          (await o.projectTrust({
            sha256: projectDigest,
            files: project.map((f) => f.src.label),
          })) === true;
      } catch {
        ok = false;
      }
      if (!ok) {
        use = found.filter((f) => !f.src.project);
        skipped.push(
          'the project instruction files were not used: this project is not trusted yet',
        );
      }
    }
  }

  return {
    text: use.map((f) => `### From ${f.src.label}\n${f.text}`).join('\n\n'),
    sources: use.map((f) => f.src.label),
    truncated: use.some((f) => f.truncated),
    skipped,
    ...(projectDigest !== undefined ? { projectDigest } : {}),
  };
}
