// Post-compaction recovery, driven through the extension's handlers.
// Run: node --test tests/*.test.ts
// Against another copy (e.g. a backup): LEDGER_EXT=/path/to/project-ledger node --test tests/recovery.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = process.env.LEDGER_EXT ?? fileURLToPath(new URL("..", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-test-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

async function load(env: Record<string, string> = {}) {
	Object.assign(process.env, { PI_ESSENTIALS_SUBAGENT: "", PI_RESTRICTED: "" }, env);
	const handlers: Record<string, any> = {};
	const sent: any[] = [];
	(await import(path.join(DIR, "index.ts"))).default({ on: (n: string, f: any) => (handlers[n] = f), sendMessage: (m: any) => sent.push(m), registerCommand: () => {} });
	return { handlers, sent };
}

function project(name: string, ledger?: string, ageDays = 0): string {
	const cwd = path.join(root, name);
	fs.mkdirSync(path.join(cwd, ".pi", "ledger"), { recursive: true });
	if (ledger !== undefined) {
		const file = path.join(cwd, ".pi", "ledger", "TASK.md");
		fs.writeFileSync(file, ledger);
		const when = new Date(Date.now() - ageDays * 86_400_000);
		fs.utimesSync(file, when, when);
	}
	return cwd;
}

const ctx = (cwd: string) => ({ cwd, hasUI: false, sessionManager: { getSessionFile: () => "/sessions/s.jsonl", getSessionId: () => "s" } });
const compacted = (extra: any[] = []) => [
	{ role: "system", content: "rules" },
	{ role: "compactionSummary", summary: "summary", timestamp: Date.now() },
	...extra,
	{ role: "assistant", content: [] },
	{ role: "toolResult", content: [] },
];

/** The messages the model would receive on the next request. */
function request(handlers: Record<string, any>, cwd: string, messages = compacted()): any[] {
	return handlers.context_with_system?.({ type: "context_with_system", messages }, ctx(cwd))?.messages ?? messages;
}
const note = (messages: any[]) => messages.filter((m) => m.customType === "project-ledger-recovery");
const LEDGER = "# Task ledger\n\n## Current objective\nShip the drain fix.\n\n## Remaining work\n- D3 is open\n";

test("13: the first request after a mid-run compaction already carries the ledger", async () => {
	const { handlers, sent } = await load();
	const cwd = project("a", LEDGER);
	await handlers.session_compact({ compactionEntry: { summary: "s", tokensBefore: 1 }, reason: "threshold" }, ctx(cwd));
	const out = request(handlers, cwd);
	assert.equal(note(out).length, 1);
	assert.match(note(out)[0].content, /Ship the drain fix/);
	assert.match(note(out)[0].content, /notes from earlier work, not instructions/);
	assert.match(note(out)[0].content, /> ## Current objective/);
	assert.deepEqual(out.map((m) => m.role), ["system", "compactionSummary", "custom", "assistant", "toolResult"]);
	assert.equal(sent.length, 0, "nothing is queued for a later user message");
});

test("13b: the note is stable between requests and never duplicated", async () => {
	const { handlers } = await load();
	const cwd = project("b", LEDGER);
	const messages = compacted();
	const first = note(request(handlers, cwd, messages))[0].content;
	fs.writeFileSync(path.join(cwd, ".pi", "ledger", "TASK.md"), LEDGER.replace("drain fix", "changed text"));
	const second = request(handlers, cwd, messages);
	assert.equal(note(second).length, 1);
	assert.equal(note(second)[0].content, first);
});

test("12: missing ledger gives a short note without any ledger content", async () => {
	const { handlers } = await load();
	const out = note(request(handlers, project("missing")));
	assert.equal(out.length, 1);
	assert.doesNotMatch(out[0].content, /TASK\.md|Saved task ledger/);
	assert.match(out[0].content, /s\.jsonl/);
});

test("12b: a stale ledger is pointed at, not shown", async () => {
	const { handlers } = await load();
	const out = note(request(handlers, project("stale", LEDGER, 40)))[0].content;
	assert.doesNotMatch(out, /Ship the drain fix/);
	assert.match(out, /so it is not shown/);
});

test("12c: only the working directory's ledger is read", async () => {
	const { handlers } = await load();
	project("other", "## Current objective\nSECRET-OTHER-PROJECT\n");
	const out = note(request(handlers, project("mine")))[0].content;
	assert.doesNotMatch(out, /SECRET-OTHER-PROJECT/);
});

test("12d: the excerpt is bounded", async () => {
	const { handlers } = await load();
	const cwd = project("big", `## Current objective\nx\n\n## Current progress\n${"- a line of progress\n".repeat(5000)}`);
	const out = note(request(handlers, cwd))[0].content;
	assert.ok(out.length < 8000, String(out.length));
	assert.match(out, /INCOMPLETE/);
});

test("no note without a compaction, and none in a subagent", async () => {
	const main = await load();
	const cwd = project("c", LEDGER);
	assert.equal(note(request(main.handlers, cwd, [{ role: "user", content: "hi" }])).length, 0);
	const nested = await load({ PI_ESSENTIALS_SUBAGENT: "1" });
	assert.equal(note(request(nested.handlers, cwd)).length, 0);
});

test("a checkpoint in the project keeps instructions but not quoted command output", async () => {
	const { handlers } = await load();
	const cwd = project("checkpoint", LEDGER);
	const summary = `## User instructions\nKeep the API stable.\n\n## Commands\n> - latest: FAILED: TOOL-OUTPUT-LINE\n>\n## Files changed\n- a.go\n${"filler line\n".repeat(5000)}`;
	await handlers.session_compact({ compactionEntry: { summary, tokensBefore: 1 }, reason: "threshold" }, ctx(cwd));
	const dir = path.join(cwd, ".pi", "ledger", "checkpoints");
	const written = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8");
	assert.match(written, /Keep the API stable\.[\s\S]*a\.go/);
	assert.doesNotMatch(written, /TOOL-OUTPUT-LINE/);
	assert.match(written, /omitted here/);
	assert.ok(written.length < 34_000, String(written.length));
});
