// pnpm reproduce:pack <bundle.zip> [--expect <manifest hash>] [--no-run] [--json]
//
// Check an evidence pack's reproduction bundle and re-run its runs (issue #71;
// docs/evidence-pack.md § Reproduction). An assessor needs only the bundle
// (downloaded from the pack's page, or handed over with the application) and
// this repository at the engine the runs were made with (the bundle's
// README.md says which): no database, no account, no network.
//
// It checks every file against bundle.json, the manifest against the pack's
// hash (and, with --expect, against the hash the public verify lookup
// returned), the inputs and stored results against the manifest, and then
// re-runs each run from its stored inputs and compares the results digest
// (engine evidence/bundle.ts checkPackBundle). For a bundle-2 bundle it also
// re-derives the full-allocation pair behind page 1's headline board (the
// baseline input at fullAllocation, scenario.json's ops on it), re-runs it and
// checks both results digests, the board and the authorised volume's mix as
// at the baseline (issue #523 G2); an older pack's bundle says the headline
// isn't included and verifies as it did. For a bundle-3 bundle whose § 4
// combined row reads a cumulative assessment, it checks the assessment's
// members (their ops against their hashes) and stored report against the
// manifest's combined section, and re-runs it: each application alone and all
// together (combineScenarios), the dams' firm yields and assurance, and the
// background at full allocation when it had one (`assessment`,
// `inputs:background`, `reproduce:combined`, `reproduce:dams`,
// `reproduce:background`); an older bundle says the combined row isn't
// included. Each mitigation alternative page 1 assesses (bundle-3,
// evidence-26) is checked against the manifest, its input against the
// baseline's with its ops, its page-1 cells read from its run's summary
// against its stored results (`alternative:<n>`), and re-run
// (`reproduce:alternative:<n>`). --no-run stops before the re-run. The pack is
// named only once the files and manifest check (until then bundle.json's
// claim isn't shown), and without --expect the output says the hash wasn't
// compared with the verify lookup. Output escapes control characters. Exits 0 when everything matches, 1 on any mismatch, 2 on a usage
// error, an unreadable file or a Node it won't re-run on. --json prints the checks as JSON instead.
//
// The Node floor (issue #973, engine-audit.md V2): a Node without V8 commit
// 7d5eb1df2a72 (before 24.23.0) can miscompile the model's day loops, so a
// re-run on it can give other figures than the stored ones for no fault of
// the pack's. The verdict here is an exit code and a NOT reproduced line that
// an assessor, or a script reading --json, takes as being about the pack; a
// warning printed above a false one would not change either. So a re-run on
// such a Node is refused (exit 2, nothing checked, never 1), and --no-run,
// which runs no model, still checks the files and says which Node it was on.
// The floor is scripts/guards/check_node_floor.mjs's, the one the repo's own
// pins are held to.
//
// Run through the backend's tsx (root package.json `reproduce:pack`); a
// relative path is taken from where you typed the command (pnpm's INIT_CWD).
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPackBundle, type BundleCheckResult } from '../../packages/engine/src/evidence/bundle';
// @ts-ignore a dependency-free .mjs guard with no types: hasFix(version) is true, false, or null for a version it can't read.
import { hasFix, NODE_FLOOR } from '../guards/check_node_floor.mjs';

/** Whether this Node carries the V8 fix a re-run needs (issue #973); only a clear yes counts. */
const nodeCanRerun = (version: string): boolean => (hasFix as (v: string) => boolean | null)(version) === true;

/** Why a re-run is refused on this Node, and what to do. */
export const refusal = (version: string) =>
	`This is Node ${version}. Re-running an evidence pack needs Node ${NODE_FLOOR as string} or a later Node 24: an older one can miscompile the model's day loops (issue #973, docs/engine-audit.md V2), so a re-run on it could differ from the pack's stored results for no fault of the pack's. Nothing was checked. Install that Node (.tool-versions names the release) and run this again, or add --no-run to check the files and the manifest without re-running.\n`;

export const USAGE = 'usage: pnpm reproduce:pack <bundle.zip> [--expect <manifest hash>] [--no-run] [--json]';

export interface ReproduceArgs {
	file: string;
	expect: string | null;
	rerun: boolean;
	json: boolean;
}

/** The command line, or why it can't be read. */
export function parseArgs(argv: readonly string[]): ReproduceArgs | { error: string } {
	const out: ReproduceArgs = { file: '', expect: null, rerun: true, json: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === '--no-run') out.rerun = false;
		else if (a === '--json') out.json = true;
		else if (a === '--expect') {
			const v = argv[++i]?.trim().toLowerCase();
			if (!v || !/^[0-9a-f]{64}$/.test(v)) return { error: '--expect takes the pack’s manifest hash: 64 hex digits, as the verify lookup returns it' };
			out.expect = v;
		} else if (a.startsWith('-')) return { error: `unknown option ${a}` };
		else if (out.file) return { error: 'one bundle at a time' };
		else out.file = a;
	}
	if (!out.file) return { error: 'name the bundle (.zip)' };
	return out;
}

/**
 * Text from the bundle (a check's detail quotes run ids, labels, hashes it claims) as it may reach a terminal:
 * control characters and bidirectional overrides escaped, so a hostile bundle can't rewrite the lines above it
 * or print a verdict of its own.
 */
export const printable = (s: string) =>
	s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Why a bundle's pack couldn't be confirmed, from the first check that stopped it. */
const UNCHECKED: Record<string, string> = {
	archive: "its archive or bundle.json can't be read (archive check below)",
	files: "a file doesn't match its SHA-256 in bundle.json",
	manifest: "its manifest isn't the pack's (manifest check below)",
	structure: 'it is malformed (structure check below)'
};

/**
 * The result for a person: which pack (only once checked), each check, then the verdict. `expect` is the
 * --expect hash, if given: without it the manifest hash is only the one the bundle names for itself.
 */
export function formatResult(r: BundleCheckResult, file: string, expect: string | null = null): string {
	const lines: string[] = [];
	if (r.pack) lines.push(`Evidence pack ${r.pack.shortCode}, version ${r.pack.version} (manifest SHA-256 ${r.pack.manifestSha256})`);
	else {
		// bundle.json's pack is a claim until its files and manifest check: never printed as which pack this is.
		const stop = r.checks.find((c) => !c.ok && c.id in UNCHECKED);
		lines.push(stop ? `Reproduction bundle ${file} could not be checked: ${UNCHECKED[stop.id]}, so the pack bundle.json names is not shown.` : `Reproduction bundle ${file}`);
	}
	const width = Math.max(...r.checks.map((c) => c.id.length));
	for (const c of r.checks) lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'}  ${c.id.padEnd(width)}  ${c.detail}`);
	const other = [...new Set(r.engine.runs)].filter((v) => v !== r.engine.here);
	if (other.length) lines.push(`Note: the runs were made with engine ${other.join(', ')}; this checkout is engine ${r.engine.here}. Check out that engine (README.md) to re-run them.`);
	if (r.headline === 'older') lines.push('Note: headline not included (older pack): the board against full authorised use on page 1 is not re-run; the runs above are.');
	if (r.combined === 'older') lines.push('Note: combined row not included (older bundle): the cumulative assessment § 4’s combined row reads is not in this bundle, so that row is not re-run; the runs above are.');
	if (r.pack && !expect)
		lines.push(
			`Not compared with the verify lookup: the bundle is consistent with itself, but only --expect <manifest hash from /verify/${r.pack.shortCode}> (or matching that short code against the one printed on the pack) shows it is the pack you were given.`
		);
	const failed = r.checks.filter((c) => !c.ok).length;
	const reran = r.checks.some((c) => c.id.startsWith('reproduce:'));
	const alternatives = r.checks.filter((c) => /^reproduce:alternative:\d+$/.test(c.id)).length;
	const also = [
		...(alternatives ? [alternatives === 1 ? 'the alternative page 1 sets beside the application' : `the ${alternatives} alternatives page 1 sets beside the application`] : []),
		...(r.headline === 'checked' ? ['the headline pair at full allocation'] : []),
		...(r.combined === 'checked' ? ['the cumulative assessment behind § 4’s combined row'] : [])
	];
	lines.push(
		r.ok
			? reran
				? also.length
					? `Reproduced: every file matches, each run re-runs to the same results, and so ${also.length === 1 && alternatives < 2 ? 'does' : 'do'} ${also.join(' and ')}.`
					: 'Reproduced: every file matches, and each run re-runs to the same results.'
				: 'Checked: every file matches its hash and the manifest (not re-run: --no-run).'
			: `NOT reproduced: ${failed} check${failed === 1 ? '' : 's'} failed.`
	);
	return lines.map(printable).join('\n');
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** The command; returns its exit code. `env.INIT_CWD` (pnpm) is where a relative path is taken from. */
export async function main(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	write: (s: string) => void = (s) => process.stdout.write(s),
	nodeVersion: string = process.versions.node
): Promise<number> {
	const args = parseArgs(argv);
	if ('error' in args) {
		write(`${args.error}\n${USAGE}\n`);
		return 2;
	}
	const canRerun = nodeCanRerun(nodeVersion);
	if (args.rerun && !canRerun) {
		write(refusal(printable(nodeVersion)));
		return 2;
	}
	const path = resolve(env.INIT_CWD ?? process.cwd(), args.file);
	let bytes: Uint8Array<ArrayBuffer>;
	try {
		bytes = new Uint8Array(await readFile(path));
	} catch (e) {
		write(`can't read ${path}: ${e instanceof Error ? e.message : String(e)}\n`);
		return 2;
	}
	const result = await checkPackBundle(bytes, { hash: sha256, rerun: args.rerun, ...(args.expect ? { expectManifestSha256: args.expect } : {}) });
	// --json: `pack` is null unless checked (as in the text), and `expectManifestSha256` says whether it was held to the verify lookup's hash.
	write(
		args.json
			? `${JSON.stringify({ file: path, bundleSha256: sha256(bytes), expectManifestSha256: args.expect, node: { version: nodeVersion, floor: NODE_FLOOR as string, canRerun }, ...result }, null, 2)}\n`
			: `${formatResult(result, path, args.expect)}\nBundle SHA-256: ${sha256(bytes)}\n${
					canRerun ? '' : `Note: this is Node ${printable(nodeVersion)}, without the V8 fix a re-run needs (Node ${NODE_FLOOR as string} or a later Node 24, issue #973); the files were checked, and nothing was re-run.\n`
				}`
	);
	return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exitCode = await main(process.argv.slice(2));
}
