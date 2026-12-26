#!/usr/bin/env node
// Lists the places in packages/engine/src with the shape of issue #973
// (docs/engine-audit.md § Day loops and kept objects): a function with a
// loop that assigns a `let` of that function, and, after the loop and in
// the same function (not in a callback inside it), an object literal a
// field of which reads that variable or a variable computed from it.
//
//   node scripts/engine/day-loop-scan.cjs            # every place
//   node scripts/engine/day-loop-scan.cjs --count    # how many
//
// It is a list for a person to classify, not a gate: it can't tell a day
// loop from a loop over twelve months, a float from a day index, or an
// object the caller keeps from one it reads and drops (the `…Over` helpers
// are on the list by design), so most of what it prints is not exposed.
// It misses an object built in the frame of a day loop from values the loop
// did not assign (run.ts landCoverSummary's per-class row was one), so read
// the function, not only the line. Tests and fixtures are left out.
//
// Needs the TypeScript compiler API, which the engine's own `typescript`
// (the native compiler) doesn't ship: it uses the frontend workspace's.
const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '../..');
const ts = require(require.resolve('typescript', { paths: [path.join(repo, 'frontend')] }));
const root = path.join(repo, 'packages/engine/src');

const files = [];
(function walk(dir) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) {
			if (e.name !== '__fixtures__') walk(p);
		} else if (/\.ts$/.test(e.name) && !/\.test\.ts$|\.d\.ts$/.test(e.name)) files.push(p);
	}
})(root);

const isFn = (n) => ts.isFunctionLike(n);
const isLoop = (n) => ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n);
const ASSIGNS = new Set([ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.EqualsToken]);
/** Whether `node` (not looking inside nested functions) reads one of `names`. */
function reads(node, names, top = node) {
	if (node !== top && isFn(node)) return false;
	if (ts.isIdentifier(node) && names.includes(node.text)) {
		const p = node.parent;
		const isName = (ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node);
		if (!isName) return true;
	}
	return ts.forEachChild(node, (c) => reads(c, names, top)) ?? false;
}

const found = [];
for (const file of files.sort()) {
	const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
	const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
	const visit = (fn) => {
		if (!fn.body) return;
		const lets = [];
		const decls = [];
		const loops = [];
		const literals = [];
		const own = (n, around) => {
			if (n !== fn.body && isFn(n)) return;
			if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
				decls.push(n);
				if (n.parent.flags & ts.NodeFlags.Let) lets.push(n);
			}
			if (isLoop(n)) {
				const loop = { node: n, assigned: new Set() };
				loops.push(loop);
				around = [...around, loop];
			}
			if (ts.isBinaryExpression(n) && ASSIGNS.has(n.operatorToken.kind) && ts.isIdentifier(n.left)) for (const l of around) l.assigned.add(n.left.text);
			if (ts.isObjectLiteralExpression(n)) literals.push(n);
			ts.forEachChild(n, (c) => own(c, around));
		};
		own(fn.body, []);
		const seen = new Set();
		for (const loop of loops) {
			// The function's `let`s the loop assigns, declared outside the loop, and what is computed from them after it.
			const names = [...loop.assigned].filter((a) => lets.some((d) => d.name.text === a && (d.pos < loop.node.pos || d.pos > loop.node.end)));
			if (!names.length) continue;
			for (const d of decls) if (d.pos > loop.node.end && d.initializer && !names.includes(d.name.text) && reads(d.initializer, names)) names.push(d.name.text);
			const literal = literals.find((l) => l.pos >= loop.node.end && reads(l, names));
			if (!literal || seen.has(literal.pos)) continue;
			seen.add(literal.pos);
			const name = fn.name?.getText() ?? (ts.isVariableDeclaration(fn.parent) ? fn.parent.name.getText() : '(callback)');
			const used = names.filter((n) => reads(literal, [n]));
			found.push(`${path.relative(root, file)}:${line(loop.node.getStart())} ${name} [${used.join(', ')}] → object at line ${line(literal.getStart())}: ${loop.node.getText().split('\n')[0].trim().slice(0, 90)}`);
		}
	};
	const all = (n) => {
		if (isFn(n)) visit(n);
		ts.forEachChild(n, all);
	};
	all(sf);
}

if (process.argv.includes('--count')) console.log(found.length);
else for (const f of found) console.log(f);
