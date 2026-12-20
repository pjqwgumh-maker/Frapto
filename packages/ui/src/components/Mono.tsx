// SPDX-License-Identifier: Apache-2.0
import type { HTMLAttributes } from 'react';

/** Numbers and identifiers only: latency, ids, key names. Never prose. */
export function Mono({ className, ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return <span {...rest} className={className ? `fr-mono ${className}` : 'fr-mono'} />;
}
