// SPDX-License-Identifier: Apache-2.0
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { Translator } from '../messages/index.ts';
import type { UiState } from './reducer.ts';
import { layout, type EditorState } from './editor.ts';
import { compact, scrubLine } from './safe.ts';
import type { Theme } from './theme.ts';
import { cellWidth } from './width.ts';

const gap = (n: number): string => ' '.repeat(n);

/** The input rows: a caret on the first, an indent on the rest. The cursor itself is placed by App (useCursor). */
export function PromptView({
  editor,
  theme,
  width,
}: {
  editor: EditorState;
  theme: Theme;
  width: number;
}): ReactElement {
  const l = layout(editor, width - 2);
  return (
    <Box flexDirection="column" width={width}>
      {l.rows.map((r, i) => (
        <Box key={i} width={width}>
          <Text {...(i === 0 ? theme.paint('proof') : {})}>
            {(i === 0 ? theme.glyph('caret') : gap(1)) + gap(1)}
          </Text>
          <Text>{r.text === '' ? gap(0) : r.text}</Text>
        </Box>
      ))}
    </Box>
  );
}

export function StatusLine({
  state,
  theme,
  t,
  width,
  hint,
  elapsed,
  mcp,
}: {
  state: UiState;
  theme: Theme;
  t: Translator;
  width: number;
  hint: 'busy' | 'compacting' | 'idle' | 'quit';
  elapsed: number | undefined;
  /** The MCP part ("MCP 1/2 ready"), when servers are configured. */
  mcp?: string | undefined;
}): ReactElement {
  const total = state.usage.promptTokens + state.usage.completionTokens;
  const parts: string[] = [];
  if (total > 0) {
    parts.push(
      t(state.usage.estimated === true ? 'tui.status.estimated' : 'tui.status.tokens', {
        tokens: compact(total),
      }),
    );
  }
  if (state.queue.length > 0) parts.push(t('tui.status.queue', { count: state.queue.length }));
  if (elapsed !== undefined) parts.push(t('tui.status.elapsed', { seconds: elapsed }));
  if (mcp !== undefined) parts.push(scrubLine(mcp));
  parts.push(
    hint === 'quit'
      ? t('tui.status.ctrl_c_again')
      : hint === 'busy'
        ? t('tui.status.busy')
        : hint === 'compacting'
          ? t('tui.status.compacting')
          : t('tui.status.idle'),
  );
  const loud = state.mode === 'full-auto';
  const head = (loud ? theme.glyph('warn') + gap(1) : '') + state.mode;
  const route = scrubLine(state.route);
  // what does not fit is dropped from the end (the hint goes first), never cut out of the middle of the mode or the
  // route, which are what the person needs to see
  while (
    parts.length > 0 &&
    cellWidth(head + gap(2) + route + gap(2) + parts.join(gap(3))) > width
  ) {
    parts.pop();
  }
  return (
    <Box width={width}>
      <Box flexShrink={0}>
        <Text {...(loud ? theme.paint('gate') : theme.paint('strong'))}>{head}</Text>
        <Text>{gap(2)}</Text>
      </Box>
      <Text {...theme.paint('quiet')} wrap="truncate-end">
        {route + (parts.length > 0 ? gap(2) + parts.join(gap(3)) : '')}
      </Text>
    </Box>
  );
}
