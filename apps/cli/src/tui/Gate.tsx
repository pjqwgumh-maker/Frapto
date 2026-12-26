// SPDX-License-Identifier: Apache-2.0
//
// The approval gate: the one loud element of the screen (docs/cli-tui-design.md). A heavy bar on every row, an
// inverse title band, and the keys. Everything shown comes from the engine's own summary of the action; text of the
// model is never part of it. The Gate only draws; App.tsx owns the keys.
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { Translator } from '../messages/index.ts';
import { titleTool, type GateLine, type GatePlan } from './gate-plan.ts';
import type { PendingApproval } from './reducer.ts';
import { railStyle } from './Transcript.tsx';
import { GATE_TAG, scrub, scrubLine } from './safe.ts';
import type { Theme } from './theme.ts';
import { wrapProse } from './width.ts';

/** Below this width the keys are stacked, one per row. */
export const STACK_BELOW = 56;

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

/** What the gate needs besides the approval: the cut body and where the pager is. */
export interface GateView {
  plan: GatePlan;
  /** The pager is open and shows `all` from this row. */
  pager?: { top: number; height: number } | undefined;
}

/** The rows the pager shows and the text of its position line. */
export function pagerWindow(
  plan: GatePlan,
  pager: { top: number; height: number },
): { rows: GateLine[]; from: number; to: number; total: number; top: number } {
  const total = plan.all.length;
  const top = Math.max(0, Math.min(pager.top, Math.max(0, total - pager.height)));
  const rows = plan.all.slice(top, top + pager.height);
  return { rows, from: top + 1, to: top + rows.length, total, top };
}

/** The keys offered (the same list for the drawn and the plain gate). */
export function gateKeys(
  approval: PendingApproval,
  view: GateView,
): { y: boolean; n: boolean; a: boolean; v: 'view' | 'back' | undefined } {
  return {
    y: true,
    n: true,
    a: approval.canRemember && !view.plan.truncated,
    v: view.pager !== undefined ? 'back' : view.plan.truncated ? 'view' : undefined,
  };
}

/** One key of the legend. */
export interface LegendKey {
  key: string;
  label: string;
}

/**
 * The frame of a question to the person: the heavy bar on every row, the inverse title, the rows of the body, the
 * keys, and the pager's position. Plain mode gets the same content as linear text where EVERY row starts with the
 * mark only the program writes.
 */
export function QuestionFrame({
  theme,
  width,
  title,
  tool,
  rows,
  position,
  keys,
  plainTitle,
  plainKeys,
}: {
  theme: Theme;
  width: number;
  title: string;
  tool: string;
  rows: readonly GateLine[];
  /** Rows under the keys (where the pager is). */
  position: readonly string[];
  keys: readonly LegendKey[];
  plainTitle: string;
  plainKeys: string;
}): ReactElement {
  if (theme.plain) {
    const tag = GATE_TAG + gap(1);
    const out: string[] = [
      tag + plainTitle,
      ...rows.map((l) => tag + l.text),
      ...position.map((l) => tag + l),
      tag + plainKeys,
    ];
    return (
      <Box flexDirection="column" width={width} marginTop={1}>
        {out.map((l, i) => (
          <Text key={i}>{l}</Text>
        ))}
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
        <Text {...theme.paint('band')}>{gap(1) + title + gap(1)}</Text>
        <Text>{gap(2)}</Text>
        <Text {...theme.paint('strong')} wrap="truncate-end">
          {tool}
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {rows.map((l, i) => (
          <Text key={i} {...theme.paint(l.role)}>
            {l.text === '' ? gap(1) : l.text}
          </Text>
        ))}
      </Box>
      <Box marginTop={1} flexDirection={stacked ? 'column' : 'row'} gap={stacked ? 0 : 4}>
        {keys.map((k) => (
          <KeyRow key={k.key} theme={theme} keyName={k.key} label={k.label} />
        ))}
      </Box>
      {position.length > 0 ? (
        <Box flexDirection="column">
          {position.map((l, i) => (
            <Text key={i} {...theme.paint('quiet')}>
              {l}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

/** The legend of the pager's position line: where the window is and how to move it. */
export function pagerPosition(
  t: Translator,
  win: { from: number; to: number; total: number },
  width: number,
): string[] {
  return wrapProse(
    t('tui.approval.position', { from: win.from, to: win.to, total: win.total }) +
      gap(3) +
      t('tui.approval.scroll'),
    Math.max(10, width - 2),
  );
}

export function Gate({
  approval,
  theme,
  t,
  width,
  view,
}: {
  approval: PendingApproval;
  theme: Theme;
  t: Translator;
  width: number;
  view: GateView;
}): ReactElement {
  const keys = gateKeys(approval, view);
  const win = view.pager !== undefined ? pagerWindow(view.plan, view.pager) : undefined;
  const legend: LegendKey[] = [
    { key: 'y', label: t('tui.approval.allow_once') },
    { key: 'n', label: t('tui.approval.deny') },
    ...(keys.a ? [{ key: 'a', label: t('tui.approval.always') }] : []),
    ...(keys.v !== undefined
      ? [
          {
            key: 'v',
            label: keys.v === 'back' ? t('tui.approval.view_back') : t('tui.approval.view_full'),
          },
        ]
      : []),
  ];
  return (
    <QuestionFrame
      theme={theme}
      width={width}
      title={t('tui.approval.title')}
      tool={titleTool(approval)}
      rows={win !== undefined ? win.rows : view.plan.inline}
      position={win !== undefined ? pagerPosition(t, win, width) : []}
      keys={legend}
      plainTitle={t('tui.approval.sr', { tool: titleTool(approval) })}
      plainKeys={
        (keys.a ? t('tui.approval.sr_keys_always') : t('tui.approval.sr_keys')) +
        (keys.v === 'view' ? gap(1) + t('tui.approval.sr_view') : '')
      }
    />
  );
}

/** `/trust`: what the project asks to be trusted with, and the question. Default no: only y says yes. */
export function TrustQuestion({
  theme,
  t,
  width,
  view,
  mayAccept,
}: {
  theme: Theme;
  t: Translator;
  width: number;
  view: GateView;
  /** y is offered (the whole text has been read, or it fits). */
  mayAccept: boolean;
}): ReactElement {
  const win = view.pager !== undefined ? pagerWindow(view.plan, view.pager) : undefined;
  const legend: LegendKey[] = [
    ...(mayAccept ? [{ key: 'y', label: t('tui.trust.yes') }] : []),
    { key: 'n', label: t('tui.trust.no') },
    ...(view.pager !== undefined
      ? [{ key: 'v', label: t('tui.approval.view_back') }]
      : view.plan.truncated
        ? [{ key: 'v', label: t('tui.approval.view_full') }]
        : []),
  ];
  return (
    <QuestionFrame
      theme={theme}
      width={width}
      title={t('tui.trust.title')}
      tool=""
      rows={win !== undefined ? win.rows : view.plan.inline}
      position={win !== undefined ? pagerPosition(t, win, width) : []}
      keys={legend}
      plainTitle={t('tui.trust.sr')}
      plainKeys={
        (mayAccept ? t('tui.trust.sr_keys') : t('tui.trust.read_all')) +
        (view.plan.truncated && view.pager === undefined ? gap(1) + t('tui.approval.sr_view') : '')
      }
    />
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
