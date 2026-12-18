#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Simple tests for scripts/install.sh using a local file:// release.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "skip: unsupported OS"; exit 0 ;; esac
case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; arm64 | aarch64) arch=arm64 ;; *) echo "skip: unsupported arch"; exit 0 ;; esac

asset="frapto-relay_${os}_${arch}.tar.gz"
mkdir -p "$work/rel" "$work/pkg"
printf '#!/bin/sh\necho fake-relay\n' > "$work/pkg/frapto-relay"
chmod +x "$work/pkg/frapto-relay"
tar -czf "$work/rel/$asset" -C "$work/pkg" frapto-relay
sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print $1}'; }
printf '%s  %s\n' "$(sum "$work/rel/$asset")" "$asset" > "$work/rel/checksums.txt"

fail=0

# 1. Valid checksum: binary is installed.
FRAPTO_RELEASE_BASE="file://$work/rel" FRAPTO_INSTALL_DIR="$work/bin1" bash "$here/install.sh" >/dev/null
if [ -x "$work/bin1/frapto-relay" ] && [ "$("$work/bin1/frapto-relay")" = fake-relay ]; then
  echo "PASS: installs with valid checksum"
else
  echo "FAIL: binary not installed"; fail=1
fi

# 2. Broken checksum: nothing installed, exit 1.
printf '%064d  %s\n' 0 "$asset" > "$work/rel/checksums.txt"
set +e
FRAPTO_RELEASE_BASE="file://$work/rel" FRAPTO_INSTALL_DIR="$work/bin2" bash "$here/install.sh" >/dev/null 2>&1
code=$?
set -e
if [ "$code" -eq 1 ] && [ ! -e "$work/bin2/frapto-relay" ]; then
  echo "PASS: rejects bad checksum"
else
  echo "FAIL: bad checksum gave exit $code"; fail=1
fi

# 3. Missing checksum entry: nothing installed, exit 1.
printf '%s  %s\n' "$(sum "$work/rel/$asset")" "other.tar.gz" > "$work/rel/checksums.txt"
set +e
FRAPTO_RELEASE_BASE="file://$work/rel" FRAPTO_INSTALL_DIR="$work/bin3" bash "$here/install.sh" >/dev/null 2>&1
code=$?
set -e
if [ "$code" -eq 1 ] && [ ! -e "$work/bin3/frapto-relay" ]; then
  echo "PASS: rejects missing checksum entry"
else
  echo "FAIL: missing entry gave exit $code"; fail=1
fi

exit "$fail"
