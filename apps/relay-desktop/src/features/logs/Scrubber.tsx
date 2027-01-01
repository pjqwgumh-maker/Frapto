// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { useMemo, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { RequestOutcome } from './logFilters';
import {
  bucketCountFor,
  lastFirstRow,
  rowFromFraction,
  scrubberModel,
  stepRow,
} from './scrubberModel';

type RequestLog = Schemas['RequestLog'];

/** The tape is 10px wide; the thumb's frame and a little air are drawn outside it. */
const TAPE_W = 10;
const PAD = 2;
/** How long a tick is, by how it ended: the tape's own ruler marks (short, middle, long). */
const TICK_W: Record<RequestOutcome, number> = { ok: 3, fallback: 6, failed: TAPE_W };
const KINDS: RequestOutcome[] = ['ok', 'fallback', 'failed'];
/** The thumb is never thinner than this, or a short window would be a hairline. */
const THUMB_MIN_PX = 6;

const r2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * The tape: the whole list, folded into ticks down a 10px band beside it. A tick is as long
 * as the worst thing in its slice of the list (a short mark is a served request, a middle
 * one a fallback, a full-width one a failure), so failures that cluster read as a solid
 * block, and one failure among thousands is still a mark. The frame is the rows on screen.
 * It is the list's position as a slider: click or drag to go there, arrow keys to step.
 */
export function Scrubber(p: {
  /** The rows of the list, in list order (already filtered). */
  rows: RequestLog[];
  /** The rows on screen, [first, last). */
  first: number;
  last: number;
  /** How tall the tape is, px. */
  bandPx: number;
  /** How many rows a screen holds: what a Page key moves by. */
  pageRows: number;
  /** Put row `i` at the top of the screen. */
  onSeek: (i: number) => void;
}) {
  const { t } = useTranslation();
  const n = p.rows.length;
  const nb = bucketCountFor(p.bandPx, n);
  const model = useMemo(
    () => scrubberModel(p.rows, { buckets: nb, windowStart: p.first, windowEnd: p.last }),
    [p.rows, nb, p.first, p.last],
  );
  const band = Math.max(0, p.bandPx);
  const slot = nb > 0 ? band / nb : 0;
  const mark = Math.min(4, Math.max(1, slot - 1)); // two of ink and one of air at the densest

  const paths = KINDS.map((kind) => {
    let d = '';
    let ticks = 0;
    model.buckets.forEach((b, i) => {
      if (b !== kind) return;
      ticks++;
      const w = TICK_W[kind];
      d += `M${TAPE_W - w} ${r2(i * slot + (slot - mark) / 2)}h${w}v${r2(mark)}h${-w}z`;
    });
    return { kind, d, ticks };
  });

  const from = model.thumb.from * slot;
  const height = Math.max(THUMB_MIN_PX, (model.thumb.to - model.thumb.from) * slot);
  const top = Math.min(from, Math.max(0, band - height));

  const at = Math.min(Math.max(p.first, 0) + 1, Math.max(n, 1));
  const dragging = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const seekTo = (e: PointerEvent<HTMLDivElement>) => {
    const rect = box.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return;
    const visible = Math.max(1, p.last - p.first);
    p.onSeek(rowFromFraction((e.clientY - rect.top) / rect.height, n, visible));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const page = Math.max(1, p.pageRows - 1);
    let to: number;
    if (e.key === 'ArrowDown') to = stepRow(p.first, 1, n, p.pageRows);
    else if (e.key === 'ArrowUp') to = stepRow(p.first, -1, n, p.pageRows);
    else if (e.key === 'PageDown') to = stepRow(p.first, page, n, p.pageRows);
    else if (e.key === 'PageUp') to = stepRow(p.first, -page, n, p.pageRows);
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = lastFirstRow(n, p.pageRows);
    else return;
    e.preventDefault();
    p.onSeek(to);
  };

  return (
    <div
      ref={box}
      className="logs-scrub"
      role="slider"
      tabIndex={0}
      aria-label={t('logs.scrub.label')}
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={Math.max(n, 1)}
      aria-valuenow={at}
      aria-valuetext={t('logs.scrub.at', { at, total: n })}
      style={{ blockSize: `${band}px` }}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        dragging.current = true;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        seekTo(e);
      }}
      onPointerMove={(e) => {
        if (dragging.current) seekTo(e);
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
      onPointerCancel={() => {
        dragging.current = false;
      }}
    >
      <svg
        width={TAPE_W + PAD * 2}
        height={band}
        viewBox={`${-PAD} 0 ${TAPE_W + PAD * 2} ${r2(band)}`}
        aria-hidden="true"
        focusable="false"
      >
        <line className="logs-scrub__edge" x1={TAPE_W} x2={TAPE_W} y1={0} y2={r2(band)} />
        {paths.map(({ kind, d, ticks }) => (
          <path key={kind} className="logs-scrub__tick" data-kind={kind} data-ticks={ticks} d={d} />
        ))}
        {n > 0 && (
          <rect
            className="logs-scrub__thumb"
            x={-PAD + 0.75}
            y={r2(top) + 0.75}
            width={TAPE_W + PAD * 2 - 1.5}
            height={r2(Math.max(0, height - 1.5))}
          />
        )}
      </svg>
    </div>
  );
}
