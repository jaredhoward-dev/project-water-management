#!/usr/bin/env node
// The licence gates on the catchment map's production data (docs/maps.md §
// Sources; docs/deployment.md § Map tiles and § Reference datasets), checked
// before anything ships, with no AWS:
//
//   node scripts/release/map-data-gates.mjs frontend
//     deploy-frontend.yml, before the build. PUBLIC_TILES_URL,
//     PUBLIC_TILES_GLYPHS_URL, PUBLIC_TERRAIN_URL and PUBLIC_CHANNELS_URL (from the repository's
//     variables) must each be empty or a same-origin path under /tiles/ that
//     the site's /tiles/* behaviour serves (infra/s3_cloudfront.tf
//     tiles_range): the CSP's connect-src 'self' allows nothing else anyway,
//     and a typo would ship a map that silently draws nothing. The relief
//     (PUBLIC_TERRAIN_URL) and the DEM rivers routed from it
//     (PUBLIC_CHANNELS_URL) need the Copernicus WorldDEM-30 licence's
//     liability sentence (Art. 6(c)) in the app's legal text first.
//
//   node scripts/release/map-data-gates.mjs load
//     load-reference.yml, before the production approval. LOAD_KIND,
//     LOAD_KEY, LOAD_SHA256, LOAD_DATASET, LOAD_SOURCE, LOAD_MIN_ORDER,
//     LOAD_STATION, LOAD_ORIGINALS, LOAD_UPSTREAM_VERSION,
//     LOAD_ORIGINALS_MANIFEST and LOAD_ORIGINALS_MANIFEST_SHA256 (the
//     workflow's inputs; the last two together or not at all, never for
//     tiles) must have the shapes the migrate
//     Lambda accepts (backend/src/geo/referenceLoad.ts parseLoadRequest
//     checks them again), the kind must be one the Sources table allows
//     (land-cover, evaporation, rivers, gazetteer, map-grid, tiles,
//     waterbodies, dws, soils, gr4j-donors, quaternaries, quaternary-evaporation), a MAP grid must name a dataset whose licence is recorded (DATASETS) and
//     give no source, a DWS flow table needs its reference (the source, at
//     most 200 characters) and takes a station only as a river gauge code, and
//     rivers need HydroSHEDS' Exhibit B statement in the app's legal text
//     first (the HydroSHEDS licence, § 2.2), and the Terms' clause on map
//     data licensed to us (§9: no stand-alone redistribution, no reverse
//     engineering; the licence's § 2.1.2 and § 2.1.3). An evaporation load
//     whose key or dataset names a PenPan grid is refused here, before the
//     approval, and so is one naming any other A-pan grid unless its dataset
//     is a label APAN_DATASETS lists (the WRC Atlas's A-pan equivalent, the
//     operator's decision of 2026-11-08), which then takes no source; and
//     one naming an S-pan (Symons) grid is refused whatever its label (no
//     S-pan grid loads: the S-pan kind was removed on 2026-11-09, since the
//     Atlas has none, issue #738). The modelled Class-A pan grid (issue
//     #646 item 7) is blocked until its validation report and the
//     hydrologist's sign-off (docs/data-sources.md
//     § penpan-apan). The migrate Lambda refuses any A-pan grid outside
//     those labels whatever its name (referenceLoad.ts), so this is the
//     early, named refusal, not the only one.
//
// "In the app's legal text" means some file under frontend/src (tests left
// out) carries the sentence, wherever the legal notice puts it.
//
// Tests: node --test scripts/release/map-data-gates.test.mjs (pnpm test:guards)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** The sentences a licence requires in the legal text before its data is served. */
export const REQUIRED_TEXT = {
	// License COPDEM 30, Art. 6(c).
	terrain: 'do not incur any liability for any use of the Copernicus WorldDEM-30',
	// HydroSHEDS version 1 License Agreement, Exhibit B.
	rivers: 'WWF has not evaluated the data as altered and incorporated within',
	// The same licence's end-user terms (§ 2.1.2, § 2.1.3): the Terms' §9 clause on map data licensed to us.
	riversTerms: 'you may not decompile, reverse engineer or disassemble it'
};

/** The kinds a production load may name (backend/src/geo/referenceLoad.ts REFERENCE_KINDS, the allowed ones; referenceLoad.test.ts keeps the two in step). */
export const LOADABLE = ['land-cover', 'evaporation', 'rivers', 'gazetteer', 'map-grid', 'tiles', 'waterbodies', 'dws', 'soils', 'gr4j-donors', 'quaternaries', 'quaternary-evaporation'];

/**
 * The kinds allowed dataset by dataset, and the labels each may load as
 * (REFERENCE_KINDS' `datasets`, the allowed ones; referenceLoad.test.ts keeps
 * the two in step). MAP grids: each surface's terms are its owner's. Tiles:
 * the archives the tiles bucket serves, whose provenance a load records (248).
 */
export const DATASETS = { tiles: ['basemap', 'fonts', 'terrain', 'water'], 'map-grid': ['WAAS-SWCape-2007', 'Lynch-2004'] };

/**
 * The A-pan evaporation grids a load may name, by dataset label
 * (REFERENCE_KINDS.evaporation.kindDatasets.apan, the allowed ones;
 * referenceLoad.test.ts keeps the two in step): the WRC Atlas's A-pan
 * equivalent, by the operator's decision of 2026-11-08.
 */
export const APAN_DATASETS = ['Atlas-Apan-2007'];

/**
 * An evaporation key or dataset that names an S-pan (Symons pan) grid: always
 * blocked, since no S-pan grid loads (the kind was removed on 2026-11-09, the
 * WRC Atlas having none, issue #738), so one is never stored as reference ET.
 */
export const SPAN_EVAPORATION = /(^|[^a-z])(s-?pan|symons)([^a-z]|$)/i;

/** An evaporation key or dataset that names an A-pan grid (PenPan's, or any other): blocked unless its label is in APAN_DATASETS (docs/data-sources.md § penpan-apan). */
export const BLOCKED_EVAPORATION = /(^|[^a-z])(pen-?pan|a-?pan|class-?a)([^a-z]|$)/i;

/** A key or dataset that names a PenPan grid: blocked whatever the label (docs/data-sources.md § penpan-apan). */
export const PENPAN_EVAPORATION = /(^|[^a-z])pen-?pan([^a-z]|$)/i;

const ARCHIVE = /^\/tiles\/[a-z0-9-]+\.pmtiles$/;
const GLYPHS = '/tiles/fonts/{fontstack}/{range}.pbf';

/** Every text source under frontend/src, tests left out. */
export function frontendSources(dir = join(ROOT, 'frontend/src')) {
	return readdirSync(dir).flatMap((name) => {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) return frontendSources(p);
		return /\.(svelte|ts|js|md|json)$/.test(name) && !/\.test\.|\.spec\./.test(name) ? [p] : [];
	});
}

/** Whether some legal-text source carries `sentence` (whitespace-insensitive). */
export function legalTextHas(sentence, files = frontendSources(), read = (f) => readFileSync(f, 'utf8')) {
	const squash = (s) => s.replace(/\s+/g, ' ');
	const want = squash(sentence);
	return files.some((f) => squash(read(f)).includes(want));
}

/** Problems with the frontend's map variables (empty: none). */
export function frontendProblems(env, hasText = legalTextHas) {
	const problems = [];
	const tiles = (env.PUBLIC_TILES_URL ?? '').trim();
	const glyphs = (env.PUBLIC_TILES_GLYPHS_URL ?? '').trim();
	const terrain = (env.PUBLIC_TERRAIN_URL ?? '').trim();
	const channels = (env.PUBLIC_CHANNELS_URL ?? '').trim();
	if (tiles && !ARCHIVE.test(tiles)) problems.push('PUBLIC_TILES_URL must be empty or /tiles/<name>.pmtiles (same origin, served by the /tiles/* behaviour)');
	if (glyphs && glyphs !== GLYPHS) problems.push(`PUBLIC_TILES_GLYPHS_URL must be empty or exactly ${GLYPHS}`);
	if (terrain && !ARCHIVE.test(terrain)) problems.push('PUBLIC_TERRAIN_URL must be empty or /tiles/<name>.pmtiles');
	if (terrain && !hasText(REQUIRED_TEXT.terrain)) {
		problems.push('PUBLIC_TERRAIN_URL (the relief) needs the Copernicus WorldDEM-30 licence’s liability sentence (Art. 6(c)) in the app’s legal text first (docs/maps.md § Relief)');
	}
	if (channels && !ARCHIVE.test(channels)) problems.push('PUBLIC_CHANNELS_URL must be empty or /tiles/<name>.pmtiles');
	// The channels are routed from the same Copernicus DEM: adapted data drawn in the browser, so the same sentence first.
	if (channels && !hasText(REQUIRED_TEXT.terrain)) {
		problems.push('PUBLIC_CHANNELS_URL (the DEM rivers, derived from the Copernicus DEM) needs the Copernicus WorldDEM-30 licence’s liability sentence (Art. 6(c)) in the app’s legal text first (docs/maps.md § Relief)');
	}
	return problems;
}

/** Problems with a reference load's inputs (empty: none). Never echoes an input. */
export function loadProblems(env, hasText = legalTextHas) {
	const problems = [];
	const kind = env.LOAD_KIND ?? '';
	if (!LOADABLE.includes(kind)) {
		problems.push(`the kind must be one of ${LOADABLE.join(', ')}: the others are blocked by their licences (docs/maps.md § Sources)`);
		return problems;
	}
	if (!new RegExp(`^reference/${kind}/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$`).test(env.LOAD_KEY ?? '') || (env.LOAD_KEY ?? '').includes('..')) {
		problems.push(`the key must be reference/${kind}/<file> in the reference bucket`);
	}
	if (!/^[0-9a-f]{64}$/.test(env.LOAD_SHA256 ?? '')) problems.push('sha256 must be the file’s SHA-256 (sha256sum), 64 lowercase hex digits');
	if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,49}$/.test(env.LOAD_DATASET ?? '') || env.LOAD_DATASET === 'synthetic') {
		problems.push('the dataset must be a label of 1–50 letters, digits, spaces, dots, dashes or underscores, not "synthetic"');
	}
	if (Object.hasOwn(DATASETS, kind) && !DATASETS[kind].includes(env.LOAD_DATASET ?? '')) {
		problems.push(`${kind} loads only the datasets whose licence is recorded: ${DATASETS[kind].join(', ')} (docs/maps.md § Sources)`);
	}
	const source = env.LOAD_SOURCE ?? '';
	if (source.length > 500 || /[\u0000-\u001f]/.test(source)) problems.push('the source is at most 500 characters on one line');
	if (Object.hasOwn(DATASETS, kind) && source.trim()) problems.push(`${kind} takes no source: the dataset's source and credit are the ones recorded with its licence`);
	if (kind === 'rivers' && !source.trim()) problems.push('rivers need a source: the attribution stored on every reach');
	if (kind === 'dws' && (!source.trim() || source.length > 200)) problems.push('dws needs a source of 1 to 200 characters: the record’s reference, stored on every row');
	// This run's log is public and a station code points at the client's catchment: the key and label must not carry one.
	if (kind === 'dws' && /[A-Z][0-9][A-Z][0-9]{3}/i.test(`${env.LOAD_KEY ?? ''} ${env.LOAD_DATASET ?? ''} ${env.LOAD_ORIGINALS ?? ''} ${env.LOAD_UPSTREAM_VERSION ?? ''} ${env.LOAD_ORIGINALS_MANIFEST ?? ''}`)) {
		problems.push('name the dws key, dataset, originals, originals_manifest and upstream_version without a station code (this log is public): the station comes from the file, or the station input');
	}
	// A table load's provenance (reference_load's originals and upstream_version, migration 248), both optional.
	// The same shapes as backend/src/geo/referenceOrigin.ts tableOriginalsProblem and upstreamVersionProblem
	// (referenceLoad.test.ts holds the two together); the Lambda checks them again.
	const originals = env.LOAD_ORIGINALS ?? '';
	const upstreamVersion = env.LOAD_UPSTREAM_VERSION ?? '';
	if (kind === 'tiles' && (originals || upstreamVersion)) {
		problems.push('tiles takes no originals or upstream_version: the provenance file carries the archive’s own');
	} else {
		if (originals && (originals.length > 200 || originals.includes('..') || !new RegExp(`^originals/${kind}/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,99}/){0,4}$`).test(originals))) {
			problems.push(`originals must be originals/${kind}/ or a folder under it, ending in a slash, at most 200 characters`);
		}
		if (upstreamVersion && !/^[\x21-\x7e](?:[\x20-\x7e]{0,98}[\x21-\x7e])?$/.test(upstreamVersion)) {
			problems.push('upstream_version must be 1 to 100 printable ASCII characters on one line, with no space at either end');
		}
	}
	// The originals manifest bin/upload-originals.sh wrote (backend/src/geo/referenceOrigin.ts parseTableOriginals): a second
	// file under reference/<kind>/ the load reads, so it is named with its SHA-256 or not at all, and never for tiles.
	const manifest = env.LOAD_ORIGINALS_MANIFEST ?? '';
	const manifestSha256 = env.LOAD_ORIGINALS_MANIFEST_SHA256 ?? '';
	if (kind === 'tiles' && (manifest || manifestSha256)) {
		problems.push('tiles takes no originals_manifest: the provenance file lists the archive’s own originals');
	} else if (Boolean(manifest) !== Boolean(manifestSha256)) {
		problems.push('originals_manifest and originals_manifest_sha256 are given together or not at all');
	} else if (manifest) {
		if (!new RegExp(`^reference/${kind}/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$`).test(manifest) || manifest.includes('..')) {
			problems.push(`originals_manifest must be reference/${kind}/<file>, the manifest bin/upload-originals.sh wrote`);
		} else if (manifest === (env.LOAD_KEY ?? '')) {
			problems.push('originals_manifest must be another file than the one being loaded');
		}
		if (!/^[0-9a-f]{64}$/.test(manifestSha256)) problems.push('originals_manifest_sha256 must be the manifest’s SHA-256 (sha256sum), 64 lowercase hex digits');
	}
	const named = `${env.LOAD_KEY ?? ''} ${env.LOAD_DATASET ?? ''}`;
	const listedApan = kind === 'evaporation' && APAN_DATASETS.includes(env.LOAD_DATASET ?? '');
	if (listedApan && source.trim()) problems.push('this A-pan dataset takes no source: its source and credit are the ones recorded with its licence');
	if (kind === 'evaporation' && SPAN_EVAPORATION.test(named)) {
		problems.push('an S-pan (Symons pan) evaporation grid does not load in production: only a reference-ET grid (dPET) or the A-pan grid whose licence is recorded (docs/maps.md § Sources)');
	}
	if (kind === 'evaporation' && (PENPAN_EVAPORATION.test(named) || (!listedApan && BLOCKED_EVAPORATION.test(named)))) {
		problems.push(
			`an A-pan evaporation grid (the modelled Class-A pan, PenPan) is blocked in production until its validation against DWS Class-A pans and the hydrologist’s sign-off (docs/data-sources.md § penpan-apan): only a reference-ET grid (dPET) loads, or an A-pan grid whose licence is recorded, as dataset ${APAN_DATASETS.join(', ')}`
		);
	}
	const station = env.LOAD_STATION ?? '';
	if (station && kind !== 'dws') problems.push('station is for the dws kind only');
	else if (station && !/^[A-Z][0-9]H[0-9]{3}$/.test(station)) problems.push('station must be a DWS river gauge code (an H code, e.g. A2H012)');
	const order = env.LOAD_MIN_ORDER ?? '1';
	if (!/^([1-9]|1[0-5])$/.test(order)) problems.push('min_order is a Strahler order, 1 to 15');
	if (kind === 'rivers' && !hasText(REQUIRED_TEXT.rivers)) {
		problems.push('rivers need HydroSHEDS’ Exhibit B statement in the app’s legal text first (docs/maps.md § Sources, the HydroRIVERS row)');
	}
	if (kind === 'rivers' && !hasText(REQUIRED_TEXT.riversTerms)) {
		problems.push('rivers need the Terms’ clause on map data licensed to us (§9: no stand-alone redistribution, no reverse engineering) first (the HydroSHEDS licence, § 2.1.2; docs/legal-status.md)');
	}
	return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const mode = process.argv[2];
	const problems = mode === 'frontend' ? frontendProblems(process.env) : mode === 'load' ? loadProblems(process.env) : ['usage: map-data-gates.mjs frontend | load'];
	for (const p of problems) console.error(`::error::${p}`);
	if (problems.length) process.exit(1);
	console.log(mode === 'frontend' ? 'Map variables OK.' : 'Load inputs OK.');
}
