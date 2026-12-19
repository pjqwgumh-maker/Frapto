// SPDX-License-Identifier: Apache-2.0

package secrets

import "github.com/zalando/go-keyring"

// The accessors are variables so that tests can count calls (ForceFile must
// make none).
var (
	keychainSet    = func(name, value string) error { return keyring.Set(KeychainService, name, value) }
	keychainGet    = func(name string) (string, error) { return keyring.Get(KeychainService, name) }
	keychainDelete = func(name string) error { return keyring.Delete(KeychainService, name) }
)
