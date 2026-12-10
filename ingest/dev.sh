#!/usr/bin/env bash
# The bulk ingest job on this machine (ingest/README.md):
#
#   pnpm dev:ingest:run [rnl|sat|era5l|imerg_late|imerg_final|ecmwf|agera5_et0|power_et0|c3s]
#                                   run the Lambda handler once in fixtures mode
#                                   (synthetic files and fake upstreams, no network) into
#                                   MIRROR_URL, default file://<repo>/ingest/.mirror (gitignored):
#                                   rnl, sat and era5l a monthly run (era5l's first run
#                                   submits to the fake CDS, the next collects), imerg_late
#                                   a recent run (the last ten days from the fake Earthdata), ecmwf
#                                   a daily run (the committed synthetic GRIB2); agera5_et0 a
#                                   monthly run like era5l (the fake CDS's synthetic AgERA5 zip),
#                                   power_et0 a recent run (the fake POWER's synthetic JSON), c3s
#                                   a monthly run like era5l (the fake CDS's synthetic seasonal GRIB),
#                                   imerg_final an update run (the fake Earthdata lists Final V07 for
#                                   2025-08-01..2025-09-30 only, so the walk from 1998 is two months)
#   pnpm test:ingest                the package's unittest suite
#   ingest/dev.sh verify [args]     verify_copy.py: check a backfilled copy at
#                                   MIRROR_URL against CHC and dynamical.org
#                                   (the operator, before the cutover)
#   ingest/dev.sh cmip6 plan|copy [cmip6_delta.py args]
#                                   the one-off NEX-GDDP-CMIP6 copy (issue #621): with no
#                                   --mirror, the synthetic tree (--source fixtures) into
#                                   MIRROR_URL, default file://<repo>/ingest/.mirror; the
#                                   operator's live run is docs/deployment.md § NEX-GDDP-CMIP6
#   ingest/dev.sh swot --dams <csv> [swot_trial.py args]
#                                   the one-off SWOT lake height trial (issue #625), the
#                                   operator's, with EARTHDATA_TOKEN in their own shell
#                                   (ingest/README.md § The SWOT lake height trial)
#
# run, test and swot use ingest/.venv (gitignored), created on first use from the
# hash-pinned requirements.txt and requirements-trial.txt and refreshed whenever
# either changes;
# verify uses ingest/.venv-verify from requirements-verify.txt the same way.
# Needs Python 3.14 (PYTHON=<interpreter> to pick another). Optional tooling,
# like gen:help-art: pnpm dev, CI's other jobs and e2e never need Python.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
venv="$here/.venv"
py="${PYTHON:-python3.14}"

# ensure_venv [venv] [requirements file…]: the default is ingest/.venv from
# requirements.txt plus requirements-trial.txt (pyshp, which only
# swot_trial.py and its tests import; never in the Lambda image).
ensure_venv() {
	local venv="${1:-$venv}"
	shift || true
	local reqs=("$@")
	if [ ${#reqs[@]} -eq 0 ]; then reqs=("$here/requirements.txt" "$here/requirements-trial.txt"); fi
	local stamp
	stamp="$(cat "${reqs[@]}")"
	if [ -x "$venv/bin/python" ] && [ -f "$venv/.requirements.txt" ] && [ "$stamp" == "$(cat "$venv/.requirements.txt")" ]; then return; fi
	if ! command -v "$py" >/dev/null; then
		echo "ingest: $py not found; install Python 3.14 or set PYTHON=<interpreter>" >&2
		exit 1
	fi
	echo "ingest: installing ${reqs[*]} into $venv" >&2
	"$py" -m venv "$venv"
	local args=()
	for r in "${reqs[@]}"; do args+=(-r "$r"); done
	"$venv/bin/python" -m pip install --quiet --require-hashes "${args[@]}"
	printf '%s' "$stamp" >"$venv/.requirements.txt"
}

case "${1:-}" in
run)
	product="${2:-rnl}"
	case "$product" in
	rnl | sat | era5l | agera5_et0 | c3s) mode=monthly ;;
	imerg_late | power_et0) mode=recent ;;
	imerg_final) mode=update ;;
	ecmwf) mode=daily ;;
	*)
		echo "ingest: dev:ingest:run runs rnl, sat, era5l, imerg_late, imerg_final, ecmwf, agera5_et0, power_et0 or c3s, not $product" >&2
		exit 2
		;;
	esac
	export FEED_SOURCE=fixtures
	export MIRROR_URL="${MIRROR_URL:-file://$here/.mirror}"
	case "$MIRROR_URL" in
	file:///*) ;;
	*)
		echo "ingest: dev:ingest:run writes only to a local copy (MIRROR_URL=file:///abs/path), not $MIRROR_URL" >&2
		exit 1
		;;
	esac
	ensure_venv
	cd "$here"
	exec "$venv/bin/python" -c 'import json, logging, sys
import lambda_handler
logging.basicConfig(level=logging.INFO, format="%(message)s")
print(json.dumps(lambda_handler.handler({"product": sys.argv[1], "mode": sys.argv[2]}), indent=2))' "$product" "$mode"
	;;
test)
	ensure_venv
	cd "$here"
	exec "$venv/bin/python" -m unittest discover -s "$here"
	;;
verify)
	shift
	ensure_venv "$here/.venv-verify" "$here/requirements-verify.txt"
	exec "$here/.venv-verify/bin/python" "$here/verify_copy.py" "$@"
	;;
swot)
	shift
	ensure_venv
	exec "$venv/bin/python" "$here/swot_trial.py" "$@"
	;;
cmip6)
	shift
	ensure_venv
	args=("$@")
	case " $* " in
	*" --mirror "* | *" --mirror="*) ;;
	*) args+=(--mirror "${MIRROR_URL:-file://$here/.mirror}") ;;
	esac
	case " $* " in
	*" --source "* | *" --source="*) ;;
	*) args+=(--source fixtures) ;;
	esac
	cd "$here"
	exec "$venv/bin/python" "$here/cmip6_delta.py" "${args[@]}"
	;;
*)
	echo "usage: ingest/dev.sh run [rnl|sat|era5l|imerg_late|imerg_final|ecmwf|agera5_et0|power_et0|c3s] | test | verify [verify_copy.py args] | cmip6 plan|copy [cmip6_delta.py args] | swot [swot_trial.py args]" >&2
	exit 2
	;;
esac
