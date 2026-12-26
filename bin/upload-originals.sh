#!/usr/bin/env bash
# Keeps a table dataset's original downloads in this project's reference bucket, under
# originals/<kind>/<version>/<file>, and writes the originals manifest its load records
# (docs/deployment.md § Refreshing a dataset): reference/<kind>/<version>.originals.json, listing
# each file's key, SHA-256 and size in the format backend/src/geo/referenceOrigin.ts
# parseTableOriginals reads (wm-table-originals/1). The load reads only the manifest (the migrate
# role can't read originals/), so what the dataset's record then holds is what this script hashed
# on the operator's machine at upload, not a later reading of the bucket.
#
#   bin/upload-originals.sh [--dry-run] <kind> <version> <file>...
#
#   kind     the load's kind: land-cover, evaporation, rivers, gazetteer, map-grid, waterbodies, dws,
#            soils, gr4j-donors, quaternaries or quaternary-evaporation (a tile archive's originals
#            go up with backend/scripts/tiles-upload.ts, which writes its own provenance file)
#   version  which release or delivery, such as v1.0 or 2021-v200: letters, digits, '.', '-', '_'
#
# At most 50 files. A space in a file name becomes '-' in its key. A file already up with the same
# SHA-256 is skipped, and one up with a different hash, or none recorded, is refused: a new
# delivery takes a new version. It ends by printing the manifest's SHA-256 and the three inputs
# for load-reference.yml (originals, originals_manifest, originals_manifest_sha256). --dry-run
# prints the keys, hashes and the manifest and uploads nothing; with REFERENCE_BUCKET set it needs
# no AWS login. The bucket comes from `terraform -chdir=infra output -raw reference_bucket` (after
# `terraform init -backend-config=backend.config` there), or REFERENCE_BUCKET.
#
# For files other projects read too, see bin/share-reference.sh (another layout, no manifest).
set -euo pipefail
export AWS_PROFILE=water-management

ROOT=$(cd "$(dirname "$0")/.." && pwd)
usage() { echo "usage: bin/upload-originals.sh [--dry-run] <kind> <version> <file>..." >&2; exit 2; }

dry_run=0
if [ "${1:-}" = --dry-run ]; then dry_run=1; shift; fi
[ $# -ge 3 ] || usage
kind=$1
version=$2
shift 2
case $kind in
	land-cover | evaporation | rivers | gazetteer | map-grid | waterbodies | dws | soils | gr4j-donors | quaternaries | quaternary-evaporation) ;;
	tiles) echo "A tile archive's originals go up with backend/scripts/tiles-upload.ts, which writes its own provenance file." >&2; exit 2 ;;
	*) echo "kind must be a table load's kind, such as rivers or land-cover (got: $kind)" >&2; exit 2 ;;
esac
# One folder name and one file name as the load accepts them: no '/', no '..'.
[[ "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ && "$version" != *..* ]] || { echo "version must be letters, digits, '.', '-' and '_', with no '..' (got: $version)" >&2; exit 2; }
[ $# -le 50 ] || { echo "At most 50 files in one manifest (got: $#). Zip them, or split the delivery into versions." >&2; exit 2; }

prefix="originals/$kind/$version/"
manifest_key="reference/$kind/$version.originals.json"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
rows=$work/rows

# Check every file before anything is uploaded.
names=()
for f in "$@"; do
	[ -f "$f" ] || { echo "Not a file: $f" >&2; exit 1; }
	name=$(basename "$f")
	name=${name// /-}
	[[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$ && "$name" != *..* ]] || { echo "A file's name must be letters, digits, '.', '-' and '_', with no '..' (got: $name). Rename it." >&2; exit 2; }
	for seen in "${names[@]:-}"; do
		[ "$seen" != "$name" ] || { echo "Two files would have the key $prefix$name." >&2; exit 2; }
	done
	names+=("$name")
done

bucket=${REFERENCE_BUCKET:-$(terraform -chdir="$ROOT/infra" output -raw reference_bucket 2>/dev/null || true)}
case $bucket in
	water-management-reference-*) ;;
	*) echo "No reference bucket (got: '${bucket}'). Run terraform init in infra/, or set REFERENCE_BUCKET." >&2; exit 1 ;;
esac

i=0
for f in "$@"; do
	key="$prefix${names[$i]}"
	i=$((i + 1))
	hex=$(sha256sum "$f" | cut -d' ' -f1)
	bytes=$(stat -c %s "$f")
	printf '%s %s %s\n' "$key" "$hex" "$bytes" >>"$rows"
	if [ "$dry_run" = 1 ]; then
		echo "would upload  $hex  s3://$bucket/$key"
		continue
	fi
	have=$(aws s3api head-object --bucket "$bucket" --key "$key" --query 'Metadata.sha256' --output text 2>/dev/null || true)
	if [ "$have" = "$hex" ]; then
		echo "already up    $hex  $key"
		continue
	fi
	if [ "$have" = None ]; then
		echo "Refusing $key: it is already up, with no SHA-256 recorded. Compare it by hand:" >&2
		echo "  aws s3 cp s3://$bucket/$key - --profile water-management | sha256sum   (this file's: $hex)" >&2
		exit 1
	fi
	if [ -n "$have" ]; then
		echo "Refusing $key: it is already up with SHA-256 $have, not $hex. A new delivery takes a new version." >&2
		exit 1
	fi
	aws s3 cp --only-show-errors "$f" "s3://$bucket/$key" --metadata "sha256=$hex"
	echo "uploaded      $hex  $key"
done

# The manifest: one line of JSON, its files in key order, so the same files always give the same
# bytes and the same SHA-256. Every value was checked above to need no JSON escaping.
manifest=$work/manifest.json
{
	printf '{"format":"wm-table-originals/1","kind":"%s","originals":[' "$kind"
	sep=
	while read -r key hex bytes; do
		printf '%s{"key":"%s","sha256":"%s","bytes":%s}' "$sep" "$key" "$hex" "$bytes"
		sep=,
	done < <(LC_ALL=C sort "$rows")
	printf ']}\n'
} >"$manifest"
manifest_hex=$(sha256sum "$manifest" | cut -d' ' -f1)

if [ "$dry_run" = 1 ]; then
	echo "would upload  $manifest_hex  s3://$bucket/$manifest_key:"
	cat "$manifest"
else
	aws s3 cp --only-show-errors "$manifest" "s3://$bucket/$manifest_key" --metadata "sha256=$manifest_hex" --content-type application/json
	echo "uploaded      $manifest_hex  $manifest_key ($(wc -l <"$rows") files)"
fi
echo
echo "For load-reference.yml, with the load's own inputs:"
echo "  -f originals=$prefix"
echo "  -f originals_manifest=$manifest_key"
echo "  -f originals_manifest_sha256=$manifest_hex"
