// SPDX-License-Identifier: Apache-2.0

package secrets

import "github.com/zalando/go-keyring"

func keychainSet(name, value string) error { return keyring.Set(KeychainService, name, value) }

func keychainGet(name string) (string, error) { return keyring.Get(KeychainService, name) }

func keychainDelete(name string) error { return keyring.Delete(KeychainService, name) }
