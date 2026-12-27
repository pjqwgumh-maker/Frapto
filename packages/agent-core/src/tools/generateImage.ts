// SPDX-License-Identifier: Apache-2.0
//
// `generate_image`: make an image through the relay and save it as a new file in the person's output directory.
//
// Disabled unless `[media] enabled = true`; always asks (`alwaysAsk`, `full-auto` included, never remembered); the
// model chooses the prompt, the size and the quality and nothing else (not the directory, the file name, the model
// or the cost limit). The limit is the person's `image_max_cost_usd`, sent to the relay with every request. Rules
// for the file and for money are in mediaCommon.ts.

import { sha256 } from './fsutil.js';
import { type ActionSummary, type Tool, type ToolContext, type ToolOutput } from '../types.js';
import { argsObject, requiredString } from './common.js';
import {
  checkPrompt,
  dropNewDir,
  failureOf,
  LOST_ANSWER,
  MAX_IMAGE_BYTES,
  MAX_PROMPT_CHARS,
  oneOf,
  planOutputDir,
  prepareOutputDir,
  saveDownload,
  spentLine,
  summaryWithPrompt,
  usd,
  type MediaPort,
} from './mediaCommon.js';

interface ImageArgs {
  prompt: string;
  size?: string;
  quality?: string;
}

const SIZES = ['1024x1024', '1536x1024', '1024x1536', '512x512'] as const;
const QUALITIES = ['low', 'medium', 'high'] as const;

const fail = (content: string): ToolOutput => ({ content, isError: true });

const fingerprintOf = (args: ImageArgs, port: MediaPort, dir: string): string =>
  sha256(JSON.stringify(['generate_image', args, port.imageModel, port.imageMaxCostUsd, dir]));

export const generateImageTool: Tool<ImageArgs> = {
  name: 'generate_image',
  description:
    "Generate one image from a text prompt through the user's relay and save it as a new file in the project " +
    '(the directory and the file name are chosen by the program, not by you). It costs money: the user is asked ' +
    'before EVERY call and sees the cost limit, and a call that would pass the session limit is refused. The ' +
    'result is the path of the saved file and some numbers; you cannot see the image. Do not call it again ' +
    'when it fails with an unknown outcome: the first call may have been billed.',
  parameters: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: `What the image shows (1 to ${MAX_PROMPT_CHARS} characters).`,
      },
      size: { type: 'string', enum: [...SIZES], description: 'Width x height. Optional.' },
      quality: { type: 'string', enum: [...QUALITIES], description: 'Optional.' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  kind: 'write',
  trust: 'external',
  alwaysAsk: true,
  parse(args: unknown): ImageArgs {
    const o = argsObject(args, ['prompt', 'size', 'quality']);
    const prompt = requiredString(o, 'prompt');
    checkPrompt(prompt);
    const size = oneOf(o, 'size', SIZES);
    const quality = oneOf(o, 'quality', QUALITIES);
    return {
      prompt,
      ...(size !== undefined ? { size } : {}),
      ...(quality !== undefined ? { quality } : {}),
    };
  },

  async describe(args: ImageArgs, ctx: ToolContext): Promise<ActionSummary> {
    const port = ctx.media;
    if (port === undefined) {
      return {
        summary: 'generate_image: media generation is not set up in this session',
        paths: [],
        previewIncomplete: true,
      };
    }
    const dir = await planOutputDir(ctx, port);
    const lines = [
      `Generate an image with the model "${port.imageModel}" and save it as a NEW file in ${dir.ok ? `${dir.shown}/` : 'the output directory'} (a file is never replaced).`,
      `Options: ${[args.size !== undefined ? `size ${args.size}` : 'default size', args.quality !== undefined ? `quality ${args.quality}` : 'default quality'].join(', ')}.`,
      `Cost: unknown before the call (the limit sent with the call is ${usd(port.imageMaxCostUsd)}: the relay leaves out any target it estimates above it; this is not a guarantee from the provider).`,
      `Session: ${spentLine(port)} spent (a call counts at its limit, not at its real price).` +
        (port.spend.spent() + port.imageMaxCostUsd > port.sessionMaxCostUsd + 1e-9
          ? ' This call would pass the session limit and will be refused.'
          : ''),
    ];
    if (!dir.ok) lines.unshift(`CANNOT BE SAVED: ${dir.error}`);
    const body = summaryWithPrompt(lines.join('\n'), args.prompt);
    return {
      summary: body.text,
      paths: dir.ok ? [dir.real] : [],
      fingerprint: fingerprintOf(args, port, dir.ok ? dir.real : ''),
      ...(body.cut || !dir.ok ? { previewIncomplete: true } : {}),
    };
  },

  async run(args: ImageArgs, ctx: ToolContext): Promise<ToolOutput> {
    const port = ctx.media;
    if (port === undefined)
      return fail('media generation is not set up in this session; nothing was done.');
    const dir = await planOutputDir(ctx, port);
    if (!dir.ok) return fail(`${dir.error}. Nothing was generated.`);
    if (ctx.fingerprint === undefined || ctx.fingerprint !== fingerprintOf(args, port, dir.real)) {
      return fail(
        'This call is not the one that was approved (the arguments or the output directory changed). Nothing was generated.',
      );
    }
    if (ctx.signal.aborted)
      return fail('aborted before the image was requested; nothing was generated.');

    const cap = port.imageMaxCostUsd;
    const hold = port.spend.reserve(cap);
    if (!hold.ok) {
      return fail(
        `Refused: this call (limit ${usd(cap)}) would pass the session limit; ${usd(hold.spent)} are already counted of ${usd(hold.cap)}. Nothing was sent.`,
      );
    }
    const problem = await prepareOutputDir(ctx, dir);
    if (problem !== undefined) {
      hold.release();
      await dropNewDir(dir);
      return fail(`${problem}. Nothing was generated.`);
    }

    let fileId: string | undefined;
    try {
      const made = await port.client.generateImage(
        {
          model: port.imageModel,
          prompt: args.prompt,
          ...(args.size !== undefined ? { size: args.size } : {}),
          ...(args.quality !== undefined ? { quality: args.quality } : {}),
          maxCostUsd: cap,
        },
        ctx.signal,
      );
      fileId = made.fileIds[0];
    } catch (e) {
      const f = failureOf(e, port.display);
      if (f.unknown) hold.commit();
      else hold.release();
      // nothing is ever saved after a lost or failed request (an unknown outcome is not sent again): no empty folder
      await dropNewDir(dir);
      return fail(
        f.aborted
          ? `aborted. ${LOST_ANSWER}`
          : f.unknown
            ? `${f.text}. ${LOST_ANSWER}`
            : `${f.text}. Nothing was made and nothing is counted.`,
      );
    }
    hold.commit(); // an answer means it was made
    if (fileId === undefined) {
      return fail(
        `the relay's answer held no image. The call's limit (${usd(cap)}) stays counted: ${spentLine(port)}.`,
      );
    }

    const saved = await saveDownload(ctx, port, {
      kind: 'image',
      fileId,
      maxBytes: MAX_IMAGE_BYTES,
      dir,
    });
    if (!saved.ok) {
      return fail(
        `The image was made (file id ${fileId}) but not saved: ${saved.error}. It is counted: ${spentLine(port)}. It is still stored at the relay under that id and was not requested again; it can be fetched again with the relay's own tools.`,
      );
    }
    return {
      content: `${saved.text}. Counted against the session at the call's limit ${usd(cap)}: ${spentLine(port)}.${saved.note}`,
    };
  },
};
