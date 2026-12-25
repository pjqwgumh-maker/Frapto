// SPDX-License-Identifier: Apache-2.0
//
// The approval gate: the one loud element of the screen (docs/cli-tui-design.md). A heavy bar on every row, an
// inverse title band, and the keys. Everything shown comes from the engine's own summary of the action; text of the
// model is never part of it. The Gate only draws; App.tsx owns the keys.
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { Translator } from '../messages/index.ts';
import type { PendingApproval } from './reducer.ts';
import { railStyle } from './Transcript.tsx';
import { scrub, scrubLine } from './safe.ts';
import type { Theme } from './theme.ts';

/** Lines of a diff shown at the gate. */
export const DIFF_LINES = 60;
const MAX_PATHS = 6;
/** Below this width the three keys are stacked, one per row. */
const STACK_BELOW = 56;

const gap = (n: number): string => ' '.repeat(n);

function KeyRow({
  theme,
  keyName,
  label,
}: {
  theme: Theme;
  keyName: string;
  label: string;
}): ReactElement {
  return (
    <Box>
      <Text {...theme.paint('strong')}>{keyName}</Text>
      <Text>{gap(2)}</Text>
      <Text>{label}</Text>
    </Box>
  );
}

function Diff({ theme, diff, t }: { theme: Theme; diff: string; t: Translator }): ReactElement {
  const lines = scrub(diff).split('\n');
  const shown = lines.slice(0, DIFF_LINES);
  const more = lines.length - shown.length;
  return (
    <Box flexDirection="column" marginTop={1}>
      {shown.map((l, i) => (
        <Text
          key={i}
          {...theme.paint(l.startsWith('+') ? 'kept' : l.startsWith('-') ? 'struck' : 'quiet')}
        >
          {l === '' ? gap(1) : l}
        </Text>
      ))}
      {more > 0 ? (
        <Text {...theme.paint('quiet')}>{t('tui.approval.more', { count: more })}</Text>
      ) : null}
    </Box>
  );
}

export function Gate({
  approval,
  theme,
  t,
  width,
}: {
  approval: PendingApproval;
  theme: Theme;
  t: Translator;
  width: number;
}): ReactElement {
  const a = approval.summary;
  const tool = scrubLine(approval.tool);
  // a path the summary already names is not listed a second time (the summary is the engine's own text too)
  const named = a.paths.filter((p) => !a.summary.includes(p));
  const paths = named.slice(0, MAX_PATHS);
  const body = (
    <>
      <Text>{scrub(a.summary)}</Text>
      {a.command !== undefined ? (
        <Box marginTop={1}>
          <Text {...theme.paint('strong')}>{scrub(a.command)}</Text>
        </Box>
      ) : null}
      {paths.map((p, i) => (
        <Text key={i} {...theme.paint('quiet')}>
          {scrub(p)}
        </Text>
      ))}
      {named.length > paths.length ? (
        <Text {...theme.paint('quiet')}>{theme.glyph('ellipsis')}</Text>
      ) : null}
      {a.diff !== undefined && a.diff !== '' ? <Diff theme={theme} diff={a.diff} t={t} /> : null}
      {approval.hazards > 0 ? (
        <Text {...theme.paint('gate')}>
          {theme.glyph('warn') + gap(1) + t('tui.approval.hazards', { count: approval.hazards })}
        </Text>
      ) : null}
      {approval.nonAscii > 0 ? (
        <Text {...theme.paint('gate')}>
          {theme.glyph('warn') + gap(1) + t('tui.approval.non_ascii', { count: approval.nonAscii })}
        </Text>
      ) : null}
      {a.previewIncomplete === true ? (
        <Text {...theme.paint('gate')}>
          {theme.glyph('warn') + gap(1) + t('tui.approval.incomplete')}
        </Text>
      ) : null}
      <Text {...theme.paint('quiet')}>{scrub(approval.reason)}</Text>
    </>
  );

  if (theme.plain) {
    // linear text for a screen reader: what, why, then which keys
    return (
      <Box flexDirection="column" width={width} marginTop={1}>
        <Text>{t('tui.approval.sr', { tool })}</Text>
        {body}
        <Text>
          {approval.canRemember ? t('tui.approval.sr_keys_always') : t('tui.approval.sr_keys')}
        </Text>
      </Box>
    );
  }

  const stacked = width < STACK_BELOW;
  return (
    <Box
      width={width}
      marginTop={1}
      flexDirection="column"
      paddingLeft={1}
      borderStyle={railStyle(theme.glyph('bar'))}
      borderTop={false}
      borderBottom={false}
      borderRight={false}
      borderLeftColor={theme.paint('gate').color}
    >
      <Box>
        <Text {...theme.paint('band')}>{gap(1) + t('tui.approval.title') + gap(1)}</Text>
        <Text>{gap(2)}</Text>
        <Text {...theme.paint('strong')}>{tool}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {body}
      </Box>
      <Box marginTop={1} flexDirection={stacked ? 'column' : 'row'} gap={stacked ? 0 : 4}>
        <KeyRow theme={theme} keyName="y" label={t('tui.approval.allow_once')} />
        <KeyRow theme={theme} keyName="n" label={t('tui.approval.deny')} />
        {approval.canRemember ? (
          <KeyRow theme={theme} keyName="a" label={t('tui.approval.always')} />
        ) : null}
      </Box>
    </Box>
  );
}

/** A yes/no question of /undo (a protected or outside file). Enter means no. */
export function Confirm({
  text,
  theme,
  width,
}: {
  text: string;
  theme: Theme;
  width: number;
}): ReactElement {
  return (
    <Box
      width={width}
      marginTop={1}
      paddingLeft={1}
      borderStyle={railStyle(theme.glyph('bar'))}
      borderTop={false}
      borderBottom={false}
      borderRight={false}
      borderLeftColor={theme.paint('gate').color}
    >
      <Text {...theme.paint('strong')}>{scrub(text)}</Text>
    </Box>
  );
}

export interface PickerRow {
  id: string;
  when: string;
  preview: string;
}

export function Picker({
  rows,
  index,
  theme,
  t,
  width,
}: {
  rows: readonly PickerRow[];
  index: number;
  theme: Theme;
  t: Translator;
  width: number;
}): ReactElement {
  return (
    <Box flexDirection="column" width={width} marginTop={1}>
      <Text {...theme.paint('strong')}>{t('tui.picker.title')}</Text>
      {rows.length === 0 ? (
        <Text {...theme.paint('quiet')}>{t('tui.picker.empty')}</Text>
      ) : (
        rows.map((r, i) => (
          <Box key={r.id} width={width}>
            <Text {...(i === index ? theme.paint('proof') : {})}>
              {(i === index ? theme.glyph('pointer') : gap(1)) + gap(1)}
            </Text>
            <Text {...theme.paint('quiet')}>{r.when + gap(2)}</Text>
            <Box flexShrink={1}>
              <Text {...(i === index ? theme.paint('strong') : {})} wrap="truncate-end">
                {scrubLine(r.preview === '' ? t('tui.picker.no_preview') : r.preview)}
              </Text>
            </Box>
          </Box>
        ))
      )}
      <Text {...theme.paint('quiet')}>{t('tui.picker.keys')}</Text>
    </Box>
  );
}
