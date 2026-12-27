// SPDX-License-Identifier: Apache-2.0

import { INVALID_TOOL_NAME } from '@frapto/relay-client';
import type { Tool, ToolSpec } from '../types.js';
import { validateArgs } from './schema.js';

/** The prefix of every tool that comes from an MCP server (see mcp/naming.ts). Compared without regard to case. */
const MCP_PREFIX = 'mcp__';

/** The tools that spend the person's money. Like an MCP tool, one of these without `alwaysAsk` is never registered. */
const MEDIA_TOOLS = new Set(['generate_image', 'generate_video']);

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

interface Staged {
  name: string;
  view: Tool;
  schema: Record<string, unknown>;
  turn: number;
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
    this.#put(this.#admit(tool));
  }

  /**
   * Like `register`, with the same refusals made now, but the tool becomes visible (`specs`, `names`, `get`) only once
   * `flushStaged` is called with a turn number other than `turn`: a tool that arrives while a turn is running does not
   * change the tool list that turn's later requests send (the provider's prompt cache is keyed on it), and the model
   * is not offered something halfway through.
   */
  stage(tool: Tool, turn: number): void {
    const a = this.#admit(tool);
    this.#staged.push({ ...a, turn });
  }

  /** Makes every staged tool of an earlier turn visible. Returns the ones that could not be added (name taken since). */
  flushStaged(turn: number): { name: string; error: unknown }[] {
    const failed: { name: string; error: unknown }[] = [];
    const rest: Staged[] = [];
    for (const a of this.#staged) {
      if (a.turn === turn) {
        rest.push(a);
        continue;
      }
      try {
        if (this.tools.has(a.name))
          throw new TypeError(`A tool named "${a.name}" is already registered.`);
        this.#put(a);
      } catch (error) {
        failed.push({ name: a.name, error });
      }
    }
    this.#staged = rest;
    return failed;
  }

  /** Run at the start of `specs()` (the loop asks for it before every request): where the owner flushes at a turn boundary. */
  onSpecs: (() => void) | undefined;

  #staged: Staged[] = [];

  #admit(tool: Tool): { name: string; view: Tool; schema: Record<string, unknown> } {
    // read once: the name that was checked is the name that is kept
    const name = tool.name;
    if (typeof name !== 'string' || !TOOL_NAME.test(name) || name === INVALID_TOOL_NAME) {
      throw new TypeError('A tool name must be 1-64 letters, digits, "_" or "-".');
    }
    if (this.tools.has(name) || this.#staged.some((a) => a.name === name)) {
      throw new TypeError(`A tool named "${name}" is already registered.`);
    }
    // The flag is read ONCE, here. What the loop and the engine get later is a view that carries this answer (and the
    // name, kind and trust of this moment): a tool object that changes afterwards, or a getter that answers
    // differently the second time, cannot turn the question off. An MCP tool without the flag is never registered.
    const kind = tool.kind;
    const trust = tool.trust;
    const alwaysAsk = tool.alwaysAsk === true;
    if (name.toLowerCase().startsWith(MCP_PREFIX) && !alwaysAsk) {
      throw new TypeError(`The tool "${name}" is an MCP tool and must have alwaysAsk: true.`);
    }
    if (MEDIA_TOOLS.has(name.toLowerCase()) && !alwaysAsk) {
      throw new TypeError(`The tool "${name}" spends money and must have alwaysAsk: true.`);
    }
    return {
      name,
      schema: copyParameters(name, tool.parameters),
      view: Object.create(tool, {
        name: { value: name, enumerable: true },
        kind: { value: kind, enumerable: true },
        trust: { value: trust, enumerable: true },
        alwaysAsk: { value: alwaysAsk, enumerable: true },
      }) as Tool,
    };
  }

  #put(a: { name: string; view: Tool; schema: Record<string, unknown> }): void {
    this.schemas.set(a.name, a.schema);
    this.tools.set(a.name, a.view);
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
    this.onSpecs?.();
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
