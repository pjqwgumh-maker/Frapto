// SPDX-License-Identifier: Apache-2.0
package ir

import "context"

// ChunkStream yields streamed chunks. Next returns io.EOF on normal end.
// Close releases the upstream connection; it is safe to call more than once.
type ChunkStream interface {
	Next(ctx context.Context) (Chunk, error)
	Close() error
}
