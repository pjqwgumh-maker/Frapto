// SPDX-License-Identifier: Apache-2.0
//
// The part of the sandbox profile that depends on WHICH MCP server is started. A server's private working directory
// is `<data>/mcp/<name>`: inside Frapto's data directory, which holds the sessions, the audit log and the trust
// records and must stay unreadable to the server. So for a server whose directory is inside a protected root the root
// is not protected whole: everything in it is, except the way down to the server's own directory.
import { join, sep } from 'node:path';

const isInside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/**
 * `roots`: Frapto's directories as real paths (configuration, data, run). `root`: the server's working directory
 * (real). `list` reads a directory. Returns the paths to protect (hide) for this server.
 */
export function protectedRootsFor(o: {
  roots: readonly string[];
  root: string;
  list: (dir: string) => readonly string[];
}): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let names: readonly string[];
    try {
      names = o.list(dir);
    } catch {
      // the way down cannot be told: the directory stays protected whole (a profile that is refused, never an open one)
      out.push(dir);
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (path === o.root) continue;
      if (isInside(o.root, path)) walk(path);
      else out.push(path);
    }
  };
  for (const r of o.roots) {
    if (r !== o.root && isInside(o.root, r)) walk(r);
    else out.push(r);
  }
  return out;
}
