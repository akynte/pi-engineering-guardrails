import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeConfig, normalizeOutput, RepetitionDetector, ToolTracker } from "../logic.ts";

const cfg = { windowChars: 8000, dupRatio: 0.85, memory: 2000 };
const feed = (text: string, size = 7) => {
	const d = new RepetitionDetector(cfg);
	for (let i = 0; i < text.length; i += size) if (d.push(text.slice(i, i + size))) return i;
	return -1;
};
const tc = { noteIdentical: 3, blockIdentical: 5, stopIdentical: 8, pollingFactor: 3, noteEditFailures: 3, noteSameFailure: 3, stopSameFailure: 8 };

test("repeated reasoning trips, also across awkward chunking and without punctuation", () => {
	assert.ok(feed("Hmm — the straggler is lost. Hmm. Hmm. OK, let me reconsider.\n".repeat(300)) > 0);
	assert.ok(feed("hmm ".repeat(5000), 1) > 0);
});

test("negative controls: varied prose and code never trip", () => {
	const prose = Array.from({ length: 2000 }, (_, i) => `Step ${i} checks case ${i * 7} of the table.`).join(" ");
	assert.equal(feed(prose), -1);
	const code = Array.from({ length: 400 }, (_, i) => `func h${i}() error {\n\tif err := step${i}(); err != nil {\n\t\treturn err\n\t}\n\treturn nil\n}\n`).join("");
	assert.equal(feed(code), -1);
	assert.equal(feed("Let me run the tests.\n".repeat(50)), -1, "short repetition is below the window");
});

test("identical calls are blocked only while nothing changes", () => {
	const t = new ToolTracker(tc);
	const read = () => { const v = t.before("read", { path: "a" }); if (!v.block) t.after("read", { path: "a" }, false, "x"); return v; };
	for (let i = 0; i < 4; i++) assert.equal(read().block, undefined);
	assert.match(read().block!, /blocked/);
	t.after("edit", { path: "a" }, false, "ok");
	assert.equal(read().block, undefined);
});

test("insisting on a blocked call escalates to a stop", () => {
	const t = new ToolTracker(tc);
	for (let i = 0; i < 4; i++) t.after("read", { path: "a" }, false, "x");
	const stops = [1, 2, 3, 4].map(() => t.before("read", { path: "a" }).stop);
	assert.deepEqual(stops.map(Boolean), [false, false, false, true]);
});

test("a failed edit cannot be resent unchanged", () => {
	const t = new ToolTracker(tc);
	t.after("edit", { path: "a", edits: [1] }, true, "Could not find the exact text");
	assert.match(t.before("edit", { path: "a", edits: [1] }).block!, /blocked/);
	assert.equal(t.before("edit", { path: "a", edits: [2] }).block, undefined);
});

test("polling gets higher limits", () => {
	const t = new ToolTracker(tc);
	const input = { command: "sleep 60; cat log" };
	for (let i = 0; i < 12; i++) { assert.equal(t.before("bash", input).block, undefined); t.after("bash", input, false, "running"); }
});

test("same failure across edits is noted then stopped; changed output is progress", () => {
	const t = new ToolTracker(tc);
	const run = (out: string) => { t.after("edit", { path: "a", n: Math.random() }, false, "ok"); return t.after("bash", { command: "go test" }, true, out); };
	assert.equal(run("FAIL x (0.12s)").note, undefined);
	assert.equal(run("FAIL x (0.15s)").note, undefined);
	assert.match(run("FAIL x (0.99s)").note!, /3 times/);
	assert.equal(run("FAIL y").note, undefined, "a different failure resets");
	let last; for (let i = 0; i < 7; i++) last = run("FAIL y");
	assert.match(last!.stop!, /8 times/);
});

test("counts in output are not normalized away", () => {
	assert.notEqual(normalizeOutput("3 failed in 1.2s"), normalizeOutput("2 failed in 1.2s"));
	assert.equal(normalizeOutput("ok 1.2s at 12:00:01"), normalizeOutput("ok 3s at 13:10:59"));
});

test("config rejects wrong types and unknown keys", () => {
	const bad: string[] = [];
	const out = mergeConfig({ a: 1, b: { c: 2 } }, { a: "x", b: { c: -1 }, z: 1 }, "", bad);
	assert.deepEqual(out, { a: 1, b: { c: 2 } });
	assert.equal(bad.length, 3);
});

test("compaction forgives rereading but not repeated failures", () => {
	const t = new ToolTracker(tc);
	for (let i = 0; i < 4; i++) t.after("read", { path: "a" }, false, "x");
	t.after("edit", { path: "b" }, true, "Could not find");
	t.forgetSuccesses();
	assert.equal(t.before("read", { path: "a" }).block, undefined);
	assert.ok(t.before("edit", { path: "b" }).block);
});
