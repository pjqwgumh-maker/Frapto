// SPDX-License-Identifier: Apache-2.0

import type { Tool, ToolSpec } from '../types.js';

/** What a tool may be called: what providers accept, and not the loop's own placeholder for a bad name. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_NAME = 'invalid_tool_name';

export class ToolRegistry {
  // A Map, so a model-chosen name such as "constructor" or "__proto__" can never find anything inherited.
  private readonly tools = new Map<string, Tool>();

  constructor(tools: readonly Tool[] = []) {
    for (const t of tools) this.register(t);
  }

  /** The way an external (MCP, Phase 3b) tool is added. A name already taken is refused: nothing is shadowed. */
  register(tool: Tool): void {
    if (!TOOL_NAME.test(tool.name) || tool.name === RESERVED_NAME) {
      throw new TypeError('A tool name must be 1-64 letters, digits, "_" or "-".');
    }
    if (this.tools.has(tool.name)) {
      throw new TypeError(`A tool named "${tool.name}" is already registered.`);
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** In registration order, as the request's `tools`. */
  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  names(): string[] {
    return [...this.tools.keys()];
  }
}
