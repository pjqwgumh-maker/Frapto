// SPDX-License-Identifier: Apache-2.0

// Package streamutil holds helpers shared by streaming chat adapters.
package streamutil

import (
	"bufio"
	"bytes"
	"errors"
	"io"
)

// maxLineLen bounds one SSE line.
const maxLineLen = 1 << 20

var errLineTooLong = errors.New("sse line exceeds 1 MiB")

// SSEReader splits an SSE byte stream into events.
type SSEReader struct{ r *bufio.Reader }

// NewSSEReader returns a reader that splits r into SSE events.
func NewSSEReader(r io.Reader) *SSEReader { return &SSEReader{r: bufio.NewReaderSize(r, 64<<10)} }

func (s *SSEReader) readLine() ([]byte, error) {
	var line []byte
	for {
		frag, err := s.r.ReadSlice('\n')
		line = append(line, frag...)
		if len(line) > maxLineLen {
			return nil, errLineTooLong
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil {
			if err == io.EOF && len(line) > 0 {
				return bytes.TrimRight(line, "\r\n"), nil
			}
			return nil, err
		}
		return bytes.TrimRight(line, "\r\n"), nil
	}
}

// Next returns the joined data lines of the next event that has data.
// Comment lines (":") and non-data fields are ignored.
func (s *SSEReader) Next() ([]byte, error) {
	var data []byte
	have := false
	for {
		line, err := s.readLine()
		if err != nil {
			if err == io.EOF && have {
				return data, nil
			}
			return nil, err
		}
		if len(line) == 0 {
			if have {
				return data, nil
			}
			continue
		}
		if line[0] == ':' {
			continue
		}
		if v, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			v = bytes.TrimPrefix(v, []byte(" "))
			if have {
				data = append(data, '\n')
			}
			data = append(data, v...)
			have = true
		}
	}
}
