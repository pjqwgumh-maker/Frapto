// SPDX-License-Identifier: Apache-2.0
//
// What compose asked about trust while it started, kept for the person to decide on LATER with /trust.
//
// The callbacks answer "no" at once: nothing is ever trusted by a dialog that opens by itself, over a prompt the
// person is typing in. The offer (what a "yes" would record, and what the files say) is kept; the screen shows it on
// request (`/trust`), and only then, and only on an explicit "y", does anything get recorded.
import type { ProjectInstructionFile } from '@frapto/agent-core';
import type { ComposeOptions } from '../compose.ts';

export type TrustOffer =
  | {
      kind: 'project';
      /** The store's key and the file's digest: what a yes is recorded as. */
      key: string;
      sha256: string;
      /** The rules, as the permission loader wrote them out (already escaped); the screen scrubs them again. */
      summary: string;
    }
  | {
      kind: 'instructions';
      key: string;
      sha256: string;
      files: readonly ProjectInstructionFile[];
    };

export interface TrustOffers {
  /** For `compose`: remember the offer, answer no. */
  callbacks: NonNullable<ComposeOptions['trust']>;
  list(): TrustOffer[];
  clear(): void;
}

export function createTrustOffers(): TrustOffers {
  let project: Extract<TrustOffer, { kind: 'project' }> | undefined;
  let instructions: Extract<TrustOffer, { kind: 'instructions' }> | undefined;
  return {
    callbacks: {
      project: (summary, offer) => {
        project = { kind: 'project', key: offer.key, sha256: offer.sha256, summary };
        return Promise.resolve(false);
      },
      instructions: (offer) => {
        instructions = {
          kind: 'instructions',
          key: offer.key,
          sha256: offer.sha256,
          files: offer.files,
        };
        return Promise.resolve(false);
      },
    },
    list: () => [
      ...(project !== undefined ? [project] : []),
      ...(instructions !== undefined ? [instructions] : []),
    ],
    clear() {
      project = undefined;
      instructions = undefined;
    },
  };
}
