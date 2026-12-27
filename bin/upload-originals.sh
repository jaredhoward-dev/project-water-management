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
# At most 50 files, each at most 5 GiB (one conditional PutObject; split or re-pack a larger one).
# A space in a file name becomes '-' in its key. A file already up with the same SHA-256 is
# skipped, and one up with a different hash, or none recorded, is refused: a new delivery takes a
# new version. Every key, the manifest's included, is checked before any file goes up, and a check
# that fails for any reason but "no such key" (an expired sign-in, 403, a throttle) stops the
# script with nothing uploaded. Each upload is then conditional (PutObject with If-None-Match: *),
# so S3 itself refuses to write over a key that appeared after the check: on that answer (412)
# the script stops, uploads nothing further and writes no manifest. A manifest already up with the
# same bytes is left as it is; one with other bytes is refused, since a load may already have been
# approved against its hash: use a new version. It ends by printing the manifest's SHA-256 and the
# three inputs for load-reference.yml (originals, originals_manifest, originals_manifest_sha256).
# --dry-run prints the keys, hashes and the manifest and uploads nothing; with REFERENCE_BUCKET
# set it needs no AWS login. The bucket comes from
# `terraform -chdir=infra output -raw reference_bucket` (after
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

# What is at a key already: prints "absent", or the SHA-256 recorded on the object ("None" when it
# has none). Only S3's own 404 answer to HeadObject counts as absent (the AWS CLI exits 254 for an
# error the service returned, `aws help return-codes`, and names the status in "An error occurred
# (404) when calling the HeadObject operation: Not Found"). Any other failure (a sign-in that
# expired, 403, a throttle, no network) stops the script: taking it for "absent" would upload over
# a file that is already there. The CLI's own error text is not printed, only its exit code and
# the error code it named.
remote_sha256() {
	local key=$1 out rc=0 code
	out=$(aws s3api head-object --bucket "$bucket" --key "$key" --query 'Metadata.sha256' --output text 2>"$work/head.err") || rc=$?
	if [ "$rc" = 0 ]; then
		if [[ "$out" =~ ^[0-9a-f]{64}$ || "$out" = None ]]; then
			printf '%s\n' "$out"
			return 0
		fi
		echo "Could not check $key: the recorded SHA-256 is not one (expected 64 hex digits). Nothing was uploaded." >&2
		return 1
	fi
	if [ "$rc" = 254 ] && grep -Eq '^An error occurred \(404\) when calling the HeadObject operation' "$work/head.err"; then
		echo absent
		return 0
	fi
	code=$(sed -nE 's/^An error occurred \(([A-Za-z0-9._]{1,60})\) when calling the HeadObject operation.*/\1/p' "$work/head.err" | head -n 1)
	echo "Could not check whether $key is already up: aws s3api head-object failed (exit $rc${code:+, error $code}). Nothing was uploaded." >&2
	echo "If the sign-in expired, run: awsp water-management. A 403 can also be a role that may not list the bucket." >&2
	return 1
}

# Uploads `file` to `key` only if nothing is there: PutObject with If-None-Match: *, so S3 itself
# refuses to write over an object that appeared after the check above (aws-cli 2.36 has the option;
# an older CLI fails on the unknown option, which is a failure here like any other). Returns 0 when
# uploaded and 3 when S3 answered 412 PreconditionFailed: the key exists now. Anything else,
# S3's 409 for a concurrent write to the key included, stops the script; as for head-object, only
# the exit code and the error code the CLI named are printed.
put_new() {
	local file=$1 key=$2 hex=$3 rc=0 code
	shift 3
	aws s3api put-object --bucket "$bucket" --key "$key" --body "$file" --metadata "sha256=$hex" --if-none-match '*' "$@" >/dev/null 2>"$work/put.err" || rc=$?
	[ "$rc" != 0 ] || return 0
	code=$(sed -nE 's/^An error occurred \(([A-Za-z0-9._]{1,60})\) when calling the PutObject operation.*/\1/p' "$work/put.err" | head -n 1)
	if [ "$rc" = 254 ] && { [ "$code" = PreconditionFailed ] || [ "$code" = 412 ]; }; then
		return 3
	fi
	echo "Could not upload $key: aws s3api put-object failed (exit $rc${code:+, error $code}).$uploaded_note No manifest was written." >&2
	echo "If the sign-in expired, run: awsp water-management. Run the script again once it is fixed: files already up with the same hash are skipped." >&2
	exit 1
}
uploaded_note=" Nothing was uploaded."

# Hash every file first: the manifest is made from the hashes alone, so its own key can be checked
# with the files' keys, before anything is uploaded.
i=0
hashes=()
for f in "$@"; do
	key="$prefix${names[$i]}"
	i=$((i + 1))
	hex=$(sha256sum "$f" | cut -d' ' -f1)
	bytes=$(stat -c %s "$f")
	[ "$bytes" -le 5368709120 ] || { echo "$f is over 5 GiB, more than one conditional upload takes. Split or re-pack it. Nothing was uploaded." >&2; exit 2; }
	hashes+=("$hex")
	printf '%s %s %s\n' "$key" "$hex" "$bytes" >>"$rows"
	[ "$dry_run" = 0 ] || echo "would upload  $hex  s3://$bucket/$key"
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
	# Check every key, the manifest's last, before anything is uploaded, so a refusal leaves the
	# bucket as it was.
	i=0
	todo=()
	for f in "$@"; do
		key="$prefix${names[$i]}"
		hex=${hashes[$i]}
		i=$((i + 1))
		have=$(remote_sha256 "$key")
		case $have in
			absent) todo+=("$f" "$key" "$hex") ;;
			"$hex") echo "already up    $hex  $key" ;;
			None)
				echo "Refusing $key: it is already up, with no SHA-256 recorded. Nothing was uploaded. Compare it by hand:" >&2
				echo "  aws s3 cp s3://$bucket/$key - --profile water-management | sha256sum   (this file's: $hex)" >&2
				exit 1
				;;
			*)
				echo "Refusing $key: it is already up with SHA-256 $have, not $hex. Nothing was uploaded. A new delivery takes a new version." >&2
				exit 1
				;;
		esac
	done
	# A manifest already at the key: the same bytes are left alone; other bytes are never written
	# over, because a load may already have been approved against that manifest's SHA-256.
	manifest_have=$(remote_sha256 "$manifest_key")
	case $manifest_have in
		absent | "$manifest_hex") ;;
		*)
			if [ "$manifest_have" = None ]; then was="with no SHA-256 recorded"; else was="with SHA-256 $manifest_have, not $manifest_hex"; fi
			echo "Refusing $manifest_key: a manifest is already up for $kind $version $was. Nothing was uploaded." >&2
			echo "A load may already have been approved against that manifest's hash, so it is never replaced: upload these files under a new version label." >&2
			exit 1
			;;
	esac

	j=0
	while [ "$j" -lt "${#todo[@]}" ]; do
		key=${todo[$((j + 1))]}
		hex=${todo[$((j + 2))]}
		rc=0
		put_new "${todo[$j]}" "$key" "$hex" || rc=$?
		if [ "$rc" != 0 ]; then
			echo "Stopped at $key: it was not up when checked and is now, so someone else uploaded it just now. It was not written over.$uploaded_note No manifest was written." >&2
			echo "Find out who is uploading $kind $version, then run the script again: it compares that file's hash with this one's." >&2
			exit 1
		fi
		echo "uploaded      $hex  $key"
		uploaded_note=" Nothing further was uploaded; the files listed above as uploaded stay up."
		j=$((j + 3))
	done

	if [ "$manifest_have" = "$manifest_hex" ]; then
		echo "already up, unchanged  $manifest_hex  $manifest_key ($(wc -l <"$rows") files)"
	else
		rc=0
		put_new "$manifest" "$manifest_key" "$manifest_hex" --content-type application/json || rc=$?
		if [ "$rc" != 0 ]; then
			echo "Stopped at $manifest_key: no manifest was up when checked and one is now, so someone else wrote it just now. It was not written over, and this run wrote no manifest." >&2
			echo "Run the script again: it leaves a manifest with the same bytes alone and refuses one with other bytes." >&2
			exit 1
		fi
		echo "uploaded      $manifest_hex  $manifest_key ($(wc -l <"$rows") files)"
	fi
fi
echo
echo "For load-reference.yml, with the load's own inputs:"
echo "  -f originals=$prefix"
echo "  -f originals_manifest=$manifest_key"
echo "  -f originals_manifest_sha256=$manifest_hex"
