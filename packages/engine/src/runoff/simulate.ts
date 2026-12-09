// Runs a daily RunoffModel over a run's forcing: builds rain and potential
// evaporation, warms the stores up, steps every day and converts mm to m³/day.
import { monthOfEpochDay, toEpochDay, waterYearIndex, type Monthly } from '../calendar';
import { apanDailyMm, hasDailyApanValue } from '../evaporation/apanDaily';
import { et0DailyMm, hasDailyEt0Value, readsEt0Daily } from '../evaporation/et0Daily';
import { arealRainFactors, gr4jPeMonthlyMm, type ArealRain, type PeInput, type ProjectSettings } from '../project';
import { MM_KM2_TO_M3, requireCatchmentAreaKm2 } from './area';
import { gr4j } from './gr4j';
import { GR4J_PARAMS, type Gr4jParams } from './params';
import { GR4J_NO_PET, hasPotentialEvaporation } from './pet';
import type { DayFluxes, NaturalFlowGenerator, NaturalFlowInput, ParamSpec, RunContext, RunoffModel } from './types';
import { locationParamsOf, resolveLocations, type LocationAssignment } from '../calibrate/locations';
import { simulateUnits, unitRainForcing, unitRainSummary } from './unitRain';
import { resolveUnitRain, UNIT_RAIN_SERIES, type ModelInput } from '../project';

/** Daily model drivers (mm/day). */
export interface RunoffForcing {
	rainMm: Float64Array;
	petMm: Float64Array;
}

/** A simulation's daily output. Stores are end-of-day contents, in the model's `stores` order. */
export interface RunoffTrace {
	qMm: Float64Array;
	aetMm: Float64Array;
	exchangeMm: Float64Array;
	stores: Float64Array[];
	storageStartMm: number;
	/** Each store at the start of the first output day (after the warm-up), in the model's `stores` order; they sum to storageStartMm. */
	storesStartMm: number[];
	storageEndMm: number;
	/** saveState's numbers at the start of day `captureAt`, when asked. */
	captured?: number[];
}

/**
 * Days in the calendar month containing an epoch day. Real calendar days, not
 * settings.februaryDays (demand's 28.25): only then does each month's PET
 * total exactly coefficient × A-pan.
 */
function daysInMonth(day: number): number {
	const d = new Date(day * 86_400_000);
	return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
}

/**
 * Rain: the first present of catchment, CHIRPS and forecast rain, no
 * threshold (the threshold was part of the legacy model); a day with none is
 * dry (the run warns how many). PET: the month's PE (`gr4jPeMonthlyMm`: pan
 * coefficient × A-pan, or `settings.pe`'s monthly row, issue #39), spread
 * evenly over the month's days, so a month's PET totals exactly that. Under
 * `pe.kind: 'pan'`, a day the daily A-pan series covers (engine ≥ 0.38.0,
 * issue #45) is pan coefficient × that day's A-pan instead; under `pe.kind:
 * 'monthly'`, a day the daily reference ET series covers (engine ≥ 1.104.0,
 * issue #604 R5-E) is that day's ET₀ as it stands. Negative inputs
 * count as 0. With `settings.arealRain` (engine ≥ 1.13.0, docs/model.md
 * §2.4g) each day's rain is × its water-year month's areal factor; demand
 * and the dams never read this rain.
 */
export function runoffForcing(
	settings: Pick<ProjectSettings, 'apanMm' | 'panCoefficient'> & { pe?: PeInput | null; arealRain?: ArealRain | null },
	ctx: Pick<RunContext, 'startDate' | 'days' | 'aligned'>
): RunoffForcing {
	const { days } = ctx;
	const c = ctx.aligned('rain_catchment_mm');
	const ch = ctx.aligned('rain_chirps_mm');
	const f = ctx.aligned('rain_forecast_mm');
	const rainMm = new Float64Array(days);
	const petMm = new Float64Array(days);
	const d0 = toEpochDay(ctx.startDate);
	const peMm = gr4jPeMonthlyMm(settings);
	// A monthly PE row replaces A-pan for GR4J altogether, the daily series too.
	const apan = settings.pe?.kind === 'monthly' ? null : apanDailyMm(ctx.aligned('evap_apan_mm'));
	// Under a monthly PE row, a daily reference ET record replaces the row's share on the days it covers (engine ≥ 1.104.0).
	const et0 = readsEt0Daily(settings.pe) ? et0DailyMm(ctx.aligned('evap_et0_mm')) : null;
	// The areal rainfall correction (engine ≥ 1.13.0, §2.4g): runoff's rain only.
	const areal = arealRainFactors(settings.arealRain);
	for (let t = 0; t < days; t++) {
		const wy = waterYearIndex(monthOfEpochDay(d0 + t));
		rainMm[t] = Math.max(0, c[t] ?? ch[t] ?? f[t] ?? 0) * (areal ? areal[wy]! : 1);
		const a = apan ? apan[t]! : NaN;
		const e = et0 ? et0[t]! : NaN;
		petMm[t] = a === a ? Math.max(0, (settings.panCoefficient[wy] ?? 0) * a) : e === e ? e : Math.max(0, peMm[wy]! / daysInMonth(d0 + t));
	}
	return { rainMm, petMm };
}

/**
 * Each land unit's potential evaporation under the A-pan per hydro unit
 * (engine ≥ 1.116.0, docs/model.md §2.3b): runoffForcing's PE on the unit's
 * own A-pan row (pan coefficient × its month, spread over the month's days).
 * `shared`, the catchment PE, for a unit with no row of its own or one equal
 * to the catchment row, and for every unit under a monthly PE row, which
 * replaces A-pan for GR4J. `settings` as prepareRun resolved them.
 */
export function unitPetMm(
	settings: Pick<ProjectSettings, 'apanMm' | 'panCoefficient' | 'apanUnits'> & { pe?: PeInput | null },
	ctx: Pick<RunContext, 'startDate' | 'days' | 'aligned'>,
	units: readonly { nodeId: string }[],
	shared: Float64Array
): Float64Array[] {
	const own = settings.apanUnits?.units;
	if (!own || settings.pe?.kind === 'monthly') return units.map(() => shared);
	const byRow = new Map<string, Float64Array>();
	return units.map((u) => {
		const row = own[u.nodeId];
		if (!row || row.every((v, m) => v === settings.apanMm[m])) return shared;
		const key = row.join(',');
		let pet = byRow.get(key);
		if (!pet) {
			pet = runoffForcing({ ...settings, apanMm: row as unknown as Monthly, arealRain: null }, ctx).petMm;
			byRow.set(key, pet);
		}
		return pet;
	});
}

/**
 * Step `model` over the forcing. The stores start at `fill` of capacity, then
 * run `warmupDays` days that cycle the forcing from its first day (day k of
 * the warm-up uses day k mod n, n the forcing's days or `cycleDays` when
 * fewer); only the days after the warm-up are output.
 * With `trace` false only qMm is filled (the calibration fast path).
 */
export function simulateRunoff<P, S>(
	model: RunoffModel<P, S>,
	p: P,
	forcing: RunoffForcing,
	opts: {
		warmupDays: number;
		fill?: number;
		trace?: boolean;
		days?: number;
		/** Start from this saved state (model.saveState's numbers) instead of `fill` and the warm-up (engine ≥ 1.1.0). */
		initial?: readonly number[];
		/** Return the state at the start of this day (0 … days) as `captured`. */
		captureAt?: number;
		/**
		 * Cycle only the first this many days in the warm-up (engine ≥ 1.28.0):
		 * the run's historical days, so a forecast tail after them never
		 * changes the state the run starts from (engine-audit.md K1).
		 */
		cycleDays?: number;
	}
): RunoffTrace {
	// The warm-up cycles the whole forcing; `days` (default all) cuts the output short.
	const len = forcing.rainMm.length;
	const n = Math.min(len, opts.days ?? len);
	const trace = opts.trace ?? true;
	const needsState = opts.initial !== undefined || opts.captureAt !== undefined;
	if (needsState && (!model.saveState || !model.loadState)) throw new Error(`the ${model.id} runoff model can't save its state`);
	const st = opts.initial !== undefined ? model.loadState!(p, opts.initial) : model.init(p, opts.fill);
	const day: DayFluxes = { qMm: 0, aetMm: 0, exchangeMm: 0 };
	const cycle = opts.cycleDays !== undefined && opts.cycleDays > 0 ? Math.min(len, Math.floor(opts.cycleDays)) : len;
	const warm = len > 0 && opts.initial === undefined ? Math.max(0, Math.floor(opts.warmupDays)) : 0;
	for (let k = 0; k < warm; k++) model.step(p, st, forcing.rainMm[k % cycle]!, forcing.petMm[k % cycle]!, day);
	let captured: number[] | undefined;

	const qMm = new Float64Array(n);
	const aetMm = new Float64Array(trace ? n : 0);
	const exchangeMm = new Float64Array(trace ? n : 0);
	const stores = model.stores.map(() => new Float64Array(trace ? n : 0));
	const now = new Float64Array(model.stores.length);
	const storageStartMm = model.storage(st);
	model.readStores(st, now);
	const storesStartMm = Array.from(now);
	for (let t = 0; t < n; t++) {
		if (t === opts.captureAt) captured = model.saveState!(st);
		model.step(p, st, forcing.rainMm[t]!, forcing.petMm[t]!, day);
		qMm[t] = day.qMm;
		if (!trace) continue;
		aetMm[t] = day.aetMm;
		exchangeMm[t] = day.exchangeMm;
		model.readStores(st, now);
		for (let j = 0; j < now.length; j++) stores[j]![t] = now[j]!;
	}
	if (opts.captureAt === n) captured = model.saveState!(st);
	return { qMm, aetMm, exchangeMm, stores, storageStartMm, storesStartMm, storageEndMm: model.storage(st), ...(captured ? { captured } : {}) };
}

/**
 * Parameters checked against their spec: a missing, non-numeric or
 * out-of-bounds value is replaced by the default, with a warning. (The backend
 * rejects such settings; this guards runs of older or hand-made inputs.)
 */
export function resolveParams<P>(specs: ParamSpec<P>[], raw: unknown, what: string, warnings: string[]): P {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const out: Record<string, number> = {};
	for (const s of specs) {
		const v = r[s.key];
		if (typeof v === 'number' && Number.isFinite(v) && v >= s.min && v <= s.max) out[s.key] = v;
		else {
			if (v !== undefined) warnings.push(`${what} ${s.label} ${JSON.stringify(v)} is outside ${s.min}–${s.max} ${s.unit}; using ${s.default}`);
			out[s.key] = s.default;
		}
	}
	return out as P;
}

/** Warm-up length: whole days 0–3650, default 365. */
export function resolveWarmupDays(v: unknown, warnings: string[]): number {
	if (v === undefined) return 365;
	if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 3650) return v;
	warnings.push(`warm-up ${JSON.stringify(v)} days is not a whole number of days 0–3650; using 365`);
	return 365;
}


export const gr4jNaturalFlow: NaturalFlowGenerator = (input, ctx) => {
	const warnings: string[] = [];
	// With no evaporation the production store only fills, so nearly all rain
	// becomes flow: refuse, as a run with no rainfall is refused.
	if (!hasPotentialEvaporation(ctx.settings, hasDailyApanValue(ctx.aligned('evap_apan_mm')), hasDailyEt0Value(ctx.aligned('evap_et0_mm')))) throw new Error(GR4J_NO_PET);
	const areaKm2 = requireCatchmentAreaKm2(ctx.settings.calibration, input);
	const p = resolveParams<Gr4jParams>(GR4J_PARAMS, ctx.settings.gr4j, 'GR4J', warnings);
	const warmupDays = resolveWarmupDays(ctx.settings.gr4j?.warmupDays, warnings);
	// Runoff from each unit's own rain (engine ≥ 1.78.0, docs/model.md §2.4h): Per unit, the only flow generation method
	// since engine 1.109.0 (issue #658; Fragmentation, one run on the catchment rain split by share, is retired).
	// Calibration locations (engine 1.106.0, issue #555; 1.110.0, issue #659, ../calibrate/locations.ts): each land unit
	// on its group's parameters.
	const zones = resolveLocations(input.model.nodes, ctx.settings, p, warnings);
	const perUnit = unitNaturalFlow(input, ctx, p, warmupDays, warnings, zones);
	if (perUnit) return perUnit;
	// No land unit (unitRainRecipes warned): GR4J runs once on the catchment rain, over the catchment area.
	const forcing = runoffForcing(ctx.settings, ctx);
	const w = ctx.warm;
	const tr = simulateRunoff(gr4j, p, forcing, {
		warmupDays,
		...(ctx.historyDays !== undefined ? { cycleDays: ctx.historyDays } : {}),
		...(w?.resume !== undefined ? { initial: w.resume } : {}),
		...(w?.captureAt !== undefined ? { captureAt: w.captureAt } : {})
	});

	const toM3 = areaKm2 * MM_KM2_TO_M3;
	const naturalFlowM3Day = Array.from(tr.qMm, (q) => q * toM3);
	const series = [
		{ key: 'rain_used', label: 'Rain used', unit: 'mm', values: Array.from(forcing.rainMm) },
		{ key: 'pet', label: 'Potential evaporation', unit: 'mm', values: Array.from(forcing.petMm) },
		{ key: 'aet', label: 'Actual evaporation', unit: 'mm', values: Array.from(tr.aetMm) },
		...gr4j.stores.map((s, j) => ({ key: s.key, label: s.label, unit: 'mm', values: Array.from(tr.stores[j]!) }))
	];
	if (p.x2 !== 0) series.push({ key: 'exchange', label: 'Groundwater exchange (+ gained / − lost)', unit: 'mm', values: Array.from(tr.exchangeMm) });

	const total = (a: Float64Array) => a.reduce((s, v) => s + v, 0);
	return {
		naturalFlowM3Day,
		series,
		warnings,
		balance: {
			model: 'gr4j',
			params: { ...p },
			warmupDays,
			areaKm2,
			rainMm: total(forcing.rainMm),
			...(ctx.settings.arealRain ? { arealRain: { ...structuredClone(ctx.settings.arealRain), rainBeforeMm: total(runoffForcing({ ...ctx.settings, arealRain: null }, ctx).rainMm) } } : {}),
			petMm: total(forcing.petMm),
			aetMm: total(tr.aetMm),
			flowMm: total(tr.qMm),
			exchangeMm: total(tr.exchangeMm),
			storageStartMm: tr.storageStartMm,
			storesStartMm: Object.fromEntries(gr4j.stores.map((s, j) => [s.key, tr.storesStartMm[j]!])),
			storageEndMm: tr.storageEndMm
		},
		...(tr.captured ? { state: tr.captured } : {})
	};
};

/**
 * GR4J on each land unit's own rain (Per unit, docs/model.md §2.4h): one run per unit with the one parameter set and the catchment PE,
 * over the unit's area. Natural flow is the units' runoff summed in node-id
 * order. The catchment series (rain_used, aet, the stores, exchange) are the
 * units' area-weighted means, so the catchment balance in summary.runoff
 * closes as before (area = Σ unit areas); each unit's own balance is in
 * summary.unitRain. Null when the model has no land unit (the run warns and
 * forces the catchment as before).
 */
function unitNaturalFlow(input: ModelInput, ctx: RunContext, p: Gr4jParams, warmupDays: number, warnings: string[], zones: LocationAssignment | null = null): NaturalFlowInput | null {
	if (ctx.chirpsCorrection === undefined) throw new Error('per-unit rain needs the run\u2019s CHIRPS correction in the run context');
	const w = ctx.warm;
	// A snapshot of catchment rain can't resume here (run.ts refuses it first, as a ModelStateMismatchError).
	if (w?.resume !== undefined && !w.resumeUnits) throw new Error('the snapshot holds one catchment runoff state; this run forces each unit with its own rain');
	const built = unitRainForcing(
		{
			settings: ctx.settings,
			series: input.series ?? {},
			nodes: input.model.nodes,
			startDate: ctx.startDate,
			days: ctx.days,
			aligned: ctx.aligned,
			chirpsCorrection: ctx.chirpsCorrection,
			...(ctx.historyDays !== undefined ? { historyDays: ctx.historyDays } : {}),
			...(input.forecastRainSource ? { forecastRainSource: input.forecastRainSource } : {}),
			// Rainfall stations (engine ≥ 1.91.0, §2.4i): the run's records and pairings, shared with the catchment's.
			stations: ctx.stations ?? null,
			stationInputs: input.stations ?? null
		},
		warnings,
		// A snapshot's pinned recipes, else the settings' (a seasonal outlook's re-run member).
		w?.unitRecipes ?? ctx.settings.unitRain?.pinned ?? undefined
	);
	if (!built) return null;
	const { units, recipes } = built;
	const days = ctx.days;
	// The catchment PE (runoffForcing's), the same for every unit but under the A-pan per hydro unit (engine ≥ 1.117.0).
	const sharedPet = runoffForcing({ ...ctx.settings, arealRain: null }, ctx).petMm;
	const unitPet = unitPetMm(ctx.settings, ctx, units, sharedPet);
	const paramsOf = locationParamsOf(zones, p);
	const traces = simulateUnits(units, p, unitPet, {
		warmupDays,
		...(paramsOf ? { paramsOf } : {}),
		...(ctx.historyDays !== undefined ? { cycleDays: ctx.historyDays } : {}),
		...(w?.resumeUnits ? { initial: w.resumeUnits } : {}),
		...(w?.captureAt !== undefined ? { captureAt: w.captureAt } : {})
	});
	// Node-id order (unitRainForcing's), so the sums are the same to the bit however the nodes are listed.
	const area = units.reduce((s, u) => s + u.areaKm2, 0);
	// The catchment's PE series: the units' own, area-weighted, when some unit has its own.
	let petMm = sharedPet;
	if (unitPet.some((x) => x !== sharedPet)) {
		petMm = new Float64Array(days);
		units.forEach((u, k) => {
			const wgt = u.areaKm2 / area;
			const x = unitPet[k]!;
			for (let t = 0; t < days; t++) petMm[t] = petMm[t]! + x[t]! * wgt;
		});
	}
	const naturalFlowM3Day = new Float64Array(days);
	const rain = new Float64Array(days);
	const before = units.some((u) => u.rainBeforeArealMm) ? new Float64Array(days) : null;
	const aet = new Float64Array(days);
	const ex = new Float64Array(days);
	const stores = gr4j.stores.map(() => new Float64Array(days));
	const unitRunoff: NonNullable<NaturalFlowInput['unitRunoff']> = [];
	const nodeSeries: NonNullable<NaturalFlowInput['nodeSeries']> = [];
	let storageStart = 0;
	let storageEnd = 0;
	const storesStart = gr4j.stores.map(() => 0);
	units.forEach((u, k) => {
		const tr = traces[k]!;
		const a = u.areaKm2;
		const wgt = a / area;
		const runoff = new Float64Array(days);
		for (let t = 0; t < days; t++) {
			runoff[t] = tr.qMm[t]! * a * MM_KM2_TO_M3;
			naturalFlowM3Day[t] = naturalFlowM3Day[t]! + runoff[t]!;
			rain[t] = rain[t]! + u.rainMm[t]! * wgt;
			if (before) before[t] = before[t]! + (u.rainBeforeArealMm ? u.rainBeforeArealMm[t]! : u.rainMm[t]!) * wgt;
			aet[t] = aet[t]! + tr.aetMm[t]! * wgt;
			ex[t] = ex[t]! + tr.exchangeMm[t]! * wgt;
			for (let j = 0; j < stores.length; j++) stores[j]![t] = stores[j]![t]! + tr.stores[j]![t]! * wgt;
		}
		storageStart += tr.storageStartMm * wgt;
		storageEnd += tr.storageEndMm * wgt;
		tr.storesStartMm.forEach((v, j) => (storesStart[j] = storesStart[j]! + v * wgt));
		unitRunoff.push({ nodeId: u.nodeId, runoffM3Day: runoff });
		nodeSeries.push(
			{ nodeId: u.nodeId, key: UNIT_RAIN_SERIES.rain.key, label: UNIT_RAIN_SERIES.rain.label, unit: 'mm', values: Array.from(u.rainMm) },
			{ nodeId: u.nodeId, key: UNIT_RAIN_SERIES.runoff.key, label: UNIT_RAIN_SERIES.runoff.label, unit: 'm³/day', values: Array.from(runoff) }
		);
		// The unit's IMERG as read, when its satellite rain read IMERG (engine ≥ 1.126.0, issue #1007): beside its rain in the exports.
		if (u.imergRaw) nodeSeries.push({ nodeId: u.nodeId, key: UNIT_RAIN_SERIES.imerg.key, label: UNIT_RAIN_SERIES.imerg.label, unit: 'mm', values: u.imergRaw.map((v) => v ?? NaN) });
	});
	const series = [
		{ key: 'rain_used', label: 'Rain used (the units\u2019 own rain, area-weighted)', unit: 'mm', values: Array.from(rain) },
		{ key: 'pet', label: 'Potential evaporation', unit: 'mm', values: Array.from(petMm) },
		{ key: 'aet', label: 'Actual evaporation', unit: 'mm', values: Array.from(aet) },
		...gr4j.stores.map((s, j) => ({ key: s.key, label: s.label, unit: 'mm', values: Array.from(stores[j]!) }))
	];
	if (p.x2 !== 0 || zones?.locations.some((z) => z.units.length > 0 && z.params.x2 !== 0)) series.push({ key: 'exchange', label: 'Groundwater exchange (+ gained / − lost)', unit: 'mm', values: Array.from(ex) });
	const total = (a: ArrayLike<number>) => {
		let s = 0;
		for (let t = 0; t < a.length; t++) s += a[t]!;
		return s;
	};
	const flowMm = total(naturalFlowM3Day) / (area * MM_KM2_TO_M3);
	const captured = w?.captureAt !== undefined ? units.map((u, k) => ({ id: u.nodeId, state: traces[k]!.captured! })) : undefined;
	// A calibration override is the catchment's area under catchment rain; here the units' areas are (resolveCatchmentAreaKm2).
	const override = ctx.settings.calibration.catchmentAreaKm2;
	if (override != null && override > 0 && Math.abs(override - area) > 0.01 * area)
		warnings.push(`runoff from each unit's own rain runs on the units' areas (${Math.round(area * 100) / 100} km²), not the catchment area set in Calibration → Flow calibration (${override} km²)`);
	return {
		naturalFlowM3Day,
		series,
		nodeSeries,
		warnings,
		unitRunoff,
		unitRain: unitRainSummary(ctx.settings.unitRain ?? resolveUnitRain(null, []), units, traces, unitPet, built.reference, zones ? { assignment: zones, base: p } : null),
		unitRecipes: recipes,
		...(built.stations.length ? { stationUnits: built.stations } : {}),
		balance: {
			model: 'gr4j',
			params: { ...p },
			warmupDays,
			areaKm2: area,
			rainMm: total(rain),
			...(ctx.settings.arealRain && before ? { arealRain: { ...structuredClone(ctx.settings.arealRain), rainBeforeMm: total(before) } } : {}),
			petMm: total(petMm),
			aetMm: total(aet),
			flowMm,
			exchangeMm: total(ex),
			storageStartMm: storageStart,
			storesStartMm: Object.fromEntries(gr4j.stores.map((s, j) => [s.key, storesStart[j]!])),
			storageEndMm: storageEnd
		},
		...(captured ? { unitStates: captured } : {})
	};
}
