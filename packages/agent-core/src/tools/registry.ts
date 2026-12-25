// SPDX-License-Identifier: Apache-2.0

import { INVALID_TOOL_NAME } from '@frapto/relay-client';
import type { Tool, ToolSpec } from '../types.js';
import { validateArgs } from './schema.js';

/** What a tool may be called: what providers accept, and not the loop's own placeholder for a bad name. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The registry's own, plain-JSON copy of `parameters`: later changes to the tool cannot reach it. */
function copyParameters(name: string, parameters: unknown): Record<string, unknown> {
  let copy: unknown;
  try {
    structuredClone(parameters); // refuses functions, symbols and the like
    copy = JSON.parse(JSON.stringify(parameters)) as unknown;
  } catch {
    copy = undefined;
  }
  if (
    typeof copy !== 'object' ||
    copy === null ||
    Array.isArray(copy) ||
    (copy as { type?: unknown }).type !== 'object'
  ) {
    throw new TypeError(
      `The parameters of tool "${name}" must be a plain JSON Schema object with type "object".`,
    );
  }
  return copy as Record<string, unknown>;
}

export class ToolRegistry {
  // A Map, so a model-chosen name such as "constructor" or "__proto__" can never find anything inherited.
  private readonly tools = new Map<string, Tool>();
  private readonly schemas = new Map<string, Record<string, unknown>>();

  constructor(tools: readonly Tool[] = []) {
    for (const t of tools) this.register(t);
  }

  /** The way an external (MCP, Phase 3b) tool is added. A name already taken is refused: nothing is shadowed. */
  register(tool: Tool): void {
    if (!TOOL_NAME.test(tool.name) || tool.name === INVALID_TOOL_NAME) {
      throw new TypeError('A tool name must be 1-64 letters, digits, "_" or "-".');
    }
    if (this.tools.has(tool.name)) {
      throw new TypeError(`A tool named "${tool.name}" is already registered.`);
    }
    this.schemas.set(tool.name, copyParameters(tool.name, tool.parameters));
    this.tools.set(tool.name, tool);
  }

  /**
   * Checks the arguments against the tool's schema (type, required, enum, additionalProperties, items). A short
   * reason that is safe to show the model, or undefined when they fit (or the tool is unknown).
   */
  validateArgs(name: string, args: unknown): string | undefined {
    const schema = this.schemas.get(name);
    return schema === undefined ? undefined : validateArgs(schema, args);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** In registration order, as the request's `tools`. */
  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: structuredClone(this.schemas.get(t.name)!),
    }));
  }

  names(): string[] {
    return [...this.tools.keys()];
  }
}
