// SPDX-License-Identifier: Apache-2.0
package streamutil

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// Config describes how one adapter drives an SSE stream.
type Config struct {
	TTFT time.Duration
	Idle time.Duration
	// Convert turns one SSE data payload into zero or more chunks. It returns
	// io.EOF at the normal end of the stream, or another error (typically an
	// *chat.UpstreamError for an in-stream error event) to end it with that error.
	Convert func(data []byte) ([][]byte, error)
	// EndErr is reported when the body ends without Convert returning io.EOF.
	// Nil means io.EOF (a normal end).
	EndErr error
	// StatusError builds the error for a non-2xx response; it reads the body.
	StatusError func(*http.Response) error
	// TransportError classifies a failure to talk to the upstream.
	TransportError func(error) error
}

type event struct {
	data []byte
	err  error
}

type stream struct {
	cfg       Config
	cancel    context.CancelFunc
	body      io.ReadCloser
	events    chan event
	done      chan struct{}
	wg        sync.WaitGroup
	closeOnce sync.Once
	first     *event
	finished  error
}

// Open sends hr (built on a context derived from ctx and cancelled by cancel)
// and returns once the first chunk has arrived or ttft has passed.
func Open(ctx context.Context, client *http.Client, hr *http.Request, cancel context.CancelFunc, cfg Config) (ir.ChunkStream, error) {
	var ttftExpired atomic.Bool
	ttft := time.AfterFunc(cfg.TTFT, func() {
		ttftExpired.Store(true)
		cancel()
	})
	ttftErr := func() error {
		return &chat.UpstreamError{Class: chat.ClassTimeout, Message: "no first chunk within ttft_timeout"}
	}
	resp, err := client.Do(hr)
	if err != nil {
		ttft.Stop()
		cancel()
		if ttftExpired.Load() {
			return nil, ttftErr()
		}
		return nil, cfg.TransportError(err)
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		// Read the error body while the TTFT timer still applies.
		err := cfg.StatusError(resp)
		ttft.Stop()
		_ = resp.Body.Close()
		cancel()
		// A 429 whose body stalls past the TTFT still carries its status and
		// Retry-After header, which matter more than the body.
		if ttftExpired.Load() && resp.StatusCode != http.StatusTooManyRequests {
			return nil, ttftErr()
		}
		return nil, err
	}
	s := &stream{cfg: cfg, cancel: cancel, body: resp.Body, events: make(chan event), done: make(chan struct{})}
	s.wg.Add(1)
	go s.read()
	ev := <-s.events
	if !ttft.Stop() || ttftExpired.Load() {
		// The timer fired (and cancelled the request) around the first event.
		_ = s.Close()
		return nil, ttftErr()
	}
	if ev.err != nil {
		_ = s.Close()
		var ue *chat.UpstreamError
		switch {
		case errors.Is(ev.err, io.EOF) || (cfg.EndErr != nil && errors.Is(ev.err, cfg.EndErr)):
			return nil, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "stream ended before first chunk"}
		case errors.As(ev.err, &ue):
			return nil, ue
		case ctx.Err() != nil:
			return nil, ctx.Err()
		default:
			return nil, cfg.TransportError(ev.err)
		}
	}
	s.first = &ev
	return s, nil
}

func (s *stream) send(ev event) bool {
	select {
	case s.events <- ev:
		return true
	case <-s.done:
		return false
	}
}

func (s *stream) read() {
	defer s.wg.Done()
	r := NewSSEReader(s.body)
	for {
		data, err := r.Next()
		if err != nil {
			if errors.Is(err, io.EOF) && s.cfg.EndErr != nil {
				err = s.cfg.EndErr
			}
			s.send(event{err: err})
			return
		}
		chunks, err := s.cfg.Convert(data)
		for _, c := range chunks {
			if !s.send(event{data: c}) {
				return
			}
		}
		if err != nil {
			s.send(event{err: err})
			return
		}
	}
}

// Next returns the next chunk, io.EOF at the end, or a timeout UpstreamError
// when no chunk arrives within the idle timeout.
func (s *stream) Next(ctx context.Context) (ir.Chunk, error) {
	if s.first != nil {
		ev := s.first
		s.first = nil
		return ir.Chunk{Data: ev.data}, nil
	}
	if s.finished != nil {
		return ir.Chunk{}, s.finished
	}
	timer := time.NewTimer(s.cfg.Idle)
	defer timer.Stop()
	select {
	case ev := <-s.events:
		if ev.err != nil {
			var ue *chat.UpstreamError
			switch {
			case errors.Is(ev.err, io.EOF):
				s.finished = io.EOF
			case errors.As(ev.err, &ue):
				s.finished = ue
			default:
				s.finished = s.cfg.TransportError(ev.err)
			}
			return ir.Chunk{}, s.finished
		}
		return ir.Chunk{Data: ev.data}, nil
	case <-timer.C:
		s.finished = &chat.UpstreamError{Class: chat.ClassTimeout, Message: "stream idle timeout"}
		s.cancel()
		return ir.Chunk{}, s.finished
	case <-ctx.Done():
		return ir.Chunk{}, ctx.Err()
	}
}

// Close aborts the upstream request and waits for the reader goroutine.
func (s *stream) Close() error {
	s.closeOnce.Do(func() {
		s.cancel()
		close(s.done)
		_ = s.body.Close()
		s.wg.Wait()
	})
	return nil
}
