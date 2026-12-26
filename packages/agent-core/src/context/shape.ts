// SPDX-License-Identifier: Apache-2.0
//
// What the summariser reads: the part of the history that is about to be replaced, as plain text.
//
// The transcript is data about what happened, and some of it was written by whoever controls a file or a web page
// the agent read. So the shape of the text carries the structure, not the content: every message starts with a
// header line at column 0 and EVERY line of its content is indented by two spaces. A line of content can never
// look like a header, whatever it says. Control, escape and bidi characters are removed first (the same
// sanitiser the terminal uses), so nothing in it can hide or reorder text for the model or for a person reading
// a log of the request.
//
// Secrets: the caller redacts the messages BEFORE they come here (capping first could cut a key block in half and
// leave something the redactor no longer recognises).
//
// Size: every message is cut (tool results to head + tail), and when the whole is over `maxTokens` the OLDEST
// messages are dropped first, with a line that says how many. The result never exceeds `maxTokens`.

import { estimateTokens } from '../loop.js';
import { capText, sanitizeForTerminal } from '../terminal.js';
import type { ChatMessage } from '../types.js';
import { parseSummaryMessage, parseToolResult } from './message.js';

/** What one user or assistant message may contribute, in characters (head + tail). */
const MESSAGE_CHARS = 6_000;
const INDENT = '  ';
const MIN_FIT_TOKENS = 8;

const idLike = (s: string): string => s.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128) || '_';

function clean(text: string): string {
  return sanitizeForTerminal(text).replace(/\r\n?/g, '\n');
}

/** Header line, then the content with every line indented. An empty content has no body line. */
function block(header: string, content: string, chars: number, headRatio?: number): string {
  if (content === '') return header;
  const cut = capText(content, chars, headRatio).text;
  return (
    header +
    '\n' +
    cut
      .split('\n')
      .map((l) => INDENT + l)
      .join('\n')
  );
}

function messageText(
  m: ChatMessage,
  names: Map<string, string>,
  toolResultChars: number,
): string | undefined {
  switch (m.role) {
    case 'user':
      return block('[user]', clean(m.content), MESSAGE_CHARS);
    case 'system':
      return block('[system]', clean(m.content), MESSAGE_CHARS);
    case 'assistant': {
      const parts: string[] = [];
      const text = m.content === null ? '' : clean(m.content);
      const calls = m.toolCalls ?? [];
      if (text !== '' || calls.length === 0) parts.push(block('[assistant]', text, MESSAGE_CHARS));
      for (const c of calls) {
        names.set(c.id, idLike(c.name));
        parts.push(
          block(
            `[assistant tool_call name=${idLike(c.name)} id=${idLike(c.id)}]`,
            clean(c.argsJson),
            toolResultChars,
            0.5,
          ),
        );
      }
      return parts.join('\n');
    }
    case 'tool': {
      const parsed = parseToolResult(m.content);
      const name = parsed?.name ?? names.get(m.toolCallId) ?? 'unknown';
      const status = parsed?.status ?? 'unknown';
      const body = clean(parsed !== undefined ? parsed.body : m.content);
      return block(
        `[tool_result name=${name} id=${idLike(m.toolCallId)} status=${status}]`,
        body,
        toolResultChars,
        0.5,
      );
    }
    default:
      return undefined;
  }
}

/** `text` cut (head and tail) until its estimate fits `tokens`; '' when `tokens` is too small to be useful. */
function fit(text: string, tokens: number): string {
  if (tokens < MIN_FIT_TOKENS) return '';
  if (estimateTokens(text) <= tokens) return text;
  let chars = Math.max(1, Math.floor(tokens * 3));
  for (let i = 0; i < 40; i++) {
    const t = capText(text, chars).text;
    if (estimateTokens(t) <= tokens) return t;
    chars = Math.floor(chars * 0.7);
    if (chars < 1) break;
  }
  return '';
}

const note = (n: number): string =>
  `[${n} earlier messages were left out because the input is too long]`;

export function shapeTranscript(
  region: readonly ChatMessage[],
  o: { maxTokens: number; toolResultChars: number },
): string {
  if (!Number.isFinite(o.maxTokens) || o.maxTokens <= 0) return '';
  const chars = Number.isFinite(o.toolResultChars) && o.toolResultChars > 0 ? o.toolResultChars : 0;
  const first = region[0];
  const body =
    first !== undefined && parseSummaryMessage(first) !== undefined ? region.slice(1) : region;
  const names = new Map<string, string>();
  const texts: string[] = [];
  for (const m of body) {
    const t = messageText(m, names, chars);
    if (t !== undefined) texts.push(t);
  }
  if (texts.length === 0) return '';
  // estimateTokens is subadditive up to one token per join, so the sum of (estimate + 1) bounds the whole
  const sizes = texts.map((t) => estimateTokens(t) + 1);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total - 1 <= o.maxTokens) return texts.join('\n');

  const dropFor = (k: number): string => note(texts.length - k);
  // keep the newest k messages: the largest k that fits next to the note
  let kept = 0;
  let used = 0;
  const noteCost = estimateTokens(note(texts.length)) + 1;
  for (let i = texts.length - 1; i >= 0; i--) {
    if (used + sizes[i]! + noteCost > o.maxTokens) break;
    used += sizes[i]!;
    kept++;
  }
  if (kept > 0) return `${dropFor(kept)}\n${texts.slice(texts.length - kept).join('\n')}`;
  // not even the newest message fits: cut it
  const newest = fit(texts[texts.length - 1]!, o.maxTokens - noteCost);
  return newest === '' ? '' : `${dropFor(1)}\n${newest}`;
}
