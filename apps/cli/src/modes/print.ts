// SPDX-License-Identifier: Apache-2.0
//
// -p: one request, no questions asked.
//
//  - stdout carries the answer and nothing else (text), or exactly one JSON document (json), so that a pipe is
//    never broken by a progress line. Warnings, errors and --verbose detail go to stderr.
//  - an action that needs approval is DENIED (the approver says no, the model is told, the run goes on): there is no
//    path on which -p waits for a person.
//  - the answer is the text of the LAST complete assistant message, never the streamed deltas: text that came
//    before a retry or before a tool call is not the answer.
//  - everything written passes the display (redaction + terminal sanitising), whoever produced it.
import type { AgentEvent, Approver, DetailCode } from '@frapto/agent-core';
import { ApprovalNonInteractiveError, runTurn } from '@frapto/agent-core';
import { EXIT } from '../exit.ts';
import { createTranslator, type Translator } from '../messages/index.ts';
import type { Runtime } from '../compose.ts';

export interface PrintIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  format: 'text' | 'json';
  verbose: boolean;
  t?: Translator;
  /** How long the wait for the MCP servers is silent before a line on standard error says so (default 2000). */
  mcpNoticeMs?: number;
}

/**
 * The approver of -p: nobody can be asked, so nothing that needs approval runs. It says so (the model is told that
 * nobody was asked, in fixed words), instead of answering "no" as if a person had been asked and refused.
 */
export function createDenyAllApprover(): Approver {
  return { request: () => Promise.reject(new ApprovalNonInteractiveError()) };
}

const MAX_TOOL_NAMES = 100;
const MAX_ERRORS = 20;

export async function runPrint(
  rt: Runtime,
  prompt: string,
  io: PrintIo,
  signal: AbortSignal,
): Promise<number> {
  const t = io.t ?? createTranslator('en');
  const show = rt.display.render;
  const err = (line: string): void => void io.stderr.write(`${show(line)}\n`);

  // The MCP servers start in the background; a -p run has one turn and cannot offer their tools later, so it waits for
  // them (they have their own start limits; `mcpReady` never rejects). A stop signal ends the wait. What went wrong
  // starting them is in `rt.warnings` by then.
  if (!signal.aborted) {
    // a wait that takes long says so once, on standard error (the person would see nothing for up to the start limit)
    const notice = setTimeout(
      () => err(`frapto: ${t('print.mcp_waiting')}`),
      io.mcpNoticeMs ?? 2000,
    );
    await new Promise<void>((resolve) => {
      const done = (): void => {
        signal.removeEventListener('abort', done);
        clearTimeout(notice);
        resolve();
      };
      signal.addEventListener('abort', done, { once: true });
      rt.mcpReady.then(done, done);
    });
  }
  for (const w of rt.warnings) err(`frapto: warning: ${w}`);

  let answer = '';
  let stop: string = 'complete';
  let detail: string | undefined;
  let detailCode: DetailCode | undefined;
  let modelCalls = 0;
  let denied = 0;
  let prompts = 0;
  let completions = 0;
  let estimated = false;
  // compaction (agent-core's `compaction_*` events carry numbers and codes, never a word the summariser wrote)
  let compactions = 0; // summaries written in this run
  let elisions = 0; // times old tool results were cut instead
  let sumPrompt = 0;
  let sumCompletion = 0;
  let sumEstimated = false;
  let relay: { route?: string; target?: string; fallback_reason?: string } = {};
  const tools = new Map<string, number>();
  const errors: { type: string; message: string; outcome_unknown?: boolean }[] = [];
  let network = false;

  const emit = (e: AgentEvent): void => {
    switch (e.type) {
      case 'assistant_message':
        if (e.partial !== true) answer = e.text;
        break;
      case 'relay_meta': {
        modelCalls++;
        const m = e.meta;
        relay = {
          ...(m.route !== undefined ? { route: m.route } : {}),
          ...(m.target !== undefined ? { target: m.target } : {}),
          ...(m.fallbackReason !== undefined ? { fallback_reason: m.fallbackReason } : {}),
        };
        if (io.verbose) {
          err(
            `[relay] route=${m.route ?? '-'} target=${m.target ?? '-'} fallback=${m.fallbackReason ?? 'none'}`,
          );
        }
        break;
      }
      case 'retrying':
        if (io.verbose) err(`[retry] ${e.reason}`);
        break;
      case 'approval_resolved':
        // (counted from `turn_completed`: the loop's number is the one source of truth for "denied")
        if ((e.decision === 'reject' || e.decision === 'denied') && io.verbose) {
          err(`[approval] ${e.id} ${e.decision}`);
        }
        break;
      case 'tool_completed': {
        const name = tools.has(e.tool) || tools.size < MAX_TOOL_NAMES ? e.tool : 'other';
        tools.set(name, (tools.get(name) ?? 0) + 1);
        if (io.verbose) err(`[tool] ${e.tool} ${e.isError ? 'error' : 'ok'}`);
        break;
      }
      case 'error':
        if (errors.length < MAX_ERRORS)
          errors.push({
            type: e.code,
            message: e.message,
            // what the request did is not known (a stream cut off, a 504, a connection lost after the send)
            ...(e.outcomeUnknown === true ? { outcome_unknown: true } : {}),
          });
        if (e.code === 'relay_network') network = true;
        err(`frapto: error: ${e.message}`);
        // the token of the environment cannot be read again: say what a person can do about a refusal
        if (e.code === 'relay_http' && e.httpStatus === 401 && rt.connection.source === 'env')
          err(`frapto: ${t('print.token_env_refused')}`);
        break;
      case 'compaction_started':
        break;
      case 'compaction_completed':
        if (e.method === 'elision') elisions++;
        else compactions++;
        sumPrompt += e.usage.promptTokens;
        sumCompletion += e.usage.completionTokens;
        if (e.usage.estimated === true) sumEstimated = true;
        if (io.verbose)
          err(
            `[compaction] ${e.method} ${e.beforeTokens} -> ${e.afterTokens} tokens (${e.reason}, ${e.replacedMessages} messages, generation ${e.generation})`,
          );
        break;
      case 'compaction_failed':
        // a summariser call that was paid for although its result was not used is still the summariser's cost
        if (e.usage !== undefined) {
          sumPrompt += e.usage.promptTokens;
          sumCompletion += e.usage.completionTokens;
          if (e.usage.estimated === true) sumEstimated = true;
        }
        // the code only: the loop's own sentence is English and fixed, but a script wants the code
        if (io.verbose) err(`[compaction] failed (${e.code}, ${e.fallback})`);
        break;
      case 'turn_completed':
        stop = e.stopReason;
        detail = e.detail;
        detailCode = e.detailCode;
        // the loop counts every call it did not run: a policy deny, a rejection, bad arguments, an unknown tool
        denied += e.deniedCount;
        prompts += e.usage.promptTokens;
        completions += e.usage.completionTokens;
        if (e.usage.estimated === true) estimated = true;
        break;
      default:
        break;
    }
  };

  if (signal.aborted) {
    stop = 'aborted';
  } else {
    try {
      await runTurn(rt.deps, rt.state, prompt, signal, emit);
    } catch (e) {
      // runTurn reports failures as events; this is a bug in a dependency. Say so, once, and stop.
      stop = 'error';
      const message = e instanceof Error ? e.message : 'unexpected failure';
      errors.push({ type: 'internal', message: rt.redact(message) });
      err(`frapto: error: ${t('error.unexpected', { message })}`);
    }
  }
  if (signal.aborted && stop !== 'aborted') stop = 'aborted';

  if (denied > 0) err(`frapto: ${t('print.denied', { count: denied })}`);
  // A "complete" turn that carries a detail is not a whole answer: the model ran out of output room, or the
  // provider withheld it. A script must be able to tell, so it is its own stop reason (and exit code). Only the
  // code decides (the sentence is for people and may change, or be translated); a detail without a code, or with
  // a code that is not about the answer, is 'incomplete'.
  let reported: string = stop;
  if (
    stop === 'complete' &&
    ((detail !== undefined && detail !== '') || detailCode !== undefined)
  ) {
    reported =
      detailCode === 'output_limit'
        ? 'length'
        : detailCode === 'content_filter'
          ? 'content_filter'
          : 'incomplete';
  }
  if (reported === 'length' || reported === 'content_filter') {
    err(`frapto: ${t(`print.stop.${reported}`)}`);
  } else if (reported === 'incomplete') {
    err(`frapto: ${detail ?? ''}`);
  } else if (stop === 'budget' && detailCode === 'context_full') {
    // the conversation does not fit the model's window and compaction could not help: its own message, not the
    // token budget's. Exit code 4 as for any limit.
    err(`frapto: ${t('print.stop.context_full')}`);
  } else if (stop === 'max_tool_calls' || stop === 'budget' || stop === 'aborted') {
    const base = t(`print.stop.${stop}`);
    err(`frapto: ${base}${detail !== undefined && detail !== '' ? ` (${detail})` : ''}`);
  }

  const exitCode =
    reported === 'length'
      ? EXIT.limit
      : reported === 'content_filter' || reported === 'incomplete'
        ? EXIT.error
        : stop === 'complete'
          ? EXIT.ok
          : stop === 'aborted'
            ? EXIT.interrupted
            : stop === 'max_tool_calls' || stop === 'budget'
              ? EXIT.limit
              : network
                ? EXIT.relayUnavailable
                : EXIT.error;

  const result = stop === 'complete' ? answer : '';
  if (io.format === 'json') {
    const doc = {
      version: 1,
      session_id: rt.session?.id ?? null,
      result: show(result),
      stop_reason: reported,
      ...(detail !== undefined && detail !== '' ? { detail: show(detail) } : {}),
      // added to version 1 (additions only): the machine-readable cause, one of agent-core's DETAIL_CODES
      ...(detailCode !== undefined ? { stop_detail: detailCode } : {}),
      turns: modelCalls,
      tool_calls: Object.fromEntries([...tools].map(([k, v]) => [show(k), v])),
      denied_count: denied,
      usage: { prompt_tokens: prompts, completion_tokens: completions, estimated },
      // added to version 1 (additions only): what compaction did in this run (`compactions`: summaries written, `elisions`:
      // old tool results cut). `usage` already includes the summariser's tokens, those of failed calls too; so does summarizer_usage
      compactions,
      elisions,
      summarizer_usage: {
        prompt_tokens: sumPrompt,
        completion_tokens: sumCompletion,
        estimated: sumEstimated,
      },
      relay: Object.fromEntries(Object.entries(relay).map(([k, v]) => [k, show(String(v))])),
      errors: errors.map((x) => ({
        type: x.type,
        message: show(x.message),
        ...(x.outcome_unknown === true ? { outcome_unknown: true } : {}),
      })),
    };
    io.stdout.write(`${JSON.stringify(doc)}\n`);
  } else {
    const text = show(result).replace(/\s+$/, '');
    if (text !== '') io.stdout.write(`${text}\n`);
  }
  return exitCode;
}
