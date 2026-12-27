// SPDX-License-Identifier: Apache-2.0
import { createRedactor } from '@frapto/agent-core/browser';
import { describe, expect, it } from 'vitest';
import { createCleaner } from './safe';

const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcDEF123456ghiJKL'].join('.');

describe('createCleaner: the shared redactor alone masks a JSON web token', () => {
  it.each(['name-', 'name_', 'x', '9', '/', ' '])('after %j', (before) => {
    const c = createCleaner(createRedactor([]));
    const out = c.text(`m=${before}${JWT};`);
    expect(out).not.toContain('eyJ');
    expect(out).toContain('[redacted]');
    expect(c.redactions()).toBe(1);
  });

  it('upper-case hex of a registered secret is masked', () => {
    const secret = 'frl_registered-secret-value';
    const hex = Buffer.from(secret).toString('hex').toUpperCase();
    const c = createCleaner(createRedactor([secret]));
    expect(c.text(`id ${hex}`)).toBe('id [redacted]');
  });
});
