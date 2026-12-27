// SPDX-License-Identifier: Apache-2.0
//
// Which answers to a PAID post leave the outcome unknown (the relay may have made and billed the work).
import { Secret } from '@frapto/api-client';
import { afterEach, describe, expect, it } from 'vitest';
import { RelayHttpError } from './errors';
import { createMediaClient, type MediaClient } from './media';
import { json, startMediaServer, type Handler, type MediaServer } from './mediaTestUtil';

const NEVER = new AbortController().signal;
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});
async function setup(h: Handler): Promise<{ s: MediaServer; c: MediaClient }> {
  const s = await startMediaServer(h);
  stops.push(s.stop);
  return {
    s,
    c: createMediaClient({
      baseUrl: s.baseUrl,
      token: new Secret('frl_0123456789abcdefABCDEF0123456789'),
    }),
  };
}
const IMG = { model: 'm', prompt: 'p', maxCostUsd: 1 };
const VID = { prompt: 'p', maxCostUsd: 2 };
const err = (p: Promise<unknown>): Promise<RelayHttpError> =>
  p.then(
    () => {
      throw new Error('resolved');
    },
    (e: unknown) => e as RelayHttpError,
  );

describe('a paid POST: which error answers leave the outcome unknown', () => {
  // the Go relay: images.go 503 upstream_error and 500 media_error come AFTER the provider call; videos.go 500 job_store_error too
  const unknown: [number, string][] = [
    [500, 'media_error'],
    [500, 'job_store_error'],
    [503, 'upstream_error'],
    [500, 'internal'],
    [501, 'x'],
    [507, 'x'],
    [408, 'x'],
    [499, 'x'],
    [520, 'x'],
    [524, 'x'],
    [502, 'x'],
    [504, 'x'],
    [500, 'http_error'],
  ];
  for (const [status, type] of unknown) {
    it(`image ${status} ${type} is unknown`, async () => {
      const { c } = await setup((_, res) => json(res, status, { error: { type, message: 'm' } }));
      expect((await err(c.generateImage(IMG, NEVER))).outcomeUnknown).toBe(true);
    });
    it(`video submit ${status} ${type} is unknown`, async () => {
      const { c } = await setup((_, res) => json(res, status, { error: { type, message: 'm' } }));
      expect((await err(c.submitVideo(VID, NEVER))).outcomeUnknown).toBe(true);
    });
  }
  // raised before any work
  const known: [number, string][] = [
    [503, 'media_not_configured'],
    [503, 'tools_not_configured'],
    [503, 'shutting_down'],
    [503, 'all_targets_failed'],
    [503, 'not_available'],
    [400, 'invalid_request'],
    [402, 'cost_cap_exceeded'],
    [404, 'model_not_found'],
    [429, 'rate'],
    [401, 'unauthorized'],
  ];
  for (const [status, type] of known) {
    it(`image ${status} ${type} is known`, async () => {
      const { c } = await setup((_, res) => json(res, status, { error: { type, message: 'm' } }));
      expect((await err(c.generateImage(IMG, NEVER))).outcomeUnknown).toBe(false);
    });
  }
  it('an unreadable error body on a 500 is unknown', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(500);
      res.end('<html>');
    });
    expect((await err(c.generateImage(IMG, NEVER))).outcomeUnknown).toBe(true);
  });
  it('a GET (getJob) 500 is not a paid answer', async () => {
    const { c } = await setup((_, res) =>
      json(res, 500, { error: { type: 'media_error', message: 'm' } }),
    );
    expect((await err(c.getJob('job_01ARZ3NDEKTSV4RRFFQ69G5FAV', NEVER))).outcomeUnknown).toBe(
      false,
    );
  });
  it('a 200 that is not JSON is unknown', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('garbage');
    });
    expect((await err(c.generateImage(IMG, NEVER))).outcomeUnknown).toBe(true);
  });
  it('an over-size 200 is unknown', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [], pad: 'x'.repeat(2 * 1024 * 1024) }));
    });
    expect((await err(c.generateImage(IMG, NEVER))).outcomeUnknown).toBe(true);
  });
});
