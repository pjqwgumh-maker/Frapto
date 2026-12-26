// SPDX-License-Identifier: Apache-2.0
//
// How one finished or live item of the conversation looks. Column 0 and 1 belong to the program (a rail, a lamp, a
// notice mark); what the model wrote is always indented, so no text of the model can look like the program speaking.
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { Display } from '@frapto/agent-core';
import type { Translator, MessageKey } from '../messages/index.ts';
import type { Item, ToolStatus } from './reducer.ts';
import { neutraliseMarks, scrub, scrubLine } from './safe.ts';
import type { Theme } from './theme.ts';
import { cellWidth, padCells, truncateCells, wrapProse } from './width.ts';

export interface ViewProps {
  theme: Theme;
  t: Translator;
  display: Display;
  /** Text columns available (already capped). */
  width: number;
}

const gap = (n: number): string => ' '.repeat(n);

/** A bordered box that draws only a left rail, repeated on every row (also on wrapped rows). */
export const railStyle = (ch: string) => ({
  topLeft: gap(1),
  top: gap(1),
  topRight: gap(1),
  left: ch,
  bottomLeft: gap(1),
  bottom: gap(1),
  bottomRight: gap(1),
  right: gap(1),
});

const STATE_KEY: Record<
  'running' | 'waiting' | 'done' | 'failed' | 'declined' | 'blocked',
  MessageKey
> = {
  running: 'tui.state.running',
  waiting: 'tui.state.waiting',
  done: 'tui.state.done',
  failed: 'tui.state.failed',
  declined: 'tui.state.declined',
  blocked: 'tui.state.blocked',
};
type StateName = keyof typeof STATE_KEY;

export function stateOf(status: ToolStatus, by: 'user' | 'policy' | undefined): StateName {
  switch (status) {
    case 'running':
      return 'running';
    case 'waiting':
      return 'waiting';
    case 'ok':
      return 'done';
    case 'failed':
      return 'failed';
    case 'rejected':
      return by === 'policy' ? 'blocked' : 'declined';
  }
}

const STATE_GLYPH = {
  running: 'running',
  waiting: 'waiting',
  done: 'done',
  failed: 'failed',
  declined: 'declined',
  blocked: 'declined',
} as const;
const STATE_ROLE = {
  running: 'proof',
  waiting: 'gate',
  done: 'kept',
  failed: 'struck',
  declined: 'quiet',
  blocked: 'struck',
} as const;

/** Width of the label column for the current language (the widest of the six words). */
export function labelWidth(t: Translator): number {
  let w = 0;
  for (const k of Object.values(STATE_KEY)) w = Math.max(w, cellWidth(t(k)));
  return w;
}

function ToolLine({
  item,
  theme,
  t,
  display,
  width,
}: ViewProps & { item: Extract<Item, { kind: 'tool' }> }): ReactElement {
  const state = stateOf(item.status, item.by);
  const role = theme.paint(STATE_ROLE[state]);
  const lw = labelWidth(t) + 1;
  const tw = width < 60 ? cellWidth(item.tool) + 1 : Math.max(14, cellWidth(item.tool) + 1);
  const preview =
    item.preview !== undefined && item.preview !== '' && item.status !== 'rejected'
      ? truncateCells(scrubLine(display.render(item.preview)), Math.max(10, width - 6))
      : '';
  const narrow = width < 56;
  const summary = scrubLine(display.render(item.summary));
  const toolW = Math.min(tw, Math.max(8, width - 2 - lw - 8));
  // the summary column starts after the glyph, the label and the tool name; when that leaves little room (a narrow
  // terminal) the summary goes on its own row below, indented under the glyph's text
  const sumW = narrow ? width - 2 : width - (2 + lw + toolW);
  // two rows at most: a command of 60 000 characters is a line of the ledger, not a screenful
  const sumWrapped = wrapProse(summary, Math.max(8, sumW));
  const sumRows =
    sumWrapped.length <= 2
      ? sumWrapped.join('\n')
      : `${sumWrapped[0]}\n${truncateCells(`${sumWrapped[1]} ${sumWrapped.slice(2).join(' ')}`, Math.max(8, sumW))}`;
  return (
    <Box flexDirection="column" width={width}>
      <Box width={width}>
        <Box width={2 + lw} flexShrink={0}>
          <Text {...role}>{theme.glyph(STATE_GLYPH[state])}</Text>
          <Text {...role}>{gap(1)}</Text>
          <Text {...role}>{padCells(t(STATE_KEY[state]), lw)}</Text>
        </Box>
        <Box width={toolW} flexShrink={0}>
          <Text {...theme.paint('strong')} wrap="truncate-end">
            {scrubLine(item.tool)}
          </Text>
        </Box>
        {narrow ? null : (
          <Box flexGrow={1} flexShrink={1}>
            <Text {...theme.paint('quiet')}>{sumRows}</Text>
          </Box>
        )}
      </Box>
      {narrow ? (
        <Box paddingLeft={2} width={width}>
          <Text {...theme.paint('quiet')}>{sumRows}</Text>
        </Box>
      ) : null}
      {preview !== '' ? (
        <Box paddingLeft={4}>
          <Text {...theme.paint('quiet')} wrap="truncate-end">
            {preview}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

function NoticeLine({
  item,
  theme,
  t,
  display,
  width,
}: ViewProps & { item: Extract<Item, { kind: 'notice' }> }): ReactElement {
  const role = theme.paint(
    item.tone === 'error'
      ? 'struck'
      : item.tone === 'warn'
        ? 'gate'
        : item.tone === 'ok'
          ? 'kept'
          : 'quiet',
  );
  const mark = theme.glyph(
    item.mark ??
      (item.tone === 'error'
        ? 'failed'
        : item.tone === 'warn'
          ? 'warn'
          : item.tone === 'ok'
            ? 'done'
            : 'note'),
  );
  const word = theme.plain
    ? item.tone === 'error'
      ? t('tui.notice.error') + ': '
      : item.tone === 'warn'
        ? t('tui.notice.warn') + ': '
        : ''
    : '';
  let main = '';
  let detail = scrub(display.render(item.text));
  if (item.msg !== undefined) {
    main = t(item.msg.key, {
      ...item.msg.params,
      // the ASCII form of the arrow in "84k → 21k" (the glyph sets are the theme's, the sentences are not)
      ...(item.msg.key === 'tui.compact.done' || item.msg.key === 'tui.compact.elided'
        ? { arrow: theme.unicode ? '→' : '->' }
        : {}),
      ...(item.msg.key === 'tui.retrying' ? { reason: scrubLine(display.render(item.text)) } : {}),
    });
    // the sentence of a `detailCode` replaces the English detail; the retry reason and "Stopped." say it all
    if (
      item.msg.key === 'tui.retrying' ||
      item.msg.key === 'tui.stopped' ||
      item.msg.key.startsWith('tui.compact.') ||
      item.msg.key.startsWith('tui.detail.')
    )
      detail = '';
    if (item.msg.params?.['unknown'] !== undefined) main += gap(1) + t('tui.error.unknown_outcome');
  } else {
    main = detail;
    detail = '';
  }
  return (
    <Box width={width} flexDirection="column">
      <Box width={width}>
        <Box flexShrink={0}>
          <Text {...role}>{mark}</Text>
          <Text {...role}>{gap(1)}</Text>
        </Box>
        <Box flexShrink={1}>
          <Text {...(item.tone === 'info' ? {} : role)}>
            {wrapProse(word + main, width - 2).join('\n')}
          </Text>
        </Box>
      </Box>
      {detail !== '' && detail !== main ? (
        <Box paddingLeft={2} width={width}>
          <Text {...theme.paint('quiet')}>{wrapProse(detail, width - 2).join('\n')}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

export function ItemView(props: ViewProps & { item: Item }): ReactElement {
  const { item, theme, display, width, t } = props;
  switch (item.kind) {
    case 'user':
      return (
        <Box
          width={width}
          marginTop={1}
          paddingLeft={1}
          borderStyle={railStyle(theme.glyph('user'))}
          borderTop={false}
          borderBottom={false}
          borderRight={false}
          borderLeftColor={theme.paint('proof').color}
        >
          <Text>
            {wrapProse(
              (theme.plain ? t('tui.speaker.you') + gap(1) : '') +
                neutraliseMarks(scrub(item.text)),
              width - 2,
            ).join('\n')}
          </Text>
        </Box>
      );
    case 'assistant':
      return (
        <Box width={width} flexDirection="column" marginTop={item.cont === true ? 0 : 1}>
          <Box paddingLeft={2} width={width}>
            <Text>
              {wrapProse(
                // without the rail and the indent, who speaks has to be said (not for the rest of a long answer)
                (theme.plain && item.cont !== true ? t('tui.speaker.assistant') + gap(1) : '') +
                  neutraliseMarks(scrub(display.render(item.text))),
                width - 2,
              ).join('\n')}
            </Text>
          </Box>
          {item.partial === true ? (
            <Box paddingLeft={2}>
              <Text {...theme.paint('quiet')}>{t('tui.partial')}</Text>
            </Box>
          ) : null}
        </Box>
      );
    case 'tool':
      return <ToolLine {...props} item={item} />;
    case 'notice':
      return <NoticeLine {...props} item={item} />;
  }
}

export function Welcome({
  theme,
  t,
  width,
  version,
  cwd,
  sessionId,
  warnings,
  resumed,
}: Omit<ViewProps, 'display'> & {
  version: string;
  cwd: string;
  sessionId: string | undefined;
  warnings: readonly string[];
  resumed: { messages: number } | undefined;
}): ReactElement {
  const warnMark = theme.glyph('warn') + gap(1);
  return (
    <Box flexDirection="column" width={width}>
      <Text {...theme.paint('strong')} wrap="truncate-middle">
        {scrubLine(t('tui.welcome', { version: scrubLine(version), cwd: scrubLine(cwd) }))}
      </Text>
      {sessionId !== undefined ? (
        <Text {...theme.paint('quiet')} wrap="truncate-end">
          {resumed !== undefined
            ? t('tui.resumed', { id: scrubLine(sessionId), messages: resumed.messages })
            : t('tui.session', { id: scrubLine(sessionId) })}
        </Text>
      ) : null}
      <Text {...theme.paint('quiet')}>{wrapProse(t('tui.hint'), width).join('\n')}</Text>
      {warnings.map((w, i) => (
        <Box key={i} width={width}>
          <Text {...theme.paint('gate')}>{warnMark}</Text>
          <Box flexShrink={1}>
            <Text>{wrapProse(scrub(w), width - 2).join('\n')}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  );
}
