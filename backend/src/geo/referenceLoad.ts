// Production loads of the map's reference datasets (docs/deployment.md §
// Reference datasets; docs/maps.md § Sources). Locally the operator runs
// `pnpm import:<kind>` against the dev database as the schema owner; the
// production database sits in a private VPC, so there the same parsers and the
// same replace-a-dataset writes run inside the migrate Lambda
// (lambda-migrate.ts), which already holds the owner's credentials. The
// operator uploads one prepared file to the private reference bucket
// (infra/map_data.tf) and runs .github/workflows/load-reference.yml (the
// `production` environment, OIDC), which invokes the Lambda with
// `{ load: { kind, key, sha256, dataset, source?, minOrder?, station?,
// originals?, upstreamVersion?, originalsManifest?, originalsManifestSha256? } }`.
// The last two name a second file under reference/<kind>/, the originals
// manifest (readTableOriginals): read and checked against its approved hash
// before the replace, its files recorded with the dataset.
//
// Only kinds whose licence docs/maps.md § Sources marks allowed load
// (decision D-B in #326); the rest are refused here, by name, with the
// decision that would unblock them. A kind whose datasets have licences of
// their own (MAP grids: each surface is its owner's) is allowed dataset by
// dataset: the load must name one of its listed labels, an allowed one, and
// is stored with the source lines recorded here, never the file's. The
// evaporation kind is allowed for any reference-ET grid (dPET), and for an
// A-pan grid only under a label listed for that grid kind in its
// `kindDatasets` (the WRC Atlas's), stored the same way; every other A-pan
// grid, PenPan's included, is refused. referenceLoad.test.ts checks this table against the Sources table, so the
// two can't drift.
//
// What a load trusts: the object must hash to the SHA-256 the operator gave
// (the file they prepared, not whatever sits under that key), stay under a
// size cap, and parse as its kind's file. Nothing here prints the file's
// contents: the caller gets counts, and a failure's code; the skipped
// features' reasons go to CloudWatch only (the deploy log is public).
//
// One kind is not a map dataset: `dws`, a DWS verified daily flow table for
// one river gauge, written into the gauge record store (247; issue #618 step
// 6b) by the same reader and gauge_record_write calls `pnpm import:dws` makes
// locally (feeds/gaugeRecordImport.ts), as source dws-request and origin dws.
// Its dataset label names that file's load in reference_load; the rows merge
// with the station's other windows rather than replacing a dataset.
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type pg from 'pg';
import { DWS_RIVER_GAUGE } from '../feeds/config.js';
import { type Plan, planImport, stationOf, writeGaugeRecordPlan } from '../feeds/gaugeRecordImport.js';
import { croplandFromJson, jsonDatasetMeta, replaceCroplandDataset } from './croplandGrid.js';
import { ATLAS_APAN, atlasApanMethodFor, DPET, evaporationFromJson, evaporationMethodFor, hasPeriod, replaceEvaporationDataset, type EvaporationDatasetMeta } from './evaporationGrid.js';
import { replaceRivers, riverRecords } from './loadRivers.js';
import { GEONAMES_SOURCE } from './gazetteer.js';
import { placeRecords, placesSummary, replacePlaces } from './loadGazetteer.js';
import { LYNCH_MAP, rainMapFromJson, replaceRainMapDataset, WAAS_MAP } from './rainMap.js';
import {
	MAX_ORIGINALS_MANIFEST_BYTES,
	parseTableOriginals,
	parseTileProvenance,
	recordReferenceOrigin,
	recordTileProvenance,
	referenceLoadOf,
	tableOriginalsProblem,
	TILE_ARCHIVES,
	upstreamVersionProblem,
	type OriginalFile,
	type ReferenceLoadRecord,
	type ReferenceOrigin
} from './referenceOrigin.js';
import { replaceWaterbodies, WATERBODIES_SOURCE, waterbodyRecords } from '../dams/observed/loadWaterbodies.js';
import { donorsFromJson, GR4J_DONORS, replaceDonorDataset } from './gr4jDonors.js';
import { QUATERNARY_SOURCE, quaternaryRecords, replaceDataset as replaceQuaternaries } from './loadQuaternaries.js';
import { QUATERNARY_EVAPORATION_SOURCE, quaternaryEvaporationRecords, replaceQuaternaryEvaporation } from './loadQuaternaryEvaporation.js';
import { replaceSoilDataset, soilFromJson, soilMethodFor, SOILS } from './soilGrid.js';

/** One dataset of a kind allowed dataset by dataset: its own Sources row, and what a load stores with it. */
export type ReferenceDataset = {
	/** The docs/maps.md § Sources row that decides it (its Dataset cell starts with this). */
	sourcesRow: string;
} & ({ status: 'allowed'; source: string; version: string; attribution: string } | { status: 'blocked'; why: string });

/** One kind of reference dataset, and whether production may load it. */
export type ReferenceKind = {
	/** The docs/maps.md § Sources rows that decide it (their Dataset cell starts with one of these). */
	sourcesRows: readonly string[];
} & (
	| {
			status: 'allowed';
			file: RegExp;
			what: string;
			/** A smaller cap than MAX_OBJECT_BYTES / MAX_TEXT_BYTES, for a kind whose real file is far smaller (a bigger one is a wrong file). */
			limits?: { object: number; text: number };
			/** The labels a load may name, each with its own licence status (every other label is refused); absent: any label. */
			datasets?: Readonly<Record<string, ReferenceDataset>>;
			/** Evaporation: per grid kind (A-pan), the labels a load of that kind may name, each with its own licence status (every other A-pan grid is refused; a reference-ET grid takes any label not listed here). */
			kindDatasets?: Readonly<Partial<Record<'apan', Readonly<Record<string, ReferenceDataset>>>>>;
	  }
	| { status: 'blocked'; why: string }
);

export const REFERENCE_KINDS = {
	'land-cover': {
		status: 'allowed',
		sourcesRows: ['ESA WorldCover'],
		file: /\.json(\.gz)?$/,
		what: 'the pre-summarised grid `pnpm import:land-cover … --out <file>` writes'
	},
	evaporation: {
		status: 'allowed',
		sourcesRows: ['dPET'],
		file: /\.json(\.gz)?$/,
		what: 'the grid of monthly means `pnpm import:evaporation … --out <file>` writes',
		// South Africa at dPET's 0.1° is about 23 000 cells, 2–3 MB of JSON; all
		// of Africa about 540 000 cells, near 50 MB. The WRC Atlas's A-pan grid
		// loads whole, for the country (the operator, 2026-11-08):
		// at 1′ every cell of the South Africa box (16–33.2° E, 35.2–22° S) is
		// 817 344 cells, measured 2026-11-08 through `import:evaporation
		// --apan-asc --out` at 74 MB of JSON, 24 MB gzipped with noisy values;
		// the land alone (South Africa, Lesotho, Eswatini) is about half that.
		// So the unzipped cap is 128 MiB, the object cap stays 32 MiB; past
		// those it is not one country's grid.
		limits: { object: 32 * 1024 * 1024, text: 128 * 1024 * 1024 },
		// A-pan grids by label: the WRC Atlas's A-pan equivalent (modelled, not measured pans), by the operator's
		// decision of 2026-11-08 accepting its licence risk (docs/legal/map-data-licences.md § 3.3e). PenPan's and
		// every other A-pan grid stay refused (docs/data-sources.md § penpan-apan). (An S-pan label was removed on
		// 2026-11-09: the Atlas has no S-pan grids, issue #738.)
		kindDatasets: {
			apan: {
				[ATLAS_APAN.dataset]: {
					status: 'allowed',
					sourcesRow: 'A-pan equivalent reference potential evaporation',
					source: ATLAS_APAN.source,
					version: ATLAS_APAN.version,
					attribution: ATLAS_APAN.attribution
				}
			}
		}
	},
	rivers: {
		status: 'allowed',
		sourcesRows: ['HydroRIVERS'],
		file: /\.(geo)?json(\.gz)?$/,
		what: 'a GeoJSON FeatureCollection of reaches (bin/tiles-dev.sh rivers writes one)'
	},
	gazetteer: {
		status: 'allowed',
		sourcesRows: ['GeoNames'],
		file: /\.txt(\.gz)?$/,
		what: 'a GeoNames country dump of South Africa or its neighbours (ZA.txt, BW.txt, … from download.geonames.org/export/dump/, or several concatenated; gzipped or not)',
		// South Africa's dump is 12 MB of text, its six neighbours' 10 MB together (2026-10-13; 22 MB, 5 MB gzipped, for all seven);
		// all of GeoNames' (allCountries) about 1.6 GB. Past this it is not the region's.
		limits: { object: 64 * 1024 * 1024, text: 128 * 1024 * 1024 }
	},
	// The DWS quaternary outlines with their WR2012 reference values, for the quaternary lookup (152; docs/maps.md §
	// Quaternary dataset). Allowed by the operator's decision of 2026-11-02 on the publishers' published terms, which
	// docs/maps.md § Sources quotes (followups.md, Decision: WR2012's licence terms). Every row is stored with
	// QUATERNARY_SOURCE, or the load's own source, never the file's.
	quaternaries: {
		status: 'allowed',
		sourcesRows: ['Quaternary catchment outlines', 'WR2012 reference values'],
		file: /\.(geo)?json(\.gz)?$/,
		what: 'the GeoJSON `pnpm import:quaternaries <boundaries.geojson> … --values <values.csv> --out <file>` writes (the outlines, each with its values)'
	},
	// WR2012's monthly S-pan and A-pan per quaternary from its WRSM2000 network configurations (310; docs/maps.md §
	// Quaternary evaporation). Allowed by the operator's decision of 2026-11-03, extending the 2026-11-02 WR2012
	// decision to these evaporation values. Every row is stored with QUATERNARY_EVAPORATION_SOURCE, or the load's own.
	'quaternary-evaporation': {
		status: 'allowed',
		sourcesRows: ['WR2012 evaporation'],
		file: /\.csv(\.gz)?$/,
		what: 'the CSV `scripts/wbt-import/wrsm_evaporation.py <network folders> --out <file>` writes (one row per quaternary)',
		// 327 quaternaries in four WMAs is about 80 KB; every quaternary in the country about 500 KB.
		limits: { object: 4 * 1024 * 1024, text: 8 * 1024 * 1024 }
	},
	'dam-register': {
		status: 'blocked',
		sourcesRows: ['List of Registered Dams', 'Google Earth Overlay'],
		why: "the DWS register of dams' licence is unconfirmed (followups.md, Decision: the DWS register of dams' licence)"
	},
	'gauge-stations': {
		status: 'blocked',
		sourcesRows: ['Hydrological station catalogue'],
		why: "the DWS station catalogue's licence is unconfirmed (followups.md, Decision: the DWS station catalogue's licence)"
	},
	// DWS evaporation stations and their daily pan records (274, issue #646 item 6): built and loaded locally
	// (`pnpm import:evaporation-stations`), refused here until DWS's permission, which covers verified daily flow
	// only (2026-10-28), is extended to evaporation station records. To unblock: the Sources row and
	// docs/data-sources.md § dws-evaporation, then status 'allowed' with a file and a loader branch below reading
	// evaporationStationRecords into replaceEvaporationStations (geo/loadEvaporationStations.ts).
	'evaporation-stations': {
		status: 'blocked',
		sourcesRows: ['DWS evaporation station records'],
		why: "DWS's permission covers verified daily flow only, not evaporation station records (followups.md, Decision: DWS evaporation station records)"
	},
	// SANLC's orchard and vine grid (259, issue #604 R5-D): built and loaded locally (`pnpm import:crop-types`), refused
	// here until its terms are recorded. To unblock: the Sources row, then status 'allowed' with a file and a loader
	// branch below reading cropTypesFromJson into replaceCropTypeDataset (geo/cropTypeGrid.ts), from the file `--out` writes.
	'crop-types': {
		status: 'blocked',
		sourcesRows: ['South African National Land Cover (SANLC)'],
		why: "SANLC's terms are not yet recorded (followups.md, Decision: SANLC's licence)"
	},
	// The tile archives' provenance (248): not data, a record of where the archive
	// the tiles bucket serves came from, which tiles-upload.ts --production writes
	// beside the originals it keeps. One label per archive, each decided by its
	// own Sources row; the licence recorded is TILE_ARCHIVES', never the file's.
	tiles: {
		status: 'allowed',
		sourcesRows: Object.values(TILE_ARCHIVES).map((a) => a.sourcesRow),
		file: /\.json$/,
		what: 'the provenance file `tiles-upload.ts --production` writes',
		limits: { object: 64 * 1024, text: 64 * 1024 },
		datasets: Object.fromEntries(
			Object.entries(TILE_ARCHIVES).map(([archive, a]) => [archive, { status: 'allowed', sourcesRow: a.sourcesRow, source: a.what, version: 'the provenance file’s', attribution: a.licence }])
		) as Record<keyof typeof TILE_ARCHIVES, ReferenceDataset>
	},
	// DE Africa Waterbodies polygons, for matching traced dams to their time series (261, issue #604 R5).
	waterbodies: {
		status: 'allowed',
		sourcesRows: ['Digital Earth Africa Waterbodies'],
		file: /\.(geo)?json(\.gz)?$/,
		what: 'a GeoJSON FeatureCollection of waterbody polygons with a `uid` each (the v0.0.3 historical extent clipped to your region with ogr2ogr, docs/maps.md § Waterbodies)',
		// A province's clip is a few MB; the continent's ~700 000 polygons about 900 MB as gpkg. Past this it is not one region's.
		limits: { object: 64 * 1024 * 1024, text: 128 * 1024 * 1024 }
	},
	'map-grid': {
		status: 'allowed',
		sourcesRows: ['Mean annual rainfall surface for the Southwestern Cape', 'Lynch (2004) mean annual precipitation'],
		file: /\.json(\.gz)?$/,
		what: 'the cut grid `pnpm import:map-grid <grid.asc> … --bbox w,s,e,n --out <file>` writes',
		// Dataset by dataset: each MAP surface's terms are its own owner's (docs/maps.md § MAP grid, Licences).
		datasets: {
			[WAAS_MAP.dataset]: {
				status: 'allowed',
				sourcesRow: 'Mean annual rainfall surface for the Southwestern Cape',
				source: WAAS_MAP.source,
				version: WAAS_MAP.version,
				attribution: WAAS_MAP.attribution
			},
			// The operator's decision of 2026-11-08 accepting the licence risk (docs/legal/map-data-licences.md § 3.3e).
			[LYNCH_MAP.dataset]: {
				status: 'allowed',
				sourcesRow: 'Lynch (2004) mean annual precipitation',
				source: LYNCH_MAP.source,
				version: LYNCH_MAP.version,
				attribution: LYNCH_MAP.attribution
			}
		}
	},
	// DWS verified daily flow for one river gauge, into the gauge record store
	// (247), allowed since the client's hydrologist obtained DWS's permission to
	// store it (2026-10-28, #618 step 6a; docs/data-sources.md § dws-flow). One
	// file per station and window (HyData.aspx gives up to 20 years a request).
	dws: {
		status: 'allowed',
		sourcesRows: ['DWS verified daily flow'],
		file: /\.(txt|html?|aspx)(\.gz)?$/,
		what: 'one river gauge’s DWS daily flow table: a HyData.aspx page saved from the website, or DWS’s text reply (.txt, .html, .htm or .aspx, gzipped or not)',
		// 20 years of days is about 7 300 rows, under 1 MB as a saved page. Far past that it is not one station's table.
		limits: { object: 8 * 1024 * 1024, text: 16 * 1024 * 1024 }
	},
	// The soil water capacity grid the regional GR4J prior reads (268, issue #622 step 2): SoilGrids 2.0's water
	// retention and iSDAsoil's depth to bedrock, both CC BY 4.0, combined by ingest/soils.py into PAWC per cell.
	soils: {
		status: 'allowed',
		sourcesRows: ['SoilGrids 2.0', 'iSDAsoil'],
		file: /\.json(\.gz)?$/,
		what: 'the soil water capacity grid `ingest/soils.py` writes',
		// Region D1 at 0.05° is 341 000 cells, about 12 MB of JSON. Far past that it is not the region's grid.
		limits: { object: 32 * 1024 * 1024, text: 64 * 1024 * 1024 }
	},
	// The calibrated donor basins the regional GR4J prior is built from (269, issue #622 step 3): GRDC-Caravan's
	// flow and HydroATLAS's attributes, both CC BY 4.0, fitted by fit-donors.ts on our own forcing. No flow is in the file.
	'gr4j-donors': {
		status: 'allowed',
		sourcesRows: ['GRDC-Caravan', 'HydroATLAS'],
		file: /\.json(\.gz)?$/,
		what: 'the donor file `pnpm fit-donors … --out <file>` writes',
		// Region D1 has under 500 Caravan basins, about 300 bytes of JSON each. Past this it is not one region's set.
		limits: { object: 4 * 1024 * 1024, text: 8 * 1024 * 1024 }
	}
} as const satisfies Record<string, ReferenceKind>;

export type ReferenceKindName = keyof typeof REFERENCE_KINDS;
type AllowedKind = { [K in ReferenceKindName]: (typeof REFERENCE_KINDS)[K]['status'] extends 'allowed' ? K : never }[ReferenceKindName];

/**
 * The largest object a load downloads (what the operator uploaded, compressed
 * or not), and the largest text it parses after gunzip. Sized to the migrate
 * Lambda's memory (migrate_memory_mb, at least 3008 MB, with a 2.5 GB heap):
 * parsing 200 MB of text peaked at 1.8 GB resident for either kind (measured
 * 2026-10-02 on synthetic files: 475 000 river reaches, 6.9 million cells),
 * and a country's real files are well under it (deployment.md § Reference
 * datasets). A bigger file is refused here, with a reason, rather than killed
 * by the runtime out of memory with none.
 */
export const MAX_OBJECT_BYTES = 200 * 1024 * 1024;
export const MAX_TEXT_BYTES = 200 * 1024 * 1024;

export interface LoadRequest {
	kind: AllowedKind;
	/** The object's key in the reference bucket: reference/<kind>/<file>. */
	key: string;
	/** SHA-256 (hex) of the object as uploaded; the load refuses any other bytes. */
	sha256: string;
	/** The dataset label it loads as (a load replaces that dataset). */
	dataset: string;
	/** Rivers: the source and attribution stored on every reach that has none of its own (HydroRIVERS has none). Land cover, evaporation, soils and GR4J donors: overrides the file’s own. Gazetteer: the credit stored on every place (GeoNames' attribution when null). MAP grid: always null (the dataset's recorded lines are stored). DWS: the record's reference (DWS's reply, or the permission it is held under), stored on every row, required. */
	source: string | null;
	/** Rivers: leave out reaches below this Strahler order. */
	minOrder: number;
	/** DWS: the river gauge, when the file doesn't name exactly one (it must agree with the one the file names); null for every other kind. */
	station: string | null;
	/**
	 * A table load: where its original downloads are kept in the reference
	 * bucket, originals/<kind>/ or a folder under it (recorded in
	 * reference_load.originals; not read or checked to exist, since the migrate
	 * role reads reference/* only). Null: none recorded. Tiles: always null (the
	 * provenance file lists its own).
	 */
	originals: string | null;
	/** A table load: the upstream's version of the data, as the operator read it (reference_load.upstream_version). Null: none recorded. Tiles: always null. */
	upstreamVersion: string | null;
	/**
	 * A table load: the originals manifest bin/upload-originals.sh wrote,
	 * reference/<kind>/<file> (read under the same grant as the file, capped at
	 * 64 KiB, its files recorded in reference_load.originals). Given with its
	 * SHA-256 or not at all. Null: none. Tiles: always null.
	 */
	originalsManifest: string | null;
	/** SHA-256 (hex) of the originals manifest as uploaded; the load refuses any other bytes. Null exactly when originalsManifest is. */
	originalsManifestSha256: string | null;
}

export type LoadErrorCode = 'refused' | 'not_found' | 'too_large' | 'checksum_mismatch' | 'unreadable' | 'empty' | 'load_failed';

/** A failed load. `message` may name the file's problems and goes to CloudWatch; `publicReason` is fixed text, safe for the public log. */
export class LoadError extends Error {
	constructor(
		message: string,
		readonly code: LoadErrorCode,
		readonly publicReason: string | null = null
	) {
		super(message);
		this.name = 'LoadError';
	}
}

const refused = (reason: string) => new LoadError(reason, 'refused', reason);

/** The `load` part of the migrate Lambda's event, checked. Refusals are LoadErrors with fixed text (never the input). */
export function parseLoadRequest(raw: unknown): LoadRequest {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw refused('the load is not an object');
	const r = raw as Record<string, unknown>;
	const kind = r.kind;
	if (typeof kind !== 'string' || !Object.hasOwn(REFERENCE_KINDS, kind)) {
		throw refused(`kind must be one of ${Object.keys(REFERENCE_KINDS).join(', ')}`);
	}
	const spec: ReferenceKind = REFERENCE_KINDS[kind as ReferenceKindName];
	if (spec.status === 'blocked') throw refused(`${kind} is blocked in production: ${spec.why}; docs/maps.md § Sources`);
	const key = r.key;
	const keyShape = new RegExp(`^reference/${kind}/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$`);
	if (typeof key !== 'string' || !keyShape.test(key) || key.includes('..') || !spec.file.test(key)) {
		throw refused(`key must be reference/${kind}/<file> naming ${spec.what}`);
	}
	const sha256 = r.sha256;
	if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw refused('sha256 must be the file’s SHA-256, 64 lowercase hex digits');
	const dataset = r.dataset;
	if (typeof dataset !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,49}$/.test(dataset)) {
		throw refused('dataset must be a label of 1–50 letters, digits, spaces, dots, dashes or underscores');
	}
	if (dataset === 'synthetic') throw refused('"synthetic" is the committed fixtures’ label; pick another');
	const source = r.source === undefined || r.source === null || r.source === '' ? null : r.source;
	if (source !== null && (typeof source !== 'string' || source.length > 500 || /[\u0000-\u001f]/.test(source))) {
		throw refused('source is at most 500 characters on one line');
	}
	if (spec.datasets) {
		const listed = Object.entries(spec.datasets);
		const allowed = listed.filter(([, d]) => d.status === 'allowed').map(([label]) => label);
		const named = Object.hasOwn(spec.datasets, dataset) ? spec.datasets[dataset]! : null;
		// Fixed text: the label is echoed only once it is one of the table's own.
		if (!named) throw refused(`${kind} loads only the datasets whose licence is recorded: ${allowed.join(', ')} (docs/maps.md § Sources)`);
		if (named.status === 'blocked') throw refused(`${kind} dataset ${dataset} is blocked in production: ${named.why}; docs/maps.md § Sources`);
		if (source !== null) throw refused(`${kind} takes no source: the dataset's source and credit are the ones recorded with its licence`);
	}
	// An A-pan label (evaporation): its recorded lines are stored, so no source of the load's own.
	const kindNamed = gridKindDataset(spec, dataset);
	if (kindNamed) {
		const named = kindNamed.named;
		if (named.status === 'blocked') throw refused(`${kind} dataset ${dataset} is blocked in production: ${named.why}; docs/maps.md § Sources`);
		if (source !== null) throw refused(`${kind} dataset ${dataset} takes no source: its source and credit are the ones recorded with its licence`);
	}
	if (kind === 'rivers' && source === null) throw refused('rivers need a source: the attribution stored on every reach');
	if (kind === 'dws' && (source === null || !source.trim() || source.length > 200)) {
		throw refused('dws needs a source of 1 to 200 characters: the record’s reference (DWS’s reply, or the permission it is held under), stored on every row');
	}
	const minOrder = r.minOrder === undefined || r.minOrder === null ? 1 : r.minOrder;
	if (!Number.isInteger(minOrder) || (minOrder as number) < 1 || (minOrder as number) > 15) throw refused('minOrder is a Strahler order, 1 to 15');
	const station = r.station === undefined || r.station === null || r.station === '' ? null : r.station;
	if (station !== null && kind !== 'dws') throw refused('station is for the dws kind only');
	if (station !== null && (typeof station !== 'string' || !DWS_RIVER_GAUGE.test(station))) throw refused('station must be a DWS river gauge code (an H code, e.g. A2H012)');
	// A table load's provenance (248's columns; referenceOrigin.ts). The workflow's check job tested the same shapes; this is the boundary that counts.
	const originals = r.originals === undefined || r.originals === null || r.originals === '' ? null : r.originals;
	const upstreamVersion = r.upstreamVersion === undefined || r.upstreamVersion === null || r.upstreamVersion === '' ? null : r.upstreamVersion;
	if (kind === 'tiles' && (originals !== null || upstreamVersion !== null)) {
		throw refused('tiles takes no originals or upstreamVersion: the provenance file carries the archive’s own');
	}
	if (originals !== null) {
		const problem = tableOriginalsProblem(kind, originals);
		if (problem) throw refused(problem);
	}
	if (upstreamVersion !== null) {
		const problem = upstreamVersionProblem(upstreamVersion);
		if (problem) throw refused(problem);
	}
	// The originals manifest (referenceOrigin.ts parseTableOriginals): a second approved read of reference/<kind>/, named with its hash or not at all.
	const blank = (v: unknown) => v === undefined || v === null || v === '';
	const originalsManifest = blank(r.originalsManifest) ? null : r.originalsManifest;
	const originalsManifestSha256 = blank(r.originalsManifestSha256) ? null : r.originalsManifestSha256;
	if (kind === 'tiles' && (originalsManifest !== null || originalsManifestSha256 !== null)) {
		throw refused('tiles takes no originals manifest: the provenance file lists the archive’s own originals');
	}
	if ((originalsManifest === null) !== (originalsManifestSha256 === null)) {
		throw refused('originalsManifest and originalsManifestSha256 are given together or not at all');
	}
	if (originalsManifest !== null) {
		if (typeof originalsManifest !== 'string' || !keyShape.test(originalsManifest) || originalsManifest.includes('..')) {
			throw refused(`originalsManifest must be reference/${kind}/<file>, the manifest bin/upload-originals.sh wrote`);
		}
		if (originalsManifest === key) throw refused('originalsManifest must be another file than the one being loaded');
		if (typeof originalsManifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(originalsManifestSha256)) {
			throw refused('originalsManifestSha256 must be the manifest’s SHA-256, 64 lowercase hex digits');
		}
	}
	return {
		kind: kind as AllowedKind,
		key,
		sha256,
		dataset,
		source,
		minOrder: minOrder as number,
		station,
		originals: originals as string | null,
		upstreamVersion: upstreamVersion as string | null,
		originalsManifest: originalsManifest as string | null,
		originalsManifestSha256: originalsManifestSha256 as string | null
	};
}

/** The A-pan grid kind a label is listed under (evaporation's kindDatasets), with its entry; null for any other label. */
function gridKindDataset(spec: ReferenceKind, dataset: string): { gridKind: 'apan'; named: ReferenceDataset } | null {
	if (spec.status !== 'allowed' || !spec.kindDatasets) return null;
	for (const gridKind of ['apan'] as const) {
		const table = spec.kindDatasets[gridKind];
		if (table && Object.hasOwn(table, dataset)) return { gridKind, named: table[dataset]! };
	}
	return null;
}

/** Reads one object from the reference bucket: its size first, its bytes only when asked. */
export type ReadObject = (key: string) => Promise<{ contentLength: number; bytes: () => Promise<Uint8Array> } | null>;

/** The caps a kind's file is read under: its own, else the Lambda's. */
export function limitsFor(kind: AllowedKind): { object: number; text: number } {
	const spec: ReferenceKind = REFERENCE_KINDS[kind];
	return (spec.status === 'allowed' && spec.limits) || { object: MAX_OBJECT_BYTES, text: MAX_TEXT_BYTES };
}

/**
 * An originals manifest that readTableOriginals read and checked: its key,
 * the approved SHA-256 its bytes matched, and the files it lists. Only
 * readTableOriginals makes one (the class is not exported, its type is), and
 * loadReferenceText takes it as an argument, so the files a load records
 * are the ones checked for that very request.
 */
class CheckedOriginals {
	constructor(
		readonly manifestKey: string,
		readonly manifestSha256: string,
		readonly files: readonly OriginalFile[]
	) {}
}
export type VerifiedOriginals = CheckedOriginals;

/**
 * The files `req`'s originals manifest lists, or null when it names none:
 * the manifest present, at most 64 KiB, the bytes the approver's hash names,
 * and well-formed for the load's own kind (parseTableOriginals); with an
 * originals folder too, every file under that folder. Reads reference/<kind>/
 * only: the originals themselves are never read (the migrate role can't), so
 * the hashes are what the operator recorded at upload. Public reasons are
 * fixed text.
 */
export async function readTableOriginals(req: LoadRequest, read: ReadObject): Promise<VerifiedOriginals | null> {
	const key = req.originalsManifest;
	if (!key) return null;
	// parseLoadRequest refuses these; a request built any other way meets the same refusal here.
	if (req.kind === 'tiles') throw refused('tiles takes no originals manifest: the provenance file lists the archive’s own originals');
	if (!req.originalsManifestSha256) throw refused('originalsManifest and originalsManifestSha256 are given together or not at all');
	const tooBig = (n: number) => new LoadError(`${key}: the originals manifest is ${n} bytes`, 'too_large', 'the originals manifest is over 64 KiB');
	const obj = await read(key);
	if (!obj) throw new LoadError(`no object at ${key}`, 'not_found', 'no originals manifest at that key in the reference bucket');
	if (obj.contentLength > MAX_ORIGINALS_MANIFEST_BYTES) throw tooBig(obj.contentLength);
	const bytes = await obj.bytes();
	if (bytes.byteLength > MAX_ORIGINALS_MANIFEST_BYTES) throw tooBig(bytes.byteLength);
	const hash = createHash('sha256').update(bytes).digest('hex');
	if (hash !== req.originalsManifestSha256) {
		throw new LoadError(`${key} hashes to ${hash}, not ${req.originalsManifestSha256}`, 'checksum_mismatch', 'the originals manifest’s SHA-256 is not the one given');
	}
	let doc: unknown;
	try {
		doc = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
	} catch {
		throw new LoadError(`${key} is not JSON`, 'unreadable', 'the originals manifest is not JSON');
	}
	// parseTableOriginals' problems are fixed text, never the file's.
	const got = parseTableOriginals(req.kind, doc);
	if (typeof got === 'string') throw new LoadError(`${key}: ${got}`, 'unreadable', `the file is not an originals manifest: ${got}`);
	const folder = req.originals;
	if (folder && got.some((f) => !f.key.startsWith(folder))) {
		throw new LoadError(`${key}: a file outside ${folder}`, 'refused', 'the originals manifest lists a file outside the originals folder given');
	}
	return new CheckedOriginals(key, req.originalsManifestSha256, got);
}

/**
 * The object's text: present, under the caps, the bytes the operator hashed,
 * gunzipped when it is .gz. It does not read the originals manifest: a load
 * that names one calls readTableOriginals first (lambda-migrate.ts
 * loadReference), so a bad manifest stops the load before this file is
 * downloaded, and hands what that returned to loadReferenceText.
 */
export async function readReferenceText(req: LoadRequest, read: ReadObject, limits = limitsFor(req.kind)): Promise<string> {
	const mib = (n: number) => `${Math.round(n / 1024 / 1024)} MiB`;
	const tooBig = (what: string, n: number) => new LoadError(`${req.key}: ${what} is ${n} bytes`, 'too_large', `the file is over ${mib(what === 'text' ? limits.text : limits.object)}${what === 'text' ? ' unzipped' : ''}`);
	const obj = await read(req.key);
	if (!obj) throw new LoadError(`no object at ${req.key}`, 'not_found', 'no object at that key in the reference bucket');
	if (obj.contentLength > limits.object) throw tooBig('object', obj.contentLength);
	const bytes = await obj.bytes();
	if (bytes.byteLength > limits.object) throw tooBig('object', bytes.byteLength);
	const hash = createHash('sha256').update(bytes).digest('hex');
	if (hash !== req.sha256) throw new LoadError(`${req.key} hashes to ${hash}, not ${req.sha256}`, 'checksum_mismatch', 'the file’s SHA-256 is not the one given');
	let text: Buffer;
	if (req.key.endsWith('.gz')) {
		try {
			text = gunzipSync(bytes, { maxOutputLength: limits.text });
		} catch (e) {
			if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooBig('text', limits.text + 1);
			throw new LoadError(`${req.key}: ${(e as Error).message}`, 'unreadable', 'the file is not gzip');
		}
	} else text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (text.byteLength > limits.text) throw tooBig('text', text.byteLength);
	return text.toString('utf8');
}

export interface LoadResult {
	kind: AllowedKind;
	dataset: string;
	/** Rows written (reaches, cells with cropland, evaporation cells, places, MAP grid cells, soil cells, donors or quaternaries). */
	written: number;
	/** Features or cells the file had that the load couldn't take (their reasons are in CloudWatch). */
	skipped: number;
	/** Rivers: reaches below minOrder, left out on purpose. */
	belowOrder: number;
	/**
	 * The file the dataset was loaded from before this load replaced it (its
	 * key, SHA-256 and when), or null: a new dataset, or one a local import
	 * wrote. The bucket keeps old versions for a year, so this is the one to
	 * restore to undo the load (deployment.md § Reference datasets).
	 */
	replaced: ReferenceLoadRecord | null;
	/** How many original files the load's approved manifest listed and the dataset's record now holds; absent when the load named no manifest. A count only: never a key. */
	originalFiles?: number;
}

/**
 * Parse `text` as `req.kind`'s file and replace `req.dataset` with it, as the
 * schema owner on `client` (each replace is one transaction). `log` gets the
 * skipped features' reasons (CloudWatch). `originals` is what
 * readTableOriginals returned for this request: a request that names an
 * originals manifest is refused, with no query made, unless it is that
 * manifest, checked against that hash; so is one handed files it never named.
 */
export async function loadReferenceText(
	client: pg.ClientBase,
	req: LoadRequest,
	text: string,
	log: (line: string) => void = () => {},
	originals: VerifiedOriginals | null = null
): Promise<LoadResult> {
	const unchecked = (detail: string) => new LoadError(detail, 'load_failed', 'the originals manifest was not checked; nothing was loaded');
	if (req.originalsManifest) {
		if (!(originals instanceof CheckedOriginals)) throw unchecked(`${req.originalsManifest} was not read and checked before the load`);
		if (originals.manifestKey !== req.originalsManifest || originals.manifestSha256 !== req.originalsManifestSha256) {
			throw unchecked(`${req.originalsManifest} was not the manifest read and checked (${originals.manifestKey})`);
		}
	} else if (originals) throw unchecked(`original files from ${originals.manifestKey} for a load that names no manifest`);
	const originalFiles = originals ? [...originals.files] : null;
	const result = await replaceFromText(client, req, text, originalFiles, log);
	if (!originalFiles) return result;
	log(`originals: ${originalFiles.length} file(s) recorded from ${req.originalsManifest} (SHA-256 ${req.originalsManifestSha256})`);
	return { ...result, originalFiles: originalFiles.length };
}

async function replaceFromText(client: pg.ClientBase, req: LoadRequest, text: string, originalFiles: OriginalFile[] | null, log: (line: string) => void): Promise<LoadResult> {
	const name = req.key.split('/').pop()!;
	// Recorded with the data, in the replace's transaction (referenceOrigin.ts).
	const origin: ReferenceOrigin = { key: req.key, sha256: req.sha256, upstreamVersion: req.upstreamVersion, originalsPrefix: req.originals, originalFiles };
	// Read before the replace: load-reference.yml's concurrency group runs one load at a time.
	const replaced = await referenceLoadOf(client, req.kind, req.dataset);
	let doc: unknown;
	if (req.kind === 'tiles') {
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		// parseTileProvenance's problems are fixed text, never the file's.
		const got = parseTileProvenance(doc);
		if (typeof got === 'string') throw new LoadError(`${req.key}: ${got}`, 'unreadable', `the file is not a tile provenance file: ${got}`);
		if (got.archive !== req.dataset) throw refused('the provenance file is for another archive than the dataset named');
		try {
			await recordTileProvenance(client, got);
		} catch (e) {
			throw new LoadError(`recording ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
		log(`tiles: ${got.archive} recorded: SHA-256 ${got.sha256}, ${got.bytes} bytes, version ${got.upstream.version ?? 'unknown'}, ${got.originals.length} original(s)`);
		return { kind: req.kind, dataset: req.dataset, written: 1, skipped: 0, belowOrder: 0, replaced };
	}
	if (req.kind === 'land-cover') {
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		const got = croplandFromJson(doc);
		if (typeof got === 'string') throw new LoadError(`${req.key}: ${got}`, 'unreadable', 'the file is not a land-cover grid (cellDeg and cells)');
		for (const p of got.problems.slice(0, 50)) log(`skipped: ${p}`);
		if (!got.cells.length) throw new LoadError(`${req.key}: no cells`, 'empty', 'the file has no cell with cropland');
		const meta = jsonDatasetMeta(req.dataset, got, { source: req.source });
		try {
			const written = await replaceCroplandDataset(client, meta, [got.cells], origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'evaporation') {
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		const got = evaporationFromJson(doc);
		if (typeof got === 'string') throw new LoadError(`${req.key}: ${got}`, 'unreadable', 'the file is not an evaporation grid (kind, cellDeg, years and cells)');
		for (const p of got.problems.slice(0, 50)) log(`skipped: ${p}`);
		if (got.problems.length > 50) log(`… and ${got.problems.length - 50} more skipped`);
		// A reference-ET grid (dPET's row) under any label but a listed A-pan one; an A-pan grid only under a label
		// kindDatasets lists for its own kind (the WRC Atlas's), and never a modelled PenPan grid
		// (docs/data-sources.md § penpan-apan).
		const evap: ReferenceKind = REFERENCE_KINDS.evaporation;
		const listed = gridKindDataset(evap, req.dataset);
		const allowedFor = (k: 'apan') => (evap.status === 'allowed' ? Object.keys(evap.kindDatasets?.[k] ?? {}).join(', ') : '');
		const KIND_WORD = { et0: 'reference ET', apan: 'an A-pan grid' } as const;
		if (listed && listed.gridKind !== got.kind) {
			throw refused(`dataset ${req.dataset} is ${KIND_WORD[listed.gridKind]}'s label: this file is ${KIND_WORD[got.kind]}; load it under another label`);
		}
		if (got.kind !== 'et0') {
			if (listed?.named.status !== 'allowed') {
				throw new LoadError(
					`${req.key}: kind ${got.kind}`,
					'refused',
					`only a reference-ET grid (kind "et0", dPET) loads in production, or an A-pan grid under a label whose licence is recorded: ${allowedFor('apan')} (docs/maps.md § Sources)`
				);
			}
			if (got.meta.model) throw new LoadError(`${req.key}: a PenPan model`, 'refused', `a modelled PenPan grid is not ${req.dataset} and is blocked in production (docs/data-sources.md § penpan-apan)`);
		}
		const c = got.climatology;
		if (!c.cells.length) throw new LoadError(`${req.key}: no cells`, 'empty', 'the file has no cell with 12 monthly values');
		const named = listed?.named.status === 'allowed' ? listed.named : null;
		if (named && got.meta.attribution && got.meta.attribution !== named.attribution) log(`the file's own attribution is replaced by the recorded one`);
		let meta: EvaporationDatasetMeta;
		if (named) {
			// An Atlas grid states no period (issue #755): its method says so when the file has none.
			meta = {
				dataset: req.dataset,
				kind: got.kind,
				source: named.source,
				version: named.version,
				attribution: named.attribution,
				method: atlasApanMethodFor(c.cellDeg, c.firstYear, c.lastYear)
			};
		} else {
			// evaporationFromJson lets a file leave its period out only for an A-pan grid, and those load only under a listed label (above).
			if (!hasPeriod(c)) throw new LoadError(`${req.key}: no period`, 'unreadable', 'the file has no "firstYear" ≤ "lastYear"');
			meta = {
				dataset: req.dataset,
				kind: got.kind,
				source: req.source ?? got.meta.source ?? DPET.source,
				version: got.meta.version ?? DPET.version,
				attribution: got.meta.attribution ?? DPET.attribution,
				method: evaporationMethodFor(c.cellDeg, c.firstYear, c.lastYear, got.kind)
			};
		}
		try {
			const written = await replaceEvaporationDataset(client, meta, c, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'map-grid') {
		// parseLoadRequest let only an allowed, listed label through; its recorded lines are what is stored.
		const spec: ReferenceKind = REFERENCE_KINDS['map-grid'];
		const named = spec.status === 'allowed' ? spec.datasets?.[req.dataset] : undefined;
		if (named?.status !== 'allowed') throw refused(`map-grid dataset ${req.dataset} is not allowed`);
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		const got = rainMapFromJson(doc);
		if (typeof got === 'string') throw new LoadError(`${req.key}: ${got}`, 'unreadable', 'the file is not a MAP grid (cellDeg and cells of [lon, lat, mapMm])');
		if (got.meta.attribution && got.meta.attribution !== named.attribution) log(`the file's own attribution is replaced by the recorded one`);
		const meta = { dataset: req.dataset, source: named.source, version: named.version, attribution: named.attribution };
		try {
			const written = await replaceRainMapDataset(client, meta, got.grid, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: 0, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'dws') return loadDws(client, req, text, origin, replaced, log);
	if (req.kind === 'soils') {
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		const got = soilFromJson(doc);
		if (typeof got === 'string') throw new LoadError(`${req.key}: ${got}`, 'unreadable', 'the file is not a soil water capacity grid (kind pawc, cellDeg and cells)');
		for (const p of got.problems.slice(0, 50)) log(`skipped: ${p}`);
		if (got.problems.length > 50) log(`… and ${got.problems.length - 50} more skipped`);
		if (!got.grid.cells.length) throw new LoadError(`${req.key}: no cells`, 'empty', 'the file has no cell with a soil water capacity');
		const meta = {
			dataset: req.dataset,
			source: req.source ?? got.meta.source ?? SOILS.source,
			version: got.meta.version ?? SOILS.version,
			attribution: got.meta.attribution ?? SOILS.attribution,
			method: soilMethodFor(got.grid.cellDeg)
		};
		try {
			const written = await replaceSoilDataset(client, meta, got.grid, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'gr4j-donors') {
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		const got = donorsFromJson(doc);
		if (typeof got === 'string') throw new LoadError(`${req.key}: ${got}`, 'unreadable', 'the file is not a donor file (kind gr4j-donors and donors)');
		const { source, version, method, engineVersion } = got.meta;
		if (!source || !version || !method || !engineVersion) {
			throw new LoadError(`${req.key}: no source, version, method or engineVersion`, 'unreadable', 'the donor file names no source, version, method or engine version (fit-donors.ts writes them)');
		}
		for (const p of got.problems.slice(0, 50)) log(`skipped: ${p}`);
		if (got.problems.length > 50) log(`… and ${got.problems.length - 50} more skipped`);
		if (!got.donors.length) throw new LoadError(`${req.key}: no donors`, 'empty', 'the file has no donor basin');
		// The attribution is the recorded one: the licences decide it, not the file.
		const meta = { dataset: req.dataset, source: req.source ?? source, version, method, engineVersion, attribution: GR4J_DONORS.attribution, looFlow: got.meta.looFlow ?? null };
		try {
			const written = await replaceDonorDataset(client, meta, got.donors, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'gazetteer') {
		// Places of the kinds the search leaves out (roads, schools, …) are dropped quietly, not counted as skipped.
		const got = placeRecords(text, name, req.source ?? GEONAMES_SOURCE);
		for (const p of got.problems.slice(0, 50)) log(`skipped: ${p}`);
		if (got.problems.length > 50) log(`… and ${got.problems.length - 50} more skipped`);
		log(placesSummary(got));
		if (!got.records.length)
			throw new LoadError(`${req.key}: no place to load`, 'empty', 'the file has no place the load can take (a GeoNames dump of South Africa and its neighbours: 19 tab-separated columns)');
		try {
			const written = await replacePlaces(client, req.dataset, got.records, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'quaternaries') {
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		// The recorded credit (or the load's own source) on every row, never the file's: the decision recorded it with the licence.
		const source = req.source ?? QUATERNARY_SOURCE;
		const got = quaternaryRecords(doc, source);
		for (const p of got.problems.slice(0, 50)) log(`skipped: ${p}`);
		if (got.problems.length > 50) log(`… and ${got.problems.length - 50} more skipped`);
		if (!got.records.length) throw new LoadError(`${req.key}: no quaternary to load`, 'empty', 'the file has no quaternary polygon with a code (a GeoJSON FeatureCollection, `code` on each feature)');
		const records = got.records.map((r) => ({ ...r, source }));
		try {
			const written = await replaceQuaternaries(client, req.dataset, records, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'quaternary-evaporation') {
		const got = quaternaryEvaporationRecords(text);
		for (const p of got.problems.slice(0, 50)) log(`refused: ${p}`);
		if (got.problems.length > 50) log(`… and ${got.problems.length - 50} more refused`);
		if (!got.records.length) throw new LoadError(`${req.key}: no quaternary to load`, 'empty', 'the file has no row with a quaternary code and 12 monthly S-pan or A-pan values (wrsm_evaporation.py writes it)');
		try {
			const written = await replaceQuaternaryEvaporation(client, req.dataset, got.records, req.source ?? QUATERNARY_EVAPORATION_SOURCE, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	if (req.kind === 'waterbodies') {
		try {
			doc = JSON.parse(text);
		} catch {
			throw new LoadError(`${req.key} is not JSON`, 'unreadable', 'the file is not JSON');
		}
		const got = waterbodyRecords(doc);
		for (const p of got.problems.slice(0, 50)) log(`skipped: ${p}`);
		if (got.problems.length > 50) log(`… and ${got.problems.length - 50} more skipped`);
		if (!got.records.length) throw new LoadError(`${req.key}: no waterbody to load`, 'empty', 'the file has no waterbody polygon with a uid');
		try {
			const written = await replaceWaterbodies(client, req.dataset, got.records, req.source ?? WATERBODIES_SOURCE, origin);
			return { kind: req.kind, dataset: req.dataset, written, skipped: got.problems.length, belowOrder: 0, replaced };
		} catch (e) {
			throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
		}
	}
	const { records, problems, belowOrder } = riverRecords([{ name, text }], req.source ?? '', req.minOrder);
	for (const p of problems.slice(0, 50)) log(`skipped: ${p}`);
	if (problems.length > 50) log(`… and ${problems.length - 50} more skipped`);
	if (!records.length) throw new LoadError(`${req.key}: no reach to load`, 'empty', 'the file has no reach the load can take');
	try {
		const written = await replaceRivers(client, req.dataset, records, origin);
		return { kind: req.kind, dataset: req.dataset, written, skipped: problems.length, belowOrder, replaced };
	} catch (e) {
		throw new LoadError(`loading ${req.dataset}: ${(e as Error).message}`, 'load_failed');
	}
}

/** The fixed public reason for each way a DWS table can't be read (the CloudWatch line has the detail). */
const DWS_UNREADABLE = 'the file is not a DWS daily flow table (DATE, D AVG F/R, QUAL columns, the flow in m3/s); the reason is in CloudWatch';

/**
 * Load one river gauge's DWS daily flow table (kind dws) into the gauge
 * record store as source dws-request, origin dws, and record the file in
 * reference_load, in one transaction: a file the store refuses writes nothing.
 * Re-loading a file writes the same rows again; the windows of one station
 * merge (gauge_record_write merges spans that overlap or touch).
 */
async function loadDws(
	client: pg.ClientBase,
	req: LoadRequest,
	text: string,
	origin: ReferenceOrigin,
	replaced: ReferenceLoadRecord | null,
	log: (line: string) => void
): Promise<LoadResult> {
	const name = req.key.split('/').pop()!;
	// The station the file names (the text before its table, else its file name), if exactly one.
	let named: string | null = null;
	try {
		named = stationOf(text, name, null);
	} catch {
		named = null;
	}
	if (req.station && named && named !== req.station) {
		throw new LoadError(`${req.key}: the file names ${named}, the load gave ${req.station}`, 'refused', 'the file names another station than the one given');
	}
	const station = req.station ?? named;
	if (!station) throw new LoadError(`${req.key}: no single station named`, 'unreadable', 'the file names no station, or several: give the station');
	let plan: Plan;
	try {
		plan = planImport(text, { file: name, station, from: null, to: null });
	} catch (e) {
		const message = (e as Error).message;
		if (/lists no days/.test(message)) throw new LoadError(`${req.key}: ${message}`, 'empty', 'the file lists no days');
		throw new LoadError(`${req.key}: ${message}`, 'unreadable', DWS_UNREADABLE);
	}
	const from = plan.chunks[0]!.from;
	const to = plan.chunks.at(-1)!.to;
	await client.query('BEGIN');
	let written: number;
	try {
		written = await writeGaugeRecordPlan(client, plan, { origin: 'dws', source: 'dws-request', reference: req.source, fetchedAt: new Date() });
		await recordReferenceOrigin(client, 'dws', req.dataset, origin);
		await client.query('COMMIT');
	} catch (e) {
		await client.query('ROLLBACK').catch(() => {});
		// gauge_record_write's bounds (247): a day after today, a span over 20 years, a flow past 100 000 m3/s, a quality code it can't keep.
		const bounds = (e as { code?: string }).code === '23514';
		throw new LoadError(
			`loading ${req.dataset} (${plan.station}): ${(e as Error).message}`,
			'load_failed',
			bounds ? 'the store refused a row (a day after today, a flow over 100 000 m3/s or a quality code it cannot keep); the reason is in CloudWatch' : null
		);
	}
	log(`dws: ${plan.station} ${from} to ${to}: ${written} day(s) as dws-request (origin dws), ${plan.gaps} of them gaps`);
	return { kind: req.kind, dataset: req.dataset, written, skipped: 0, belowOrder: 0, replaced };
}
