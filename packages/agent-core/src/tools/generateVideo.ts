// SPDX-License-Identifier: Apache-2.0
//
// `generate_video`: make a video through the relay and save it as a new file in the person's output directory.
//
// Same rules as `generate_image` (mediaCommon.ts), plus what a job needs:
//   * the cost is estimated before the approval (`videos:estimate`, which is not billed; 5 s) and shown; a call
//     whose estimate is above the person's `video_max_cost_usd` is refused without submitting;
//   * the job is submitted ONCE. Whatever happens after (a lost answer, a timeout of the wait, an abort, a failed
//     job) nothing is submitted again: the job id is in the result and the job goes on at the relay;
//   * an abort asks the relay to cancel the job once (best effort);
//   * the wait is bounded (`video_max_wait_ms`); the polls back off from `pollMs` up to 15 s.

import { systemClock, type Clock } from '../clock.js';
import {
  ToolArgError,
  type ActionSummary,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from '../types.js';
import { argsObject, optionalInt, requiredString } from './common.js';
import { sha256 } from './fsutil.js';
import {
  checkPrompt,
  DEFAULT_SIDE_CALL_MS,
  dropNewDir,
  failureOf,
  LOST_ANSWER,
  MAX_PROMPT_CHARS,
  MAX_VIDEO_BYTES,
  oneOf,
  planOutputDir,
  prepareOutputDir,
  relayText,
  saveDownload,
  spentLine,
  summaryWithPrompt,
  usd,
  type MediaPort,
} from './mediaCommon.js';

interface VideoArgs {
  prompt: string;
  duration_sec?: number;
  aspect_ratio?: string;
  resolution?: string;
}

const RATIOS = ['16:9', '9:16', '1:1'] as const;
const RESOLUTIONS = ['480p', '720p', '1080p'] as const;
const DEFAULT_POLL_MS = 5000;
const MAX_POLL_MS = 15_000;
const MAX_POLL_FAILURES = 3;

const fail = (content: string): ToolOutput => ({ content, isError: true });

const mono = (c: Clock): number => c.monotonic?.() ?? c.now();

function requestOf(
  args: VideoArgs,
  port: MediaPort,
): {
  prompt: string;
  route: string;
  durationSec?: number;
  aspectRatio?: string;
  resolution?: string;
} {
  return {
    prompt: args.prompt,
    route: port.videoRoute,
    ...(args.duration_sec !== undefined ? { durationSec: args.duration_sec } : {}),
    ...(args.aspect_ratio !== undefined ? { aspectRatio: args.aspect_ratio } : {}),
    ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
  };
}

/** The relay's estimate in dollars, or undefined: it cannot say, it failed or it took too long. Never throws. */
async function estimateOf(
  args: VideoArgs,
  ctx: ToolContext,
  port: MediaPort,
): Promise<number | undefined> {
  const clock = port.clock ?? systemClock;
  const ac = new AbortController();
  const stop = (): void => ac.abort();
  if (ctx.signal.aborted) return undefined;
  ctx.signal.addEventListener('abort', stop, { once: true });
  let timer: { cancel(): void } | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = clock.setTimeout(() => {
        ac.abort();
        resolve(undefined);
      }, port.estimateTimeoutMs ?? DEFAULT_SIDE_CALL_MS);
    });
    const ask = port.client.estimateVideo(requestOf(args, port), ac.signal).then(
      (r) =>
        r.known &&
        typeof r.estCostUsd === 'number' &&
        Number.isFinite(r.estCostUsd) &&
        r.estCostUsd >= 0
          ? r.estCostUsd
          : undefined,
      () => undefined,
    );
    return await Promise.race([ask, timeout]);
  } catch {
    return undefined;
  } finally {
    timer?.cancel();
    ctx.signal.removeEventListener('abort', stop);
  }
}

const hashOf = (args: VideoArgs, port: MediaPort, dir: string): string =>
  sha256(JSON.stringify(['generate_video', args, port.videoRoute, port.videoMaxCostUsd, dir]));

/** `<hash>:<estimate or u>`: what was approved. The estimate is part of it, so a higher one is noticed. */
const fingerprintOf = (
  args: VideoArgs,
  port: MediaPort,
  dir: string,
  est: number | undefined,
): string => `${hashOf(args, port, dir)}:${est === undefined ? 'u' : String(est)}`;

export const generateVideoTool: Tool<VideoArgs> = {
  name: 'generate_video',
  description:
    "Generate a short video from a text prompt through the user's relay and save it as a new file in the " +
    'project (the directory and the file name are chosen by the program, not by you). It costs money and can ' +
    'take minutes: the user is asked before EVERY call and sees the estimated cost and the limit; a call whose ' +
    'estimate is above the limit, or that would pass the session limit, is refused. The result is the path of the ' +
    'saved file and the job id; you cannot see the video. A job is never submitted twice: if the wait ends or ' +
    'fails, the result says so and you must not call this again for the same video without asking the user.',
  parameters: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: `What the video shows (1 to ${MAX_PROMPT_CHARS} characters).`,
      },
      duration_sec: {
        type: 'integer',
        minimum: 1,
        maximum: 30,
        description: 'Length in seconds. Optional.',
      },
      aspect_ratio: { type: 'string', enum: [...RATIOS], description: 'Optional.' },
      resolution: { type: 'string', enum: [...RESOLUTIONS], description: 'Optional.' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  kind: 'write',
  trust: 'local',
  alwaysAsk: true,
  parse(args: unknown): VideoArgs {
    const o = argsObject(args, ['prompt', 'duration_sec', 'aspect_ratio', 'resolution']);
    const prompt = requiredString(o, 'prompt');
    checkPrompt(prompt);
    let duration: number | undefined;
    if (o['duration_sec'] !== undefined) {
      duration = optionalInt(o, 'duration_sec', 1);
      if (duration !== undefined && duration > 30)
        throw new ToolArgError('"duration_sec" must be at most 30');
    }
    const ratio = oneOf(o, 'aspect_ratio', RATIOS);
    const resolution = oneOf(o, 'resolution', RESOLUTIONS);
    return {
      prompt,
      ...(duration !== undefined ? { duration_sec: duration } : {}),
      ...(ratio !== undefined ? { aspect_ratio: ratio } : {}),
      ...(resolution !== undefined ? { resolution } : {}),
    };
  },

  async describe(args: VideoArgs, ctx: ToolContext): Promise<ActionSummary> {
    const port = ctx.media;
    if (port === undefined) {
      return {
        summary: 'generate_video: media generation is not set up in this session',
        paths: [],
        previewIncomplete: true,
      };
    }
    const dir = await planOutputDir(ctx, port);
    const est = dir.ok ? await estimateOf(args, ctx, port) : undefined;
    const cap = port.videoMaxCostUsd;
    const cost =
      est === undefined
        ? `Cost: unknown (cost unknown: the relay gave no estimate). This call is limited to ${usd(cap)}.`
        : `Cost: estimated ${usd(est)} by the relay (the estimate itself is not billed). This call is limited to ${usd(cap)}.` +
          (est > cap + 1e-9 ? ' The estimate is above the limit: the call will be refused.' : '');
    const opts = [
      args.duration_sec !== undefined ? `${args.duration_sec} s` : 'default length',
      args.aspect_ratio ?? 'default aspect ratio',
      args.resolution ?? 'default resolution',
    ].join(', ');
    const lines = [
      `Generate a video with the route "${port.videoRoute}" and save it as a NEW file in ${dir.ok ? `${dir.shown}/` : 'the output directory'} (a file is never replaced).`,
      `Options: ${opts}.`,
      cost,
      `Session: ${spentLine(port)} spent (a call counts at its limit, not at its real price).` +
        (port.spend.spent() + cap > port.sessionMaxCostUsd + 1e-9
          ? ' This call would pass the session limit and will be refused.'
          : ''),
      `The job is submitted once and never again; waiting is limited to ${Math.round(port.videoMaxWaitMs / 1000)} s.`,
    ];
    if (!dir.ok) lines.unshift(`CANNOT BE SAVED: ${dir.error}`);
    const body = summaryWithPrompt(lines.join('\n'), args.prompt);
    return {
      summary: body.text,
      paths: dir.ok ? [dir.real] : [],
      fingerprint: fingerprintOf(args, port, dir.ok ? dir.real : '', est),
      ...(body.cut || !dir.ok || est === undefined ? { previewIncomplete: true } : {}),
    };
  },

  async run(args: VideoArgs, ctx: ToolContext): Promise<ToolOutput> {
    const port = ctx.media;
    if (port === undefined)
      return fail('media generation is not set up in this session; nothing was done.');
    const dir = await planOutputDir(ctx, port);
    if (!dir.ok) return fail(`${dir.error}. Nothing was submitted.`);
    const fp = ctx.fingerprint ?? '';
    const cut = fp.lastIndexOf(':');
    const approvedTag = cut < 0 ? undefined : fp.slice(cut + 1);
    if (
      cut < 0 ||
      fp.slice(0, cut) !== hashOf(args, port, dir.real) ||
      approvedTag === undefined ||
      !/^(u|\d+(\.\d+)?(e[+-]?\d+)?)$/.test(approvedTag)
    ) {
      return fail(
        'This call is not the one that was approved (the arguments or the output directory changed). Nothing was submitted.',
      );
    }
    const approved = approvedTag === 'u' ? undefined : Number(approvedTag);
    if (ctx.signal.aborted)
      return fail('aborted before the video was requested; nothing was submitted.');

    const cap = port.videoMaxCostUsd;
    const est = await estimateOf(args, ctx, port);
    if (est !== undefined && est > cap + 1e-9) {
      return fail(
        `Refused: the relay estimates ${usd(est)} for this video, above this call's limit of ${usd(cap)}. Nothing was submitted.`,
      );
    }
    if (est !== undefined && approved !== undefined && est > approved + 1e-9) {
      return fail(
        `Refused: the estimate rose from ${usd(approved)} (what was shown for approval) to ${usd(est)}. Nothing was submitted; ask again.`,
      );
    }
    const hold = port.spend.reserve(cap);
    if (!hold.ok) {
      return fail(
        `Refused: this call (limit ${usd(cap)}) would pass the session limit; ${usd(hold.spent)} are already counted of ${usd(hold.cap)}. Nothing was submitted.`,
      );
    }
    const problem = await prepareOutputDir(ctx, dir);
    if (problem !== undefined) {
      hold.release();
      await dropNewDir(dir);
      return fail(`${problem}. Nothing was submitted.`);
    }
    if (ctx.signal.aborted) {
      hold.release();
      await dropNewDir(dir);
      return fail('aborted before the video was requested; nothing was submitted.');
    }

    let jobId: string;
    try {
      jobId = (
        await port.client.submitVideo({ ...requestOf(args, port), maxCostUsd: cap }, ctx.signal)
      ).jobId;
    } catch (e) {
      const f = failureOf(e, port.display);
      if (f.unknown) hold.commit();
      else {
        hold.release();
        await dropNewDir(dir);
      }
      return fail(
        f.aborted
          ? `aborted. ${LOST_ANSWER}`
          : f.unknown
            ? `${f.text}. ${LOST_ANSWER}`
            : `${f.text}. Nothing was submitted and nothing is counted.`,
      );
    }
    hold.commit();

    const clock = port.clock ?? systemClock;
    const aborted = async (): Promise<ToolOutput> => {
      await cancelOnce(port, jobId);
      return fail(
        `aborted. Job ${jobId} was submitted; a cancel was requested once (best effort). It is counted at its limit ${usd(cap)}: ${spentLine(port)}. It was not submitted again.`,
      );
    };
    const t0 = mono(clock);
    const base = port.pollMs ?? DEFAULT_POLL_MS;
    let delay = base;
    let failures = 0;
    for (;;) {
      if (ctx.signal.aborted) return aborted();
      let job: Awaited<ReturnType<MediaPort['client']['getJob']>> | undefined;
      try {
        job = await port.client.getJob(jobId, ctx.signal);
        failures = 0;
      } catch (e) {
        if (ctx.signal.aborted || failureOf(e, port.display).aborted) return aborted();
        failures++;
        if (failures >= MAX_POLL_FAILURES) {
          return fail(
            `Job ${jobId} was submitted, but its state could not be read ${failures} times in a row (${failureOf(e, port.display).text}). It was not submitted again and it goes on at the relay; counted at its limit ${usd(cap)}: ${spentLine(port)}.`,
          );
        }
      }
      if (job !== undefined) {
        if (job.status === 'failed' || job.status === 'canceled') {
          const why = job.error === undefined ? '' : `: ${relayText(port.display, job.error)}`;
          return fail(
            `Job ${jobId} ${job.status}${why}. It was not submitted again. Counted at its limit ${usd(cap)}: ${spentLine(port)}.`,
          );
        }
        if (job.status === 'succeeded') {
          if (job.fileId === undefined) {
            return fail(
              `Job ${jobId} succeeded but names no file. Counted at its limit ${usd(cap)}: ${spentLine(port)}.`,
            );
          }
          const saved = await saveDownload(ctx, port, {
            kind: 'video',
            fileId: job.fileId,
            maxBytes: MAX_VIDEO_BYTES,
            dir,
          });
          if (!saved.ok) {
            return fail(
              `Job ${jobId} succeeded (file id ${job.fileId}) but the video was not saved: ${saved.error}. Counted at its limit ${usd(cap)}: ${spentLine(port)}. It was not submitted again.`,
            );
          }
          return {
            content: `${saved.text}. job: ${jobId}. Counted against the session at the call's limit ${usd(cap)}: ${spentLine(port)}.${saved.note}`,
          };
        }
      }
      const left = port.videoMaxWaitMs - (mono(clock) - t0);
      if (left <= 0) {
        return fail(
          `Waited ${Math.round(port.videoMaxWaitMs / 1000)} s and job ${jobId} is not finished. It was not submitted again and it goes on at the relay; counted at its limit ${usd(cap)}: ${spentLine(port)}.`,
        );
      }
      try {
        await clock.sleep(Math.min(delay, left), ctx.signal);
      } catch {
        return aborted();
      }
      delay = Math.min(delay * 2, Math.max(MAX_POLL_MS, base));
    }
  },
};

/** One cancel, best effort, with its own short time limit (the turn's signal is already aborted). */
async function cancelOnce(port: MediaPort, jobId: string): Promise<void> {
  const clock = port.clock ?? systemClock;
  const ac = new AbortController();
  const timer = clock.setTimeout(() => ac.abort(), port.estimateTimeoutMs ?? DEFAULT_SIDE_CALL_MS);
  try {
    await port.client.cancelJob(jobId, ac.signal);
  } catch {
    /* the job goes on at the relay; the result says so */
  } finally {
    timer.cancel();
  }
}
