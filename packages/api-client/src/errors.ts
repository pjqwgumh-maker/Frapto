// SPDX-License-Identifier: Apache-2.0

export type Problem = { path?: string; message: string };

/**
 * An error answer of the Admin API. Only the stable `type`, the `message` and
 * the `problems` the server sent are kept (the server never echoes request
 * values). Raw response bodies are never attached.
 */
export class AdminApiError extends Error {
  status: number;
  type: string;
  problems: Problem[];
  references?: Record<string, string[]>;
  /** The server's current ETag on a 412 / 428, when it sent one. */
  etag?: string;

  constructor(init: {
    status: number;
    type: string;
    message: string;
    problems?: Problem[];
    references?: Record<string, string[]>;
    etag?: string;
  }) {
    super(init.message);
    this.name = 'AdminApiError';
    this.status = init.status;
    this.type = init.type;
    this.problems = init.problems ?? [];
    if (init.references !== undefined) this.references = init.references;
    if (init.etag !== undefined) this.etag = init.etag;
  }

  get isPreconditionFailed(): boolean {
    return this.status === 412;
  }
}

/**
 * The request did not complete (connection refused, reset, timeout). The
 * message never contains the URL's query, headers or the token; `cause` is a
 * sanitized stand-in carrying only the original error's name.
 */
export class NetworkError extends Error {
  override cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'NetworkError';
    if (cause !== undefined) this.cause = cause;
  }
}
