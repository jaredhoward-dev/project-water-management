// Starting an empty model from the map (issue #326 C3 and the B-delineate
// stretch; 178_start_proposal.sql, docs/design/start-from-map.md,
// docs/api.md § Start from the map).
//
//   GET  /projects/:id/map/start                    the DEM on or off, the model empty or not, the latest proposals (viewer)
//   POST /projects/:id/map/start                    propose units, areas and the order from the map's points (editor)
//   POST /projects/:id/map/start/:spid/apply        apply the ticked values: the nodes, parcels and links (editor)
//   POST /projects/:id/map/start/:spid/discard      discard an open proposal, a start or a division (editor)
//
// Dividing a model that already has nodes (182, the mode 'divide') shares the
// table, the GET, the cap and discard; its propose and apply are divideRoutes.ts.
//
// The map proposes, the editor decides, value by value: apply writes only
// what is ticked, and only into an empty model (409 once it has nodes), so
// nothing typed is ever overwritten. The DEM is read between two short
// transactions, never holding a connection while it routes flow.
//
// The units follow the user's own boundaries (start-16, #523 C1; #90
// "Abstraction points from Start from the map / Divide"): each is a polygon on
// the map, its area the polygon's. A dam or an abstraction point is never a
// unit of its own: the dams inside a unit's boundary are parts of its
// composite dam and the abstraction points its river pump, linked to it on
// apply. The composite dam's volume and contributing area, and the pump's
// capacity, are the user's to enter: nothing here fills them (the register of
// dams is a reference only, since many farm dams are unregistered).
import { oneLineName } from '@water-management/engine';
import { z } from 'zod';
import type { Db } from '../db/tx.js';
import type { Geometry, Position } from '../geo/geojson.js';
import { recordAudit } from '../history/record.js';
import { ApiError, notFound } from '../http/errors.js';
import { nameText } from '../model/validate.js';
import { UUID } from '../projects/access.js';
import { supersedePlanRequests } from './planRequests.js';
import { PlacementChoice, placementOf, placementWarnings, type PointPlacement } from './pointPlacement.js';
import { nearestReach } from './reach.js';
import { panWarning, type PanReport } from './pans.js';
import { AreaBasis } from './areaBasis.js';
import type { DamPosition, PlacementHints, SubcatchmentRequest, Subcatchments, UnitRole } from './subcatchments.js';
import { interiorPoint, pointInGeometry } from '../geo/geojson.js';

/** Proposals one project may ask for in an hour: each routes the DEM (seconds of CPU on the API). */
export const START_PROPOSALS_PER_HOUR = 30;
/** Superseded and discarded proposals kept per project (applied ones are all kept, as the model's provenance). */
export const START_PROPOSALS_KEPT = 50;
/** The most points one proposal takes. */
export const START_POINTS_MAX = 50;
/** Proposals the GET lists. */
export const LISTED = 5;
/** Over this, the catchment above the outlet and the boundary on the map disagree enough to say so. */
export const BOUNDARY_MISMATCH = 0.1;

/**
 * `unit`: a unit's own boundary (a polygon). `dam`: part of the composite dam of the unit whose boundary holds it. `abstraction`:
 * the river pump of the unit whose boundary holds it. `user`, `gauge`: in the order, owning no land.
 */
export const ROLES = ['unit', 'dam', 'abstraction', 'user', 'gauge'] as const satisfies readonly UnitRole[];
/** The roles that are parts of a unit (its composite dam, its river pump), never a unit of their own (start-16). */
export const MEMBER_ROLES = ['dam', 'abstraction'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
const isMember = (r: UnitRole): r is MemberRole => r === 'dam' || r === 'abstraction';
/** A dam (part of the composite dam) or an abstraction point (the river pump) inside a unit's boundary (start-16). */
export interface UnitMember {
	featureId: string;
	name: string;
	role: MemberRole;
}
export const ProposeBody = z
	.object({
		/** A gauge on the map to take as the outlet; absent or null = the boundary's own outlet. */
		outletFeatureId: z.string().uuid().nullable().optional(),
		/** The outlet gauge's larger channel chosen (pointPlacement.ts). */
		outletUseLarger: PlacementChoice.useLarger,
		points: z
			.array(z.object({ featureId: z.string().uuid(), role: z.enum(ROLES), ...PlacementChoice }).strict())
			.max(START_POINTS_MAX)
			.refine((ps) => new Set(ps.map((p) => p.featureId)).size === ps.length, 'a point is listed twice')
	})
	.strict();
// A node's name, as the model schema takes one (one line, issue #385).
const Name = nameText(1, 100);
export const ApplyBody = z
	.object({
		outletName: Name,
		units: z
			.array(
				z
					.object({
						key: z.string().uuid(),
						name: Name,
						/** Take the unit's proposed area (and save its outline as the unit's parcel). */
						area: z.boolean(),
						/** With `area`: its gross area (the default) or its effective one, without what drains into pans (195, areaBasis.ts). */
						areaBasis: AreaBasis.optional(),
						/** Take the proposed drains-into; unticked, the unit drains into the outflow gauge. */
						drainsInto: z.boolean(),
						/** A dam unit: its runoff reaches the dam (pctRunoffToDam: 1, or a marked dam's share, damShares). */
						runoffToDam: z.boolean(),
						/** A dam marked on or off the river (194): take its Upstream inflow to dam (damShares.pctUpstreamToDam). */
						upstreamToDam: z.boolean().optional()
					})
					.strict()
			)
			.max(START_POINTS_MAX),
		rest: z
			.object({
				include: z.boolean(),
				name: Name,
				area: z.boolean(),
				areaBasis: AreaBasis.optional(),
				/** Take the proposed drains-into (start-17); absent or unticked, the rest drains into the outflow gauge. */
				drainsInto: z.boolean().optional()
			})
			.strict()
	})
	.strict();

export type Polygonal = Extract<Geometry, { type: 'Polygon' | 'MultiPolygon' }>;

/** One proposed unit (the plan's row), keyed by the map feature it came from. */
export interface StartUnit {
	key: string;
	featureName: string;
	role: UnitRole;
	/** The proposed node name (the feature's, else a numbered one). */
	name: string;
	/** Where it sits on the river (snapped), or the feature's own place without a DEM. */
	point: Position;
	snapDistanceM: number | null;
	/**
	 * Its own area (m²) and outline: a unit's boundary and its geodesic area (start-16); before start-16 its piece's, null
	 * without a DEM; null for a water user or a gauge.
	 */
	areaM2: number | null;
	totalAreaM2: number | null;
	geometry: Polygonal | null;
	/** A unit (start-16), with a DEM: what drains to its boundary's outflow and to no unit above it (m²), the check on its area. */
	demAreaM2?: number | null;
	/** A unit (start-16): the dams (its composite dam) and abstraction points (its river pump) inside its boundary. */
	members?: UnitMember[];
	/** The unit it drains into (its key), or null for the outflow gauge. */
	drainsInto: string | null;
	/** Whether drainsInto is a proposal (from the DEM) or only the default (without one). */
	drainsIntoProposed: boolean;
	/** How its point was put on the channel (start-7); null without a DEM. */
	placement: PointPlacement | null;
	/** Of its own area and of its whole catchment, what drains into pans (m²; pans.ts, start-11): reported, not taken out. Absent without a DEM or before start-11. */
	nonContributingM2?: number;
	totalNonContributingM2?: number;
	/** Plans before start-16: a dam marked on or off the river (194), the dam's shares it proposed. Never proposed since. */
	damShares?: DamShares;
}

/**
 * Plans before start-16 only (stored plans keep it; never proposed since, as the composite dam's shares are the user's input).
 * The shares a dam marked on or off its river proposes for its unit (194; docs/model.md §2.7, K and M). On the river, the river
 * forms the reservoir: everything from upstream and all of the unit's own runoff enters it (pctUpstreamToDam 1, pctRunoffToDam 1,
 * the piece ending at the wall). Off-channel, the unit is the river's reach where the dam's own outflow joins it: the river passes
 * the dam by (pctUpstreamToDam 0; River to dam is how it fills) and only the dam's own catchment's runoff enters it
 * (pctRunoffToDam = damCatchmentM2 / the piece's area, to 0.001).
 *
 * pctRunoffToDam is a share of the unit's runoff I (model.md §2.7 M = I × pctRunoffToDam), and I is generated over the unit's
 * areaKm2. Taken gross, that area is the whole piece and the share is the dam's catchment over it. Taken effective (195), the
 * unit's runoff comes only from the piece less its pans, so the share is the dam's catchment less the pans inside it over the
 * piece less its pans (pctRunoffToDamEffective): the same water reaches the dam either way.
 */
export interface DamShares {
	pctUpstreamToDam: 0 | 1;
	pctRunoffToDam: number;
	/** Off-channel: what drains to the dam's own outflow (m²), the runoff share's numerator. */
	damCatchmentM2: number | null;
	/**
	 * Off-channel (195): the share when the unit's area is taken effective, (damCatchmentM2 − its pans) / (the piece − its pans), to
	 * 0.001; on the river 1. Absent when the figures aren't known (a plan from before it): apply then refuses an effective area with
	 * the runoff ticked and asks for a new proposal.
	 */
	pctRunoffToDamEffective?: number;
	/** Off-channel (195): of damCatchmentM2, what drains into pans, the effective share's numerator being the catchment less it. */
	damNonContributingM2?: number;
}

export interface StartPlan {
	fromDem: boolean;
	outlet: { featureId: string | null; name: string; point: Position | null; snapDistanceM: number | null; foundIn: 'gauge' | 'delineation' | 'boundary' | null; placement: PointPlacement | null };
	/** The catchment above the outlet (from the DEM) and the boundary on the map, m². */
	catchment: { areaM2: number | null; boundaryAreaM2: number | null };
	units: StartUnit[];
	/**
	 * What drains to the outlet through no unit: proposed as one more (natural) unit. With units' boundaries (start-16), the
	 * catchment less their areas, with no outline; `members` the dams and abstraction points in no unit's boundary.
	 */
	rest: {
		name: string;
		areaM2: number | null;
		geometry: Polygonal | null;
		nonContributingM2?: number;
		members?: UnitMember[];
		/**
		 * Beside units' boundaries with a DEM (start-17, F10): the unit it drains into (its key), the first its flow path meets from
		 * where most of it drains, or null for the outflow gauge. Absent on plans before start-17 and without a DEM (then the outflow).
		 */
		drainsInto?: string | null;
		/** Whether drainsInto is a proposal (from the DEM, start-17) to tick; absent or false, the rest drains into the outflow gauge. */
		drainsIntoProposed?: boolean;
	};
	/** The catchment's pans (pans.ts, start-11): what of it drains into one, the largest, the method. Absent without a DEM or before start-11. */
	pans?: PanReport;
	/** `placement`: how its point was put on the channel (start-7; absent without a DEM, or for a point never placed). */
	dropped: { featureId: string; name: string; reason: string; placement?: PointPlacement }[];
	warnings: string[];
	cellSizeM: number | null;
	zoom: number | null;
	windowCells: number | null;
}

export interface StartDecision {
	outlet: { name: string; nodeId: string };
	/**
	 * `areaBasis`: which area was taken (195), with `area`; absent on a decision before 195 (gross, the only choice then).
	 * `boundaryId`: a unit's own boundary, linked to it as its area (start-16; never a parcel a later division may redraw).
	 */
	units: { key: string; name: string; nodeId: string; area: boolean; areaBasis?: AreaBasis; drainsInto: boolean; runoffToDam: boolean; upstreamToDam?: boolean; parcelId: string | null; boundaryId?: string | null }[];
	rest: { include: boolean; name: string; area: boolean; areaBasis?: AreaBasis; drainsInto?: boolean; nodeId: string | null; parcelId: string | null };
	revisionId: string | null;
}

export interface ProposalRow<Plan = StartPlan, Decision = StartDecision> {
	id: string;
	mode: 'start' | 'divide';
	status: 'proposed' | 'applied' | 'discarded' | 'superseded';
	plan: Plan;
	from_dem: boolean;
	dataset: string | null;
	dataset_fingerprint: string | null;
	method: string;
	method_version: string;
	decision: Decision | null;
	created_by_name: string | null;
	created_at: Date;
	decided_by_name: string | null;
	decided_at: Date | null;
}

export const SELECT = `
	SELECT p.id, p.mode, p.status, p.plan, p.from_dem, p.dataset, p.dataset_fingerprint, p.method, p.method_version, p.decision,
		cu.display_name AS created_by_name, p.created_at, du.display_name AS decided_by_name, p.decided_at
	FROM start_proposal p
	LEFT JOIN app_user cu ON cu.id = p.created_by
	LEFT JOIN app_user du ON du.id = p.decided_by
	WHERE p.project_id = $1`;

export const toProposal = <P, D>(r: ProposalRow<P, D>) => ({
	id: r.id,
	mode: r.mode,
	status: r.status,
	plan: r.plan,
	fromDem: r.from_dem,
	dataset: r.dataset,
	datasetFingerprint: r.dataset_fingerprint,
	method: r.method,
	methodVersion: r.method_version,
	decision: r.decision,
	createdBy: r.created_by_name,
	createdAt: r.created_at.toISOString(),
	decidedBy: r.decided_by_name,
	decidedAt: r.decided_at?.toISOString() ?? null
});
export type StartProposal = ReturnType<typeof toProposal<StartPlan, StartDecision>>;

export async function loadProposal<P = StartPlan, D = StartDecision>(db: Db, projectId: string, spid: string): Promise<ProposalRow<P, D>> {
	if (!UUID.test(spid)) throw notFound();
	const { rows } = await db.query<ProposalRow<P, D>>(`${SELECT} AND p.id = $2`, [projectId, spid]);
	if (!rows[0]) throw notFound();
	return rows[0];
}

export async function nodeCount(db: Db, projectId: string): Promise<number> {
	const { rows } = await db.query<{ n: number }>('SELECT count(*)::integer AS n FROM node WHERE project_id = $1', [projectId]);
	return rows[0]!.n;
}

/**
 * Link a unit's dams (its composite dam) and abstraction points (its river pump) to its node (start-16): a link, not a model
 * value, and never one a feature already has. The composite dam's volume and contributing area, and the pump's capacity, stay
 * the user's to enter.
 */
export async function linkMembers(db: Db, projectId: string, nodeId: string, members: readonly UnitMember[]): Promise<void> {
	await db.query(`UPDATE map_feature SET node_id = $3 WHERE project_id = $1 AND id = ANY($2::uuid[]) AND kind IN ('dam', 'other') AND node_id IS NULL`, [projectId, members.map((m) => m.featureId), nodeId]);
}

export const NOT_EMPTY = 'The model has hydrological units already. Starting from the map only fills an empty model; change this one on the Network, or use the map’s per-feature tools.';
export const km2 = (m2: number) => `${(m2 / 1e6).toFixed(2)} km²`;
const DEFAULT_ROLE_NAME: Record<UnitRole, string> = { unit: 'Unit', dam: 'Dam', abstraction: 'River pump', user: 'Water user', gauge: 'Gauge' };
const REST_NAME = 'Rest of the catchment';
const OUTLET_NAME = 'Outflow gauge';
export const NO_DEM_METHOD =
	'No elevation model on the server: the units are their boundaries on the map, each with its boundary’s area, draining into the outflow gauge until the order is set; the rest of the catchment is the boundary less the units.';
/** The method of a plan whose routing was too large for the request (F11): the same as without a DEM, since nothing was routed. */
export const TOO_LARGE_METHOD =
	'Too large to route on the elevation model in a request: the units are their boundaries on the map, each with its boundary’s area, draining into the outflow gauge until the order is set; the rest of the catchment is the boundary less the units.';
/** The first warning of a plan made without routing: why nothing was routed, and what is still the user's. */
const NO_DEM_WARNING = 'The server has no elevation model, so nothing was routed: set the order on the Network (and type any area that has no boundary).';
export const TOO_LARGE_WARNING =
	'The catchment is too large to route on the elevation model within a request, so the order wasn’t proposed and no unit’s area was checked against it. Each unit’s area is its own boundary’s: set the order on the Network.';
/** Without routing, beside units' boundaries (F10): nothing says where the rest of the catchment lies. */
export const REST_TO_OUTFLOW_WARNING =
	'The rest of the catchment drains into the outflow gauge until you set the order on the Network: without routing, nothing says where it lies.';
/** Below this share of the rest of the catchment draining one way (start-17), the proposal says that the rest of it goes elsewhere. */
export const REST_SHARE_WARN = 0.9;
/** The share of the catchment at or under which what the units leave is the odd cell between boundaries, not land of its own. */
export const REST_SLIVER = 0.01;
/** A rest of the catchment worth a warning about where it drains: more than 1 % of the catchment (less is the odd cell between boundaries). Pure. */
export const restDrainsMatters = (d: { areaM2: number }, catchmentM2: number): boolean => d.areaM2 > REST_SLIVER * catchmentM2;
/** A plan made before start-16, when every dam and abstraction point was a unit of its own: refused at apply. */
export const BEFORE_BOUNDARIES =
	'This proposal makes a unit at each dam and abstraction point, as before units followed your boundaries (start-16): propose again, with each unit’s boundary on the map.';
/** Whether a stored plan comes from before start-16 (a unit at a dam or an abstraction point). Pure. */
export const madeBeforeBoundaries = (units: readonly { role: UnitRole }[]): boolean => units.some((u) => isMember(u.role));

export interface MapInputs {
	boundary: { id: string; geometry: Polygonal; areaM2: number } | null;
	outlet: { featureId: string | null; name: string; point: Position | null; foundIn: StartPlan['outlet']['foundIn'] };
	/** The units' boundaries (role `unit`, with their areas), the water users and the gauges: what is in the order. */
	points: { featureId: string; name: string; role: UnitRole; geometry: Geometry; damPosition: DamPosition | null; areaM2: number | null }[];
	/** The dams and abstraction points: each a part of the unit whose boundary holds it. */
	members: { featureId: string; name: string; role: MemberRole; geometry: Geometry }[];
}

/**
 * Each dam and abstraction point to the first unit whose boundary holds it (a dam polygon by a point inside its outline, `pointOf`), else the rest of the
 * catchment, or dropped when a catchment boundary is given and it lies outside it (start-16). Pure.
 */
export function assignMembers(
	units: readonly { key: string; geometry: Geometry | null }[],
	members: readonly { featureId: string; name: string; role: MemberRole; geometry: Geometry }[],
	boundary: Geometry | null
): { byUnit: Map<string, UnitMember[]>; rest: UnitMember[]; dropped: { featureId: string; name: string; reason: string }[] } {
	const byUnit = new Map<string, UnitMember[]>(units.map((u) => [u.key, []]));
	const rest: UnitMember[] = [];
	const dropped: { featureId: string; name: string; reason: string }[] = [];
	for (const m of members) {
		const at = pointOf(m.geometry);
		const member = { featureId: m.featureId, name: m.name, role: m.role };
		const unit = units.find((u) => u.geometry && pointInGeometry(at, u.geometry));
		if (unit) byUnit.get(unit.key)!.push(member);
		else if (boundary && !pointInGeometry(at, boundary)) dropped.push({ featureId: m.featureId, name: m.name, reason: 'is outside the catchment boundary' });
		else rest.push(member);
	}
	return { byUnit, rest, dropped };
}

/**
 * The rest of the catchment beside units drawn as their boundaries (start-16): the catchment's area less theirs (none below
 * 0), with no outline; and a warning when their areas add up past the catchment by more than BOUNDARY_MISMATCH. Pure.
 */
export function restBesideBoundaries(catchmentM2: number | null, unitAreasM2: readonly number[]): { areaM2: number | null; warning: string | null } {
	if (catchmentM2 === null) return { areaM2: null, warning: null };
	const sum = unitAreasM2.reduce((a, b) => a + b, 0);
	const warning =
		sum > catchmentM2 * (1 + BOUNDARY_MISMATCH)
			? `The units’ boundaries add up to ${km2(sum)}, more than the catchment’s ${km2(catchmentM2)}: do they overlap, or reach past the catchment? Check them on the map.`
			: null;
	const left = catchmentM2 - sum;
	// 1 % or less is the odd cell between boundaries (restDrainsMatters' line): a polygon measured against the DEM cells of the
	// Sub-catchments inside it, never land of its own. Proposed as a unit it had no outline, so no rain could be read for it.
	return { areaM2: left > REST_SLIVER * catchmentM2 ? left : 0, warning };
}

/** A unit's area against what drains to its boundary's outflow on the DEM (start-16): a warning when they differ by more than BOUNDARY_MISMATCH. Pure. */
export function boundaryCheck(name: string, areaM2: number | null, demAreaM2: number | null | undefined): string | null {
	if (areaM2 === null || !demAreaM2 || !(areaM2 > 0)) return null;
	if (Math.abs(demAreaM2 / areaM2 - 1) <= BOUNDARY_MISMATCH) return null;
	return `${name}’s boundary is ${km2(areaM2)}, but what drains to its outflow and to no unit above it is ${km2(demAreaM2)} on the elevation model. The area follows your boundary; check it, and the units around it, against the map.`;
}

/** The boundary, the outlet and the points the request names, read and checked (one transaction). */
export async function readMapInputs(db: Db, projectId: string, body: z.infer<typeof ProposeBody>): Promise<MapInputs> {
	const { rows: b } = await db.query<{ id: string; geometry: Polygonal; area_m2: number }>(
		`SELECT id, geometry, area_m2 FROM map_feature WHERE project_id = $1 AND kind = 'catchment_boundary' ORDER BY created_at LIMIT 1`,
		[projectId]
	);
	const boundary = b[0] ? { id: b[0].id, geometry: b[0].geometry, areaM2: b[0].area_m2 } : null;
	const ids = [...body.points.map((p) => p.featureId), ...(body.outletFeatureId ? [body.outletFeatureId] : [])];
	const { rows: fs } = await db.query<{ id: string; kind: string; name: string; geometry: Geometry; dam_position: DamPosition | null; area_m2: number | null }>(
		'SELECT id, kind, name, geometry, dam_position, area_m2 FROM map_feature WHERE project_id = $1 AND id = ANY($2::uuid[])',
		[projectId, ids]
	);
	const byId = new Map(fs.map((f) => [f.id, f]));
	let outlet: MapInputs['outlet'];
	if (body.outletFeatureId) {
		const f = byId.get(body.outletFeatureId);
		if (!f) throw new ApiError(400, 'The outlet gauge is not on this catchment’s map.');
		if (f.kind !== 'gauge' || f.geometry.type !== 'Point') throw new ApiError(400, 'The outlet must be a gauge point on the map.');
		if (body.points.some((p) => p.featureId === f.id)) throw new ApiError(400, 'The outlet gauge can’t also be a unit.');
		outlet = { featureId: f.id, name: oneLineName(f.name) || OUTLET_NAME, point: f.geometry.coordinates, foundIn: 'gauge' };
	} else {
		if (!boundary) throw new ApiError(400, 'Put the catchment boundary on the map first (draw, delineate or upload it), or pick the outlet gauge.');
		// A boundary that came from Delineate knows its outlet; any other finds it inside the boundary.
		const { rows: d } = await db.query<{ outlet_lon: number; outlet_lat: number }>(
			`SELECT outlet_lon, outlet_lat FROM delineation_proposal WHERE project_id = $1 AND feature_id = $2 AND status = 'accepted' ORDER BY decided_at DESC LIMIT 1`,
			[projectId, boundary.id]
		);
		outlet = d[0]
			? { featureId: null, name: OUTLET_NAME, point: [d[0].outlet_lon, d[0].outlet_lat], foundIn: 'delineation' }
			: { featureId: null, name: OUTLET_NAME, point: null, foundIn: 'boundary' };
	}
	const counter: Record<UnitRole, number> = { unit: 0, dam: 0, abstraction: 0, user: 0, gauge: 0 };
	const read = body.points.map((p) => {
		const f = byId.get(p.featureId);
		if (!f) throw new ApiError(400, 'A point is not on this catchment’s map (deleted since?). Reload the map and propose again.');
		const label = `“${f.name || 'A feature'}”`;
		const polygon = f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon';
		if (p.role === 'unit') {
			// A unit is its own boundary (start-16): an area on the map, never a point.
			if (!polygon || !(f.kind === 'other' || f.kind === 'farm_parcel')) throw new ApiError(400, `${label} is not an area on the map, so it can’t be a unit’s boundary: draw or upload the unit’s boundary.`);
		} else {
			// A gauge node stands for a gauge on the map (map_feature's KIND_NODES), so only a gauge point is one.
			if (p.role === 'gauge' && !(f.kind === 'gauge' && f.geometry.type === 'Point')) throw new ApiError(400, `${label} is not a gauge point, so it can’t be a gauge.`);
			if (!(f.geometry.type === 'Point' || (polygon && f.kind === 'dam'))) throw new ApiError(400, `${label} is not a point or a dam.`);
			if (!['dam', 'gauge', 'other'].includes(f.kind)) throw new ApiError(400, `${label} can’t be in the model as that.`);
			if (p.role === 'dam' && f.kind !== 'dam') throw new ApiError(400, `${label} is not a dam, so it can’t be part of a composite dam.`);
			if (p.role === 'abstraction' && !(f.kind === 'other' && f.geometry.type === 'Point')) throw new ApiError(400, `${label} is not a point, so it can’t be a river pump.`);
		}
		return { featureId: f.id, name: oneLineName(f.name) || `${DEFAULT_ROLE_NAME[p.role]} ${++counter[p.role]}`, role: p.role, geometry: f.geometry, damPosition: f.dam_position, areaM2: f.area_m2 };
	});
	// The units first, so a gauge at a unit's outflow drains below it (subcatchments.ts).
	const points = [...read.filter((p) => p.role === 'unit'), ...read.filter((p) => !isMember(p.role) && p.role !== 'unit')];
	const members = read.flatMap((p) => (isMember(p.role) ? [{ featureId: p.featureId, name: p.name, role: p.role, geometry: p.geometry }] : []));
	return { boundary, outlet, points, members };
}

/**
 * The plan without an elevation model: the points become units in the order
 * given, all draining into the outflow gauge, with no area. With a boundary,
 * a point outside it is dropped (it isn't in the catchment), as the DEM
 * drops one that doesn't drain to the outlet.
 */
export function planWithoutDem(inputs: MapInputs, why: string = NO_DEM_WARNING): StartPlan {
	const boundary = inputs.boundary?.geometry ?? null;
	const outside = (p: MapInputs['points'][number]) => !!boundary && !pointInGeometry(pointOf(p.geometry), boundary);
	const units: StartUnit[] = inputs.points.filter((p) => !outside(p)).map((p) => ({
		key: p.featureId,
		featureName: p.name,
		role: p.role,
		name: p.name,
		point: pointOf(p.geometry),
		snapDistanceM: null,
		...unitArea(p),
		drainsInto: null,
		drainsIntoProposed: false,
		placement: null
	}));
	const { byUnit, rest: restMembers, dropped: outsideMembers } = assignMembers(units.filter((u) => u.role === 'unit'), inputs.members, boundary);
	for (const u of units) if (u.role === 'unit') u.members = byUnit.get(u.key)!;
	const bounded = units.filter((u) => u.role === 'unit');
	const rest = bounded.length ? restBesideBoundaries(inputs.boundary?.areaM2 ?? null, bounded.map((u) => u.areaM2 ?? 0)) : null;
	return {
		fromDem: false,
		outlet: { ...inputs.outlet, point: inputs.outlet.point, snapDistanceM: null, foundIn: inputs.outlet.foundIn === 'boundary' ? null : inputs.outlet.foundIn, placement: null },
		catchment: { areaM2: null, boundaryAreaM2: inputs.boundary?.areaM2 ?? null },
		units,
		rest: rest
			? { name: REST_NAME, areaM2: rest.areaM2, geometry: null, members: restMembers }
			: { name: REST_NAME, areaM2: inputs.boundary?.areaM2 ?? null, geometry: inputs.boundary?.geometry ?? null, members: restMembers },
		dropped: [...inputs.points.filter(outside).map((p) => ({ featureId: p.featureId, name: p.name, reason: 'is outside the catchment boundary' })), ...outsideMembers],
		warnings: [why, ...(rest ? [REST_TO_OUTFLOW_WARNING] : []), ...(rest?.warning ? [rest.warning] : [])],
		cellSizeM: null,
		zoom: null,
		windowCells: null
	};
}

/** A unit's area and outline from its own boundary (start-16); none for a water user or a gauge. */
function unitArea(p: { role: UnitRole; geometry: Geometry; areaM2: number | null }): { areaM2: number | null; totalAreaM2: number | null; geometry: Polygonal | null } {
	if (p.role !== 'unit' || !(p.geometry.type === 'Polygon' || p.geometry.type === 'MultiPolygon')) return { areaM2: null, totalAreaM2: null, geometry: null };
	return { areaM2: p.areaM2, totalAreaM2: null, geometry: p.geometry };
}

/**
 * Where a feature is, as one point: a point itself; a polygon (a dam drawn as its outline) by a point inside it
 * (`interiorPoint`), never its vertex average or centroid, which for a long or concave dam can fall outside the outline and
 * so in another unit. The vertex average only for a degenerate ring, which has no inside.
 */
export function pointOf(g: Geometry): Position {
	if (g.type === 'Point') return g.coordinates;
	const inside = g.type === 'Polygon' || g.type === 'MultiPolygon' ? interiorPoint(g) : null;
	if (inside) return [Math.round(inside[0] * 1e7) / 1e7, Math.round(inside[1] * 1e7) / 1e7];
	const ring = g.type === 'Polygon' ? g.coordinates[0]! : g.type === 'MultiPolygon' ? g.coordinates[0]![0]! : [];
	const n = Math.max(1, ring.length - 1);
	let x = 0;
	let y = 0;
	for (let i = 0; i < n; i++) (x += ring[i]![0]), (y += ring[i]![1]);
	return [Math.round((x / n) * 1e7) / 1e7, Math.round((y / n) * 1e7) / 1e7];
}

/** Order units upstream first (a unit before the one it drains into), keeping the given order among equals. */
export function upstreamFirst<T extends { key: string; drainsInto: string | null }>(units: readonly T[]): T[] {
	const by = new Map(units.map((u) => [u.key, u]));
	const depth = (u: T) => {
		let d = 0;
		for (let k = u.drainsInto; k && d <= units.length; k = by.get(k)?.drainsInto ?? null) d++;
		return d;
	};
	return units.map((u, i) => ({ u, i, d: depth(u) })).sort((a, b) => b.d - a.d || a.i - b.i).map((x) => x.u);
}

/** The key the outlet's placement choice is kept under (no feature id is empty). */
export const OUTLET_KEY = '';

/** Each point's placement choice (and the outlet's, under OUTLET_KEY), and the mapped river's area at an outlet gauge. */
export interface PointChoices {
	hints: Map<string, PlacementHints>;
	/** The mapped river reach's area near the outlet gauge (km²), only to word a `too_large` refusal; it never places the outlet. */
	outletMappedKm2: number | null;
}

/**
 * The editor's placement choices, by key, and the outlet gauge's mapped river for wording (reach.ts nearestReach). Inside the
 * reading transaction. Every point goes on the terrain channel nearest it (place.ts); the mapped river network never moves it.
 */
export async function readPlacement(
	db: Db,
	outlet: { point: Position | null; foundIn: string | null },
	choices: { outletUseLarger?: boolean; points: readonly { featureId: string; useLarger?: boolean }[] }
): Promise<PointChoices> {
	const hints = new Map<string, PlacementHints>();
	if (choices.outletUseLarger) hints.set(OUTLET_KEY, { useLarger: true });
	for (const p of choices.points) if (p.useLarger) hints.set(p.featureId, { useLarger: true });
	const near = outlet.foundIn === 'gauge' && outlet.point ? await nearestReach(db, outlet.point) : null;
	return { hints, outletMappedKm2: near?.upstreamKm2 ?? null };
}

/** No choices: every point on its nearest terrain channel. */
export const NO_CHOICES: PointChoices = { hints: new Map(), outletMappedKm2: null };

/** The outlet's placement hints: a delineated outlet's own cell (already on the channel), else the editor's choice, else none. */
export function outletHints(foundIn: string | null, placing: PointChoices): PlacementHints | undefined {
	return foundIn === 'delineation' ? { exact: true } : placing.hints.get(OUTLET_KEY);
}

/** What a stored proposal records of how it was made. */
export interface PlanMeta {
	dataset: { label: string; fingerprint: string } | null;
	method: string;
	methodVersion: string;
}

/** The name the rest of the catchment's drains-into reads as: a unit's, or the outflow gauge's. */
const drainsName = (units: readonly StartUnit[], outletName: string, key: string | null) => (key ? (units.find((u) => u.key === key)?.name ?? 'a unit') : outletName);

/**
 * The plan from the routing (the route's, and the worker's plan job's, jobs/handlers/delineate-plan.ts): each unit's area its
 * boundary's, the order and the checks from the DEM, the dams and abstraction points to the units holding them, and the rest of
 * the catchment, drained where its flow path meets a unit first (start-17, F10). Pure.
 */
export function startPlanFrom(inputs: MapInputs, r: Subcatchments): { plan: StartPlan; meta: PlanMeta } {
	const named = new Map(inputs.points.map((p) => [p.featureId, p]));
	const warnings: string[] = [];
	const outletPlacement = placementOf(r.outlet);
	// The outlet's placement first: every unit is placed against it.
	if (inputs.outlet.point) warnings.push(...placementWarnings(inputs.outlet.name, inputs.outlet.point, outletPlacement, true));
	if (inputs.boundary && Math.abs(r.catchment.areaM2 / inputs.boundary.areaM2 - 1) > BOUNDARY_MISMATCH) {
		warnings.push(
			`The catchment above the outlet is ${km2(r.catchment.areaM2)} on the elevation model, but the boundary on the map is ${km2(inputs.boundary.areaM2)}. Each unit’s area is its own boundary’s, and the elevation model orders and checks them (only the outlet’s own piece, with no boundaries, follows it): check the outlet and the boundary.`
		);
	}
	const units: StartUnit[] = r.units.map((u) => {
		const p = named.get(u.id)!;
		const own = unitArea(p);
		return {
			key: u.id,
			featureName: p.name,
			role: u.role,
			name: p.name,
			point: u.point,
			snapDistanceM: u.snapDistanceM,
			// A unit's area and outline are its boundary's (start-16); the DEM's piece only checks it.
			areaM2: own.areaM2,
			// A gauge's whole area above it is worth showing (what it measures); a user's isn't.
			totalAreaM2: u.role === 'user' ? null : u.totalAreaM2,
			geometry: own.geometry,
			...(u.role === 'unit' ? { demAreaM2: u.areaM2 } : {}),
			drainsInto: u.drainsInto,
			drainsIntoProposed: true,
			placement: placementOf(u),
			// What drains into pans is the DEM piece's, not the boundary's: no effective area for a unit's boundary.
			...(u.role === 'unit' ? {} : { nonContributingM2: u.nonContributingM2 }),
			totalNonContributingM2: u.totalNonContributingM2
		};
	});
	// The dams and abstraction points to the units whose boundaries hold them (start-16).
	const kept = units.filter((u) => u.role === 'unit');
	const assigned = assignMembers(kept, inputs.members, inputs.boundary?.geometry ?? null);
	for (const u of kept) u.members = assigned.byUnit.get(u.key)!;
	const dropped: StartPlan['dropped'] = [
		...r.dropped.map((d) => ({ featureId: d.id, name: named.get(d.id)!.name, reason: d.reason, ...(d.placedBy ? { placement: placementOf(d) } : {}) })),
		...assigned.dropped
	];
	// A dropped point snapped beside its river: the larger channel is how to bring it in.
	for (const d of dropped) if (d.placement?.larger) warnings.push(...placementWarnings(d.name || 'A point', pointOf(named.get(d.featureId)!.geometry), d.placement));
	for (const u of units) {
		if (u.placement && u.role !== 'unit') warnings.push(...placementWarnings(u.name, pointOf(named.get(u.key)!.geometry), u.placement));
		const check = u.role === 'unit' ? boundaryCheck(u.name, u.areaM2, u.demAreaM2) : null;
		if (check) warnings.push(check);
	}
	// Beside units' boundaries, the rest is the catchment less them, with no outline (start-16), draining where its flow path
	// meets a unit first (start-17, F10).
	const rest = kept.length ? restBesideBoundaries(inputs.boundary?.areaM2 ?? r.catchment.areaM2, kept.map((u) => u.areaM2 ?? 0)) : null;
	if (rest?.warning) warnings.push(rest.warning);
	const restDrains = kept.length ? (r.restDrains ?? null) : null;
	if (restDrains && restDrains.share < REST_SHARE_WARN && restDrainsMatters(restDrains, r.catchment.areaM2)) {
		warnings.push(
			`Of the rest of the catchment (${km2(restDrains.areaM2)} on the elevation model), ${Math.round(restDrains.share * 100)} % drains into ${drainsName(units, inputs.outlet.name, restDrains.into)}, as proposed; the rest of it reaches other units first. Check where it drains on the Network, or draw its parts as units’ boundaries.`
		);
	}
	const panSentence = panWarning(r.pans, r.catchment.areaM2, [
		...r.units.map((u) => ({ name: named.get(u.id)!.name, ncM2: u.nonContributingM2 ?? 0 })),
		{ name: REST_NAME, ncM2: r.rest.nonContributingM2 }
	], !kept.length);
	if (panSentence) warnings.push(panSentence);
	const plan: StartPlan = {
		fromDem: true,
		outlet: { featureId: inputs.outlet.featureId, name: inputs.outlet.name, point: r.outlet.point, snapDistanceM: r.outlet.snapDistanceM, foundIn: inputs.outlet.foundIn, placement: outletPlacement },
		catchment: { areaM2: r.catchment.areaM2, boundaryAreaM2: inputs.boundary?.areaM2 ?? null },
		units: upstreamFirst(units),
		rest: rest
			? { name: REST_NAME, areaM2: rest.areaM2, geometry: null, members: assigned.rest, drainsInto: restDrains?.into ?? null, drainsIntoProposed: !!restDrains?.into }
			: { name: REST_NAME, areaM2: r.rest.areaM2, geometry: r.rest.geometry, nonContributingM2: r.rest.nonContributingM2, members: assigned.rest },
		pans: r.pans,
		dropped,
		warnings,
		cellSizeM: r.cellSizeM,
		zoom: r.zoom,
		windowCells: r.windowCells
	};
	return { plan, meta: { dataset: { label: r.dataset.label, fingerprint: r.dataset.fingerprint }, method: r.method, methodVersion: r.methodVersion } };
}

/** The routing request for a Start (the route's and the plan job's): the outlet, the boundary and the points with their choices. */
export function startRouting(inputs: MapInputs, placing: PointChoices): SubcatchmentRequest {
	return {
		outlet: inputs.outlet.point,
		outletHints: outletHints(inputs.outlet.foundIn, placing),
		outletMappedKm2: placing.outletMappedKm2,
		boundary: inputs.boundary?.geometry ?? null,
		points: inputs.points.map((p) => ({ id: p.featureId, role: p.role, geometry: p.geometry, damPosition: p.damPosition, ...placing.hints.get(p.featureId) }))
	};
}

/**
 * Store a Start proposal (the open one superseded), prune the old ones and audit it, as the transaction's user (an editor). 409
 * once the model has nodes, or when another proposal was stored at the same moment. `background`: the worker's plan job made it.
 */
export async function storeStartProposal(db: Db, projectId: string, plan: StartPlan, meta: PlanMeta, background = false, requestId: string | null = null): Promise<StartProposal> {
	if ((await nodeCount(db, projectId)) > 0) throw new ApiError(409, NOT_EMPTY);
	// A plan still with the worker gives way to this one (but the job's own request, `requestId`).
	await supersedePlanRequests(db, projectId, requestId);
	await db.query(`UPDATE start_proposal SET status = 'superseded' WHERE project_id = $1 AND status = 'proposed'`, [projectId]);
	const { rows } = await db
		.query<{ id: string }>(
			`INSERT INTO start_proposal (project_id, plan, from_dem, dataset, dataset_fingerprint, method, method_version, created_by)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, app_current_user_id()) RETURNING id`,
			[projectId, JSON.stringify(plan), plan.fromDem, meta.dataset?.label ?? null, meta.dataset?.fingerprint ?? null, meta.method, meta.methodVersion]
		)
		.catch((err: unknown) => {
			if ((err as { constraint?: string }).constraint === 'start_proposal_one_open_idx') {
				throw new ApiError(409, 'Another proposal for this catchment finished at the same moment; look at it, or propose again.');
			}
			throw err;
		});
	await db.query(
		`DELETE FROM start_proposal WHERE project_id = $1 AND status IN ('superseded', 'discarded') AND id NOT IN (
			SELECT id FROM start_proposal WHERE project_id = $1 AND status IN ('superseded', 'discarded') ORDER BY created_at DESC, id LIMIT $2)`,
		[projectId, START_PROPOSALS_KEPT]
	);
	const proposal = toProposal(await loadProposal(db, projectId, rows[0]!.id));
	await recordAudit(db, projectId, 'map.start_proposed', {
		proposalId: proposal.id,
		units: plan.units.length,
		dropped: plan.dropped.length,
		fromDem: plan.fromDem,
		dataset: meta.dataset?.label ?? null,
		methodVersion: meta.methodVersion,
		...(background ? { background: true } : {})
	});
	return proposal;
}
