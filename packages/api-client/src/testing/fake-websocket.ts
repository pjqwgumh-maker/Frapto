// SPDX-License-Identifier: Apache-2.0
// Test double for WebSocket. Not exported from the package.

export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static reset(): void {
    FakeWebSocket.instances = [];
  }
  static get last(): FakeWebSocket {
    const w = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    if (!w) throw new Error('no FakeWebSocket yet');
    return w;
  }

  readonly url: string;
  readonly protocols: string[];
  protocol = '';
  readyState = 0;
  sent: unknown[] = [];
  closeCalls: { code?: number | undefined; reason?: string | undefined }[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(url: string | URL, protocols?: string | string[]) {
    this.url = String(url);
    this.protocols =
      protocols === undefined ? [] : Array.isArray(protocols) ? protocols : [protocols];
    FakeWebSocket.instances.push(this);
  }

  /** The server accepted the upgrade and selected `protocol`. */
  open(protocol = 'frapto.v1'): void {
    this.protocol = protocol;
    this.readyState = 1;
    this.onopen?.({});
  }

  /** The server sent a text frame (objects are JSON-encoded). */
  message(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }

  hello(seq = 1): void {
    this.message({
      seq,
      type: 'hello',
      ts: '2026-12-20T00:00:00Z',
      data: { relay_version: 'test', server_time: '2026-12-20T00:00:00Z' },
    });
  }

  /** The connection ended from the server side or the network. */
  serverClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    // A real socket fires `close` later; the client must ignore it once it called close().
  }
}
