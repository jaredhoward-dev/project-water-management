#!/usr/bin/env bash
# Install the pinned actionlint for CI's workflow-lint job (ci.yml):
# upstream's release tarball for linux amd64, by the exact version in
# scripts/ci/actionlint.pin, checked against the SHA-256 committed beside it,
# and only the binary extracted.
#
#   install-actionlint.sh <dir>   writes <dir>/actionlint
#
# Not `go install`: that builds from source through the Go module proxy
# (the module and a dozen dependencies) on every run, so an outage there
# fails the job before any lint runs. Not a container image either:
# a registry pull is what refused CI before (issues #492, #521). GitHub
# Releases is the host the checkout already depends on.
#
# A download that fails is tried again, ACTIONLINT_DOWNLOAD_ATTEMPTS times in
# all (3). A file whose hash is not the pinned one is never tried again: it
# is the wrong file (a moved release asset, or a pin whose version and hash
# were not bumped together), and another download would not make it right.
#
# Exit: 0 installed; 1 the download kept failing; 2 usage or a malformed pin;
# 3 the hash, the archive or the binary's version is not the pin's.
set -euo pipefail

dest=${1:?usage: install-actionlint.sh <dir>}
pin_file=${ACTIONLINT_PIN_FILE:-"$(dirname "$0")/actionlint.pin"}
attempts=${ACTIONLINT_DOWNLOAD_ATTEMPTS:-3}

pin() { sed -n "s/^$1=//p" "$pin_file"; }
version=$(pin version)
sha256=$(pin sha256)
if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha256 =~ ^[0-9a-f]{64}$ ]]; then
	echo "::error::install-actionlint: $pin_file needs one version=X.Y.Z line and one sha256=<64 lower-case hex> line (pnpm check:pins says which is wrong)." >&2
	exit 2
fi

asset="actionlint_${version}_linux_amd64.tar.gz"
url="https://github.com/rhysd/actionlint/releases/download/v${version}/${asset}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

downloaded=""
for ((attempt = 1; attempt <= attempts; attempt++)); do
	if curl --fail --silent --show-error --location --proto '=https' --connect-timeout 20 --max-time 120 --output "$work/$asset" "$url"; then
		downloaded=1
		break
	fi
	if ((attempt < attempts)); then
		echo "::warning::install-actionlint: download attempt $attempt of $attempts failed; trying again" >&2
		sleep $((attempt * 5))
	fi
done
if [ -z "$downloaded" ]; then
	echo "::error::install-actionlint: $url could not be downloaded in $attempts attempts (GitHub Releases, before any lint ran; nothing about the workflows)." >&2
	exit 1
fi

got=$(sha256sum "$work/$asset" | cut -d' ' -f1)
if [ "$got" != "$sha256" ]; then
	echo "::error::install-actionlint: $asset has SHA-256 $got, not the $sha256 pinned in scripts/ci/actionlint.pin. Not retried: the file is not the pinned one. If the version was bumped, take the hash from the release's actionlint_${version}_checksums.txt; if nothing was bumped, the release asset changed and must not be run." >&2
	exit 3
fi

mkdir -p "$dest"
if ! tar -xzf "$work/$asset" -C "$dest" actionlint; then
	echo "::error::install-actionlint: $asset holds no actionlint binary." >&2
	exit 3
fi
# All of it, then the first line: piping into `head -1` closes the pipe while
# the binary is still printing, and pipefail turns that SIGPIPE into exit 141.
installed=$("$dest/actionlint" -version)
installed=${installed%%$'\n'*}
if [ "$installed" != "$version" ] && [ "$installed" != "v$version" ]; then
	echo "::error::install-actionlint: the binary reports version $installed, not the pinned $version." >&2
	exit 3
fi
echo "actionlint $version installed in $dest (SHA-256 verified)."
