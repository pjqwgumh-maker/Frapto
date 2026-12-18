// SPDX-License-Identifier: Apache-2.0

package discovery

import (
	"errors"
	"fmt"
	"net"
	"strconv"
)

const (
	defaultPort = 4141
	lastPort    = 4150
)

// Listen binds addr. If the port is the default 4141 and in use, 4142-4150 are
// tried in order. Any other explicit port is tried alone.
func Listen(addr string) (net.Listener, error) {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("parse listen address: %w", err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return nil, fmt.Errorf("parse port: %w", err)
	}
	if port == defaultPort {
		return listenRange(host, defaultPort, lastPort)
	}
	return net.Listen("tcp", addr)
}

func listenRange(host string, from, to int) (net.Listener, error) {
	var last error
	for p := from; p <= to; p++ {
		ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(p)))
		if err == nil {
			return ln, nil
		}
		last = err
	}
	return nil, errors.Join(fmt.Errorf("no free port in %d-%d", from, to), last)
}
