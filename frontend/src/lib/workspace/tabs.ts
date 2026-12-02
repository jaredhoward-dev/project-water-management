// Which workspace tabs each role is shown (issue #6, followups.md § Roles and
// what each member sees). Presentation only: RLS still lets a viewer read every
// input, so a hidden tab still opens from a deep link (`?tab=settings`) and
// nothing is hidden "for privacy" here. Data a role must not see needs RLS.
//
// One entry per tab. Adding a tab is one line in TAB_GROUP; the page decides
// the order and which tabs it renders, and passes those ids in.
import type { Role } from '#lib/api/types.js';

/**
 * - `core`: every member sees it (Overview, results, data).
 * - `inputs`: the model inputs. Editors and owners see them; a viewer sees
 *   them behind "Show model inputs".
 * - `assess`: the assessors' work (the Applications list, WP-3.3). Editors
 *   and owners only; the API refuses a viewer anyway.
 */
export type TabGroup = 'core' | 'inputs' | 'assess';

export const TAB_GROUP = {
	overview: 'core',
	network: 'inputs',
	// The catchment map (issue #288, WP-3.12): the boundary, parcels, dams and gauges on a basemap, and areas from polygons.
	// Core since #326 (D3): it becomes a results view too (A1, where each unit is short), read by viewers; its edit tools stay editors'.
	map: 'core',
	crops: 'inputs',
	transfers: 'inputs',
	series: 'core',
	// Every warning and problem in the project, each with its fix (issue #611): the data checks' flagged periods, the
	// run's warnings, the model's and the settings' problems, failing feeds, data behind, runs an erratum may affect.
	// A row of its own after Data, its count of open items beside it. Core: a viewer reads the list; its decisions
	// are an editor's.
	warnings: 'core',
	settings: 'inputs',
	// Fitting the runoff parameters and judging the fit, on one page (issue #586): core, as viewers read the fit's
	// results on Runs & results today; its fit controls are editors', as the Map's edit tools are.
	calibration: 'core',
	runs: 'core',
	// One run's river against its EWR (issue #17, option A): the Runs tab's River & Reserve group, moved; named EWR
	// since issue #558 (?tab=ewr and ?tab=reserve open it too), the id kept so saved section choices still hold.
	river: 'core',
	// The five planning outputs of issue #53 on one page for one run (docs/ui.md § Outputs): each is still on its own
	// page too (EWR, Hydrological units, the impact report). Core: viewers read them; their run controls are editors'.
	outputs: 'core',
	// Each unit's supply against its demand, curtailment and assurance of supply for a run (issue #17 option A · Outcomes): anyone who can read runs.
	supply: 'core',
	// Each dam's level and storage in the latest run (issue #17 option A · Outcomes): anyone who can read runs.
	dams: 'core',
	// Two runs side by side (the /compare page's view, issue #17): anyone who can read runs. LINKED_ONLY since issue
	// #611 gave its row to Warnings: it opens from Runs & results and Scenarios.
	compare: 'core',
	// Viewers can read scenarios (and compare them with the base run).
	scenarios: 'core',
	// Registered volumes vs modelled use (WP-3.10): viewers read volumes, not names.
	allocations: 'core',
	// What the project is and who can open it (issue #17 option A): the model's facts, details, import
	// record, notes, team, members, farmers and share links, moved from below the Summary's first screen.
	project: 'core',
	// Submitted applications, for the assessors to decide (WP-3.3).
	applications: 'assess',
	// The change log of the inputs, with restore actions a viewer can't use.
	history: 'inputs',
	// Every restriction the WUA published and every change to its notice (the decision log, docs/ui.md § Restriction
	// log): core, read by viewers (the CMA's member too); the API refuses farmers. LINKED_ONLY: it opens from the
	// Publication panel.
	restrictions: 'core'
} as const satisfies Record<string, TabGroup>;

export type TabId = keyof typeof TAB_GROUP;

/**
 * Each tab's name, as the workspace's sidebar and the help pages show it
 * (lib/help/guides.ts TAB_TITLES picks from this), so a rename is one line.
 */
export const TAB_LABELS: Record<TabId, string> = {
	overview: 'Summary',
	network: 'Network',
	map: 'Map',
	crops: 'Crops & demand',
	transfers: 'Transfers',
	series: 'Data',
	warnings: 'Warnings',
	settings: 'Model settings',
	calibration: 'Calibration',
	runs: 'Runs & results',
	river: 'EWR',
	outputs: 'Outputs',
	supply: 'Hydrological units',
	dams: 'Dams',
	compare: 'Compare runs',
	scenarios: 'Scenarios',
	allocations: 'Allocations',
	project: 'Project',
	applications: 'Applications',
	history: 'History',
	restrictions: 'Restriction log'
};

/** Every known tab, in workflow order. */
export const ALL_TABS = Object.keys(TAB_GROUP) as TabId[];

/**
 * Tabs reached from a link on another page rather than listed in the sidebar:
 * while one is open the sidebar shows it in its place (stripTabs, NAV_SECTIONS
 * order). Compare runs (issue #611) opens from Runs & results' Compare runs
 * and Compare with published and from Scenarios, and shows under Runs &
 * results while open: it gave its row to Warnings, as the sidebar's budget is
 * full since Calibration took its last row (app-sidebar.spec.ts). A saved
 * hidden-sections list that names it is harmless: hiddenTabs only counts tabs
 * the sidebar lists. The Map was one too (issue #288) until it got a row of
 * its own (#326 D3), and Warnings while it was new. The Restriction log
 * opens from the Publication panel (Runs & results) and shows under Review.
 */
export const LINKED_ONLY: readonly TabId[] = ['compare', 'restrictions'];

/** The tab that can never be hidden: the project's landing page. */
export const ALWAYS_SHOWN: TabId = 'overview';

/**
 * Whether a viewer sees the model-input tabs before turning the toggle on.
 * A client question (followups.md), so a single constant: flip it here.
 */
export const VIEWER_SEES_MODEL_INPUTS_BY_DEFAULT = false;

/**
 * The sections hidden from the sidebar until a person chooses their own
 * (their saved `hiddenTabs` is null: never chosen, or "Reset to default"):
 * the ones most days don't need. History is the model's change log and
 * Applications the licensing inbox. Each still opens from a link and is one
 * tick away in Choose sections. Allocations (the registered-volume
 * comparison) was hidden too until issue #444, when the client looked for it
 * in the sidebar and couldn't find it, so it shows by default now. A person
 * who already chose their sections keeps their choice.
 */
export const DEFAULT_HIDDEN_TABS: readonly TabId[] = ['applications', 'history'];

/**
 * Whether the section header shows an editor **Add data** (the time-series
 * upload, series/AddDataDialog.svelte), and whether a file dropped on the page
 * opens it (issue #601). Only where a rain, flow or A-pan series is what the
 * page asks for: the Summary (its checklist asks for rain, and the project
 * list's `?add=data` lands there), Data (the series themselves), Model
 * settings (unit rain stations, PE from the A-pan), Calibration (observed
 * flow) and Crops & demand (demand reads the daily A-pan). Elsewhere it misled:
 * on Allocations it read as the way to add volumes, beside its own + Add
 * volume. A Record, so a new tab must choose.
 */
export const TAB_ADDS_DATA: Readonly<Record<TabId, boolean>> = {
	overview: true,
	network: false,
	map: false,
	crops: true,
	transfers: false,
	series: true,
	// Its fixes link to the page that fixes them (Add data goes to Data, `?tab=series&add=data`).
	warnings: false,
	settings: true,
	calibration: true,
	runs: false,
	river: false,
	outputs: false,
	supply: false,
	dams: false,
	compare: false,
	scenarios: false,
	allocations: false,
	project: false,
	applications: false,
	history: false,
	restrictions: false
};

/** True when tab `id` shows Add data (TAB_ADDS_DATA); an unknown id doesn't. */
export function addsData(id: string): boolean {
	return Object.hasOwn(TAB_ADDS_DATA, id) && TAB_ADDS_DATA[id as TabId];
}

/** The tabs that show Add data, in workflow order: where a refused drop points. */
export const ADD_DATA_TABS: readonly TabId[] = ALL_TABS.filter((id) => TAB_ADDS_DATA[id]);

/** What a file dropped on a tab without Add data says (the notice line): which pages take it. */
export const REFUSED_DROP_TEXT = `This page doesn’t take files. To add data, drop the file on ${(() => {
	const names = ADD_DATA_TABS.map((id) => TAB_LABELS[id]);
	return `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
})()}.`;

/**
 * Each page's guide on /help (lib/help/guides.ts), linked as "How this page
 * works" from its section header. Ids only, so the workspace never loads the
 * guides' text; guides.test.ts checks each id exists and points back here.
 */
export const TAB_GUIDE: Readonly<Record<TabId, string>> = {
	overview: 'the-whole-process',
	network: 'build-the-network',
	map: 'map-page',
	crops: 'set-up-crops-and-demand',
	transfers: 'add-a-transfer',
	series: 'add-data',
	warnings: 'warnings-page',
	settings: 'model-settings-page',
	calibration: 'calibration-page',
	runs: 'run-and-read-results',
	river: 'river-page',
	outputs: 'outputs-page',
	supply: 'units-page',
	dams: 'dams-page',
	compare: 'compare-runs',
	scenarios: 'scenarios-page',
	allocations: 'allocations-page',
	project: 'project-page',
	applications: 'applications-page',
	history: 'history-page',
	restrictions: 'restriction-log-page'
};

/**
 * What a section hidden by default is for, shown beside its name in Choose
 * sections: a hidden section's name alone doesn't say whether to turn it on
 * (an "Applications" tick meant nothing to someone who had never met a
 * licence application). tabs.test.ts keeps one for each DEFAULT_HIDDEN_TABS.
 */
export const TAB_HINTS: Readonly<Partial<Record<TabId, string>>> = {
	allocations: 'registered water-use volumes against modelled use',
	applications: 'water-use licence applications to assess and decide',
	history: 'every change to the model, who made it and when'
};

/** The sections a person hides: their own choice, or the default when they never made one (null). */
export function hiddenChoice(stored: readonly string[] | null | undefined): readonly string[] {
	return stored ?? DEFAULT_HIDDEN_TABS;
}

export interface TabPrefs {
	/** A viewer's "Show model inputs" toggle. Undefined → the default above. */
	showModelInputs?: boolean;
	/**
	 * The sections this person hid from their sidebar (their own choice, kept
	 * in their account's preferences: `user.preferences.hiddenTabs`). Within
	 * what the role sees; the Summary is never hidden. Ids the role doesn't
	 * see, or no tab has, are ignored.
	 */
	hidden?: readonly string[];
}

/**
 * A role that reads the workspace without changing the model: a viewer, or an
 * analyst (issue #960), who also makes and runs scenarios. Both see the same
 * tabs.
 */
const readsOnly = (role: Role | null | undefined): boolean => role === 'viewer' || role === 'analyst';

/** True when this role gets the "Show model inputs" toggle at all. */
export function hasModelInputsToggle(role: Role | null | undefined): boolean {
	return readsOnly(role);
}

function groupOf(id: string): TabGroup {
	// A tab this table doesn't know yet counts as an input: shown to editors
	// and owners, and to viewers only behind the toggle.
	return Object.hasOwn(TAB_GROUP, id) ? TAB_GROUP[id as TabId] : 'inputs';
}

/**
 * The tabs to show, in the order of `rendered` (the tabs the page renders,
 * all known tabs by default). Owners and editors see every tab. A viewer or
 * an analyst sees the core tabs, plus the model inputs when
 * `prefs.showModelInputs` is on.
 * A LINKED_ONLY tab is never in the list (it opens from its links).
 * Anyone else (a farmer, whom the workspace redirects to the farm view, an
 * applicant, whom it shows the Applicant view, or no role yet) sees Overview
 * only. Then the sections the person hid themselves (`prefs.hidden`) go.
 * Overview is always included when rendered.
 */
export function visibleTabs<T extends string = TabId>(
	role: Role | null | undefined,
	prefs: TabPrefs = {},
	rendered: readonly T[] = ALL_TABS as readonly string[] as readonly T[]
): T[] {
	const seesInputs =
		role === 'owner' ||
		role === 'editor' ||
		(readsOnly(role) && (prefs.showModelInputs ?? VIEWER_SEES_MODEL_INPUTS_BY_DEFAULT));
	const seesCore = role === 'owner' || role === 'editor' || readsOnly(role);
	const assesses = role === 'owner' || role === 'editor';
	const hidden = prefs.hidden ?? [];
	return rendered.filter((id) => {
		if (id === ALWAYS_SHOWN) return true;
		if ((LINKED_ONLY as readonly string[]).includes(id)) return false;
		if (hidden.includes(id)) return false;
		const g = groupOf(id);
		return g === 'inputs' ? seesInputs : g === 'assess' ? assesses : seesCore;
	});
}

/**
 * The sections a person hid that their role would show here (`roleTabs`,
 * `visibleTabs` without `hidden`), in that order: the "Hidden (n)" menu's
 * count. A hidden id the role doesn't see here isn't counted (it is kept for
 * the catchments where it does).
 */
export function hiddenTabs<T extends string>(roleTabs: readonly T[], hidden: readonly string[] | undefined): T[] {
	return roleTabs.filter((id) => id !== ALWAYS_SHOWN && (hidden ?? []).includes(id));
}

/**
 * `hidden` with `id` hidden or shown again, as the account stores it: each id
 * once, never the Summary.
 */
export function withTabHidden(hidden: readonly string[] | undefined, id: string, hide: boolean): string[] {
	const rest = (hidden ?? []).filter((x) => x !== id && x !== ALWAYS_SHOWN);
	return hide && id !== ALWAYS_SHOWN ? [...rest, id] : rest;
}

/**
 * Whether `role` may open tab `id` at all, from a link as well as the
 * sidebar. Hiding is presentation (a viewer's hidden model inputs still open
 * from a deep link), except for the assessors' tabs, which the API refuses a
 * viewer: an old or shared `?tab=applications` link lands on the Summary
 * instead of an error.
 */
export function canOpenTab(role: Role | null | undefined, id: string): boolean {
	return groupOf(id) !== 'assess' || role === 'owner' || role === 'editor';
}

/**
 * The strip's tabs: `visible`, plus the open tab when a deep link opened one
 * that is hidden, in its `rendered` place, so the strip always shows where you
 * are (and the tab body's aria-labelledby has its tab). `keep` are hidden
 * tabs that must show anyway: the model tabs with problems to fix before a
 * save, so their link and its problem dot are never out of reach.
 */
export function stripTabs<T extends string>(visible: readonly T[], open: T, rendered: readonly T[], keep: readonly T[] = []): T[] {
	const extra = [open, ...keep].filter((id) => rendered.includes(id) && !visible.includes(id));
	if (!extra.length) return [...visible];
	return rendered.filter((id) => extra.includes(id) || visible.includes(id));
}

/**
 * The sidebar's sections: the review work, then what the model is made of,
 * then what it produced, the order the operator asked for on 2026-10-05
 * (before that Outcomes led, issue #17's option A and issue #162). A project
 * still opens on its Summary, now at the top of Outcomes, and Help's "Getting
 * around a project" lists the sections in this order. Purely layout: which
 * tabs a role sees is still `visibleTabs`, and the URLs stay `?tab=<id>`.
 */
export const NAV_SECTIONS = [
	{ id: 'review', label: 'Review', tabs: ['project', 'applications', 'history', 'restrictions'] },
	// Calibration after Settings (issue #586): fitting the runoff parameters is the last step of building the model.
	{ id: 'model', label: 'Build the model', tabs: ['network', 'map', 'crops', 'transfers', 'series', 'warnings', 'settings', 'calibration'] },
	// Outputs after EWR (the planning outputs, three of which are EWR's tools as well).
	{ id: 'outcomes', label: 'Outcomes', tabs: ['overview', 'river', 'outputs', 'supply', 'runs', 'compare', 'dams', 'scenarios', 'allocations'] }
] as const satisfies readonly { id: string; label: string; tabs: readonly TabId[] }[];

export type NavSectionId = (typeof NAV_SECTIONS)[number]['id'];

export interface NavSection<T extends string> {
	id: NavSectionId;
	label: string;
	tabs: T[];
}

/**
 * `shown` split into the sidebar's sections, in section order and, inside a
 * section, in `NAV_SECTIONS` order. Empty sections are dropped. A tab no
 * section lists goes at the end of "Build the model", as `groupOf` counts an
 * unknown tab as an input.
 */
export function navSections<T extends string>(shown: readonly T[]): NavSection<T>[] {
	const known = new Set<string>(NAV_SECTIONS.flatMap((s) => s.tabs));
	return NAV_SECTIONS.map((s) => {
		const listed = (s.tabs as readonly string[]).filter((id) => shown.includes(id as T)) as T[];
		const extra = s.id === 'model' ? shown.filter((id) => !known.has(id)) : [];
		return { id: s.id, label: s.label, tabs: [...listed, ...extra] };
	}).filter((s) => s.tabs.length > 0);
}
