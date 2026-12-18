#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
#
# Installs the latest frapto-relay release for this OS/architecture.
# The archive's SHA256 is verified against checksums.txt before anything
# is installed. This script never uses sudo.
#
#   FRAPTO_INSTALL_DIR   install directory (default: ~/.local/bin)
#   FRAPTO_RELEASE_BASE  release download base URL (default: latest GitHub release)
set -eu

repo="pjqwgumh-maker/frapto"
base="${FRAPTO_RELEASE_BASE:-https://github.com/${repo}/releases/latest/download}"
dest="${FRAPTO_INSTALL_DIR:-${HOME}/.local/bin}"
bin="frapto-relay"

die() { echo "install.sh: $*" >&2; exit 1; }

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "unsupported OS: $(uname -s) (on Windows use Scoop or the zip from GitHub Releases)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar >/dev/null 2>&1 || die "tar is required"
if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  die "sha256sum or shasum is required"
fi

asset="${bin}_${os}_${arch}.tar.gz"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
trap 'rm -rf "$tmp"; exit 1' INT TERM

echo "Downloading ${asset}..."
curl -fsSL -o "$tmp/$asset" "$base/$asset" || die "download failed: $asset"
curl -fsSL -o "$tmp/checksums.txt" "$base/checksums.txt" || die "download failed: checksums.txt"

want="$(awk -v f="$asset" '$2 == f || $2 == "*" f {print $1; exit}' "$tmp/checksums.txt")"
[ -n "$want" ] || die "no checksum for $asset in checksums.txt"
got="$(sha256 "$tmp/$asset")"
[ "$want" = "$got" ] || die "checksum mismatch for $asset (want $want, got $got); nothing installed"
echo "Checksum OK."

tar -xzf "$tmp/$asset" -C "$tmp" "$bin" || die "archive does not contain $bin"

mkdir -p "$dest" 2>/dev/null || die "cannot create $dest; set FRAPTO_INSTALL_DIR to a writable directory"
[ -w "$dest" ] || die "$dest is not writable; set FRAPTO_INSTALL_DIR to a writable directory (this script does not use sudo)"
# Copy then rename so a running binary is replaced atomically.
cp "$tmp/$bin" "$dest/.$bin.tmp"
chmod 0755 "$dest/.$bin.tmp"
mv -f "$dest/.$bin.tmp" "$dest/$bin"

echo "Installed $dest/$bin"
case ":${PATH}:" in
  *":${dest}:"*) ;;
  *) echo "Note: $dest is not in PATH. Add it, e.g. export PATH=\"$dest:\$PATH\"" ;;
esac
