// SPDX-License-Identifier: Apache-2.0
//
// What a project asks to be trusted with (its permission rules and its instruction files), as the app-server shows it,
// and the grant of that trust. Neither makes a session: only the files are read. A grant names the digest the client
// was shown; the file is read AGAIN and a digest that differs records nothing (a file that changed in between is not
// what the person agreed to).
import {
  createDisplay,
  instructionsTrustKey,
  loadInstructions,
  loadProjectRules,
} from '@frapto/agent-core';
import type { Display, Redactor, TrustStore } from '@frapto/agent-core';
import { MAX_TRUST_TEXT_CHARS, RPC_ERRORS, RpcError } from '@frapto/app-server-protocol';
import { cut } from './session.ts';

export type TrustState = 'none' | 'trusted' | 'untrusted';
export type TrustKind = 'permissions' | 'instructions';

export interface TrustView {
  permissions: { state: TrustState; sha256?: string; allowRules: number; summary?: string };
  instructions: { state: TrustState; sha256?: string; bytes?: number; preview?: string };
}

interface Offers {
  view: TrustView;
  permissions?: { key: string; sha256: string };
  instructions?: { key: string; sha256: string };
}

export class TrustService {
  readonly #store: TrustStore;
  readonly #display: Display;
  readonly #redact: Redactor;

  constructor(store: TrustStore, redact: Redactor) {
    this.#store = store;
    this.#redact = redact;
    this.#display = createDisplay(redact);
  }

  /** Reads the project's files as they are now. `root` is a real path. */
  async #read(root: string, configDir: string): Promise<Offers> {
    const text = (t: string): string => cut(this.#display.render(t), MAX_TRUST_TEXT_CHARS);
    // the loader's summary names the project by its path and the file by a cut digest: the client is told neither
    // (it knows the project it asked about, and the full digest is a field of its own)
    const withoutPaths = (t: string): string =>
      t
        .split('\n')
        .filter((l) => !l.startsWith('Project: ') && !l.startsWith('File: '))
        .join('\n')
        .split(root)
        .join('<project>');
    let pOffer: { key: string; sha256: string; summary: string } | undefined;
    const rules = await loadProjectRules({
      root,
      store: this.#store,
      ask: (summary, offer) => {
        pOffer = { key: offer.key, sha256: offer.sha256, summary };
        return Promise.resolve(false);
      },
    });
    const permissions: TrustView['permissions'] =
      pOffer !== undefined
        ? {
            state: 'untrusted',
            sha256: pOffer.sha256,
            allowRules: rules.ignoredAllowCount,
            summary: text(withoutPaths(pOffer.summary)),
          }
        : rules.trusted
          ? { state: 'trusted', allowRules: rules.rules.allow.length }
          : { state: 'none', allowRules: 0 };

    let iOffer: { sha256: string; bytes: number; preview: string; trusted: boolean } | undefined;
    const key = instructionsTrustKey(root);
    await loadInstructions({
      root,
      configDir,
      redact: this.#redact,
      projectTrust: async (offer) => {
        const trusted = await this.#store.isTrusted(key, offer.sha256);
        iOffer = {
          sha256: offer.sha256,
          bytes: offer.files.reduce((n, f) => n + f.bytes, 0),
          preview: offer.files.map((f) => `${f.label}\n${f.preview}`).join('\n\n'),
          trusted,
        };
        return trusted;
      },
    });
    const instructions: TrustView['instructions'] =
      iOffer !== undefined
        ? {
            state: iOffer.trusted ? 'trusted' : 'untrusted',
            sha256: iOffer.sha256,
            bytes: iOffer.bytes,
            preview: text(iOffer.preview),
          }
        : { state: 'none' };
    return {
      view: { permissions, instructions },
      ...(pOffer !== undefined ? { permissions: { key: pOffer.key, sha256: pOffer.sha256 } } : {}),
      ...(iOffer !== undefined ? { instructions: { key, sha256: iOffer.sha256 } } : {}),
    };
  }

  async get(root: string, configDir: string): Promise<TrustView> {
    return (await this.#read(root, configDir)).view;
  }

  /** Records trust for what the files say NOW, and only when that is the digest the client names. */
  async grant(root: string, configDir: string, kind: TrustKind, sha256: string): Promise<void> {
    const offers = await this.#read(root, configDir);
    const offer = offers[kind];
    if (offer === undefined || offer.sha256 !== sha256) {
      throw new RpcError(RPC_ERRORS.staleOffer, { code: 'stale_offer' });
    }
    try {
      await this.#store.trust(offer.key, offer.sha256);
    } catch {
      throw new RpcError(RPC_ERRORS.internal, { code: 'trust_not_saved' });
    }
  }
}
