// Deterministic check for V8 issue 547819997 (fixed by V8 commit 7d5eb1df2a72):
// Maglev deopt frames shared one HeapNumber between the objects they rebuild.
// Run: node --allow-natives-syntax --maglev docs/upstream/v8-maglev-deopt-heapnumber/check.js
// Prints "ok" (exit 0) or "BUG" (exit 1). Same shape as V8's own regression
// test, test/mjsunit/maglev/regress-547819997.js, without its test harness.
const kept = [];
// Not called while warming up, so Maglev has no feedback for this call and
// leaves it to a deopt; the literal in `make` then exists only in deopt frames.
function keep(o) {
	kept.push(o);
}
function make(depth, take) {
	const o = { x: 1.5 };
	if (depth > 0) make(depth - 1, take);
	if (take) keep(o);
}
%PrepareFunctionForOptimization(make);
make(3, false);
make(3, false);
%OptimizeMaglevOnNextCall(make);
make(3, false);
make(3, true); // four activations deopt, each rebuilding its own `o`
for (let i = 0; i < kept.length; i++) kept[i].x = i + 0.5;
const got = kept.map((o) => o.x);
const want = kept.map((_, i) => i + 0.5);
const ok = kept.length === 4 && got.every((v, i) => v === want[i]);
console.log(`${ok ? 'ok' : 'BUG'}: node ${process.versions.node}, V8 ${process.versions.v8}: wrote ${want.join(', ')} and read ${got.join(', ')}`);
process.exitCode = ok ? 0 : 1;
