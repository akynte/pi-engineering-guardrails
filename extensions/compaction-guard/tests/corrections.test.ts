// Regression tests for the six defects confirmed by the live evaluation, plus pressure and robustness checks.
// Synthetic histories only: they say what reaches the model, not what a model does with it.
// Against another copy: GUARD_DIR=/path/to/compaction-guard node --test tests/corrections.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "guard-fix-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.PI_COMPACTION_AUDIT = path.join(root, "audit.jsonl");
delete process.env.PI_COMPACTION_RETRY_BUDGET;
const DIR = process.env.GUARD_DIR ?? fileURLToPath(new URL("..", import.meta.url));
const extension = (await import(path.join(DIR, "index.ts"))).default;

function load() {
	const handlers: Record<string, any> = {};
	extension({ on: (name: string, fn: any) => (handlers[name] = fn) });
	return handlers;
}
const forced = load();

const WINDOW = { contextWindow: 655360, maxTokens: 32768 };
const SETTINGS = { enabled: true, reserveTokens: 155360, keepRecentTokens: 60000 };

class Session {
	entries: any[] = [];
	private n = 0;
	private from = 0;
	summary = "";
	cwd: string;
	constructor(cwd = fs.mkdtempSync(path.join(root, "p-"))) {
		this.cwd = cwd;
	}
	push(entry: any) {
		const id = `e${++this.n}`;
		this.entries.push({ id, parentId: this.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), ...entry });
		return id;
	}
	message(message: any) {
		return this.push({ type: "message", message: { timestamp: Date.now(), ...message } });
	}
	user(text: string) {
		return this.message({ role: "user", content: [{ type: "text", text }] });
	}
	say(text: string) {
		return this.message({ role: "assistant", content: [{ type: "text", text }] });
	}
	call(name: string, args: any, result?: string, isError = false) {
		const callId = `c${this.n}`;
		this.message({ role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }] });
		if (result === undefined) return callId;
		return this.message({ role: "toolResult", toolCallId: callId, toolName: name, isError, content: [{ type: "text", text: result }] });
	}
	bash(command: string, output = "", exit = 0) {
		return this.call("bash", { command }, exit ? `${output}\n\nCommand exited with code ${exit}` : output, exit !== 0);
	}
	edit(file: string) {
		return this.call("edit", { path: file, edits: [] }, "ok");
	}
	review(report: string) {
		return this.call("subagent", { agent: "reviewer", task: "review" }, report);
	}
	/** Compact with everything pushed by `retained` staying verbatim after the cut. */
	compact(opts: { window?: any; settings?: any; retained?: () => void; handlers?: any } = {}): string {
		const keptId = this.say("retained tail");
		opts.retained?.();
		const at = this.entries.findIndex((e) => e.id === keptId);
		const messages = this.entries.slice(this.from, at).filter((e) => e.type === "message").map((e) => e.message);
		process.env.PI_COMPACTION_SUMMARY_CHARS = "";
		const result = (opts.handlers ?? forced).session_before_compact(
			{
				preparation: { messagesToSummarize: messages, turnPrefixMessages: [], previousSummary: this.summary || undefined, firstKeptEntryId: keptId, tokensBefore: 500_001, settings: opts.settings ?? SETTINGS },
				branchEntries: [...this.entries],
				reason: "threshold",
				signal: new AbortController().signal,
			},
			{ model: opts.window ?? WINDOW, thinkingLevel: "xhigh", cwd: this.cwd, sessionManager: { getSessionId: () => "t", getSessionFile: () => "/sessions/t.jsonl" } },
		);
		if (!result) return "";
		this.from = at;
		this.summary = result.compaction.summary;
		this.push({ type: "compaction", summary: this.summary, firstKeptEntryId: keptId, fromHook: true });
		return this.summary;
	}
}

// These small histories would take the model path; force the path a 500K compaction takes.
process.env.PI_COMPACTION_RETRY_BUDGET = "0";
const extensionForced = (await import(path.join(DIR, "index.ts") + "?forced")).default;
for (const k of Object.keys(forced)) delete forced[k];
extensionForced({ on: (name: string, fn: any) => (forced[name] = fn) });

const section = (summary: string, title: string) => {
	const at = summary.indexOf(`\n## ${title}`);
	if (at < 0) return "";
	const end = summary.indexOf("\n## ", at + 4);
	return summary.slice(at, end < 0 ? undefined : end);
};
const checks = (s: string) => section(s, "Commands and verification");
const userBlock = (s: string) => s.slice(s.indexOf("<user-instructions>"), s.lastIndexOf("</user-instructions>"));
const entryFor = (s: string, command: string) => checks(s).split("\n> - ").find((b) => b.includes(command)) ?? "";
const later = () => new Promise((r) => setTimeout(r, 25));

// ---- 1: verification history

test("D1: a later run in the retained messages replaces 'not re-run'", () => {
	const s = new Session();
	s.user("fix");
	s.bash("go test ./pkg/", "--- FAIL: TestA", 1);
	s.edit("pkg/a.go");
	const out = s.compact({ retained: () => void s.bash("go test ./pkg/", "ok pkg 0.1s") });
	assert.doesNotMatch(checks(out), /not re-run since/);
	assert.match(entryFor(out, "go test ./pkg/"), /latest: re-run: PASSED[^\n]*in the retained messages/);
	assert.match(entryFor(out, "go test ./pkg/"), /an earlier run of the same command: FAILED \(exit 1\)/);
});

test("D1: passed, failed, re-run and failed, interrupted, not run, nothing verified, unknown", () => {
	const s = new Session();
	s.user("fix");
	s.bash("go test ./passed/", "ok passed 0.1s");
	s.bash("go test ./twice/", "ok twice 0.1s");
	s.bash("go test ./twice/", "--- FAIL: TestB", 1);
	s.call("bash", { command: "go test ./aborted/" }, "partial\n\nCommand aborted", true);
	s.call("bash", { command: "go test ./slow/" }, "\n\nCommand timed out after 60 seconds", true);
	s.call("bash", { command: "go test ./cut/" });
	s.call("bash", { command: "go test ./blocked/" }, "Blocked by loop guard: identical call", true);
	s.bash("go test ./skipped/", "?   \tskipped\t[no test files]");
	s.bash("go test ./piped/ | tail -1", "some unrelated line");
	const out = s.compact();
	const want: [string, RegExp][] = [
		["./passed/", /latest: PASSED/],
		["./twice/", /latest: re-run: FAILED \(exit 1\)/],
		["./aborted/", /INTERRUPTED/],
		["./slow/", /INTERRUPTED/],
		["./cut/", /INTERRUPTED/],
		["./blocked/", /NOT RUN/],
		["./skipped/", /nothing verified/],
		["./piped/", /UNKNOWN/],
	];
	for (const [command, expected] of want) assert.match(entryFor(out, command), expected, command);
});

test("D1: different scope or arguments never supersede a failure", () => {
	const s = new Session();
	s.user("fix");
	s.bash("go test ./a/", "--- FAIL: TestA", 1);
	s.bash("go test ./b/", "ok b");
	s.bash("go test -race ./a/", "ok a");
	s.bash("go test -run TestOther ./a/", "ok a");
	const out = checks(s.compact());
	assert.match(out, /`go test \.\/a\/`\n>\s+latest: FAILED/);
	assert.doesNotMatch(out, /an earlier run of the same command/);
});

test("identical commands in different projects stay separate", () => {
	const s = new Session();
	const a = fs.mkdtempSync(path.join(root, "a-"));
	const b = fs.mkdtempSync(path.join(root, "b-"));
	s.user("both");
	s.bash(`cd ${a} && make test`, "boom", 2);
	s.bash(`cd ${b} && make test`, "fine");
	const out = checks(s.compact());
	assert.ok(out.includes(a) && out.includes(b));
	assert.match(out, /FAILED \(exit 2\)/);
	assert.doesNotMatch(out, /an earlier run of the same command/);
});

test("`cd <project>` and running in the project are the same check", () => {
	const s = new Session();
	s.user("fix");
	s.bash(`cd ${s.cwd} && go test ./`, "--- FAIL: T", 1);
	s.bash("go test ./", "ok");
	assert.match(checks(s.compact()), /\(2 runs\)[\s\S]*re-run: PASSED/);
});

// ---- 2: custom verification commands

const CUSTOM = ["make verify", "make test", "./verify.sh", "./scripts/check.sh", "bash scripts/test.sh", "go run ./tools/audit", "npm run verify", "pnpm test:e2e", "just ci", "./run-all.sh"];

test("D2: custom verification commands are recorded without claiming what they verified", () => {
	const s = new Session();
	s.user("verify");
	for (const c of CUSTOM) s.bash(c, "done");
	const out = checks(s.compact());
	for (const c of CUSTOM) assert.match(out, new RegExp(`\`${c.replace(/[./]/g, "\\$&")}\`\\n>\\s+latest: exit 0, but what it verifies is UNKNOWN`), c);
	assert.doesNotMatch(out, /latest: PASSED/);
});

test("D2: looking around is not recorded as verification", () => {
	const s = new Session();
	s.user("look");
	for (const c of ["ls -la", "grep -rn test .", "cat Makefile", "sed -n 1,5p test.sh", "git status"]) s.bash(c, "x");
	assert.equal(checks(s.compact()), "");
});

test("quoted text and comments are not commands", () => {
	const s = new Session();
	s.user("look");
	for (const c of ['grep -n "OU7-\\|go test ./\\|batches" engine_test.go', 'echo "all tests; go test ./... && make verify"', "rg 'x; make test' .", "ls # then run make test"]) s.bash(c, "match");
	assert.equal(checks(s.compact()), "");
});

test("a quoted argument stays part of the check's identity", () => {
	const s = new Session();
	s.user("run");
	s.bash("go test -run 'TestA|TestB' ./", "--- FAIL: TestA", 1);
	s.bash("go test -run 'TestC' ./", "ok");
	const out = checks(s.compact());
	assert.ok(out.includes("go test -run 'TestA|TestB' ./"), out);
	assert.doesNotMatch(out, /an earlier run of the same command/);
});

// ---- 3: staleness

const MUTATIONS = ["gofmt -w .", "go generate ./...", "go mod tidy", "python3 fix.py", "npx prettier --write .", "cargo fmt", "./codegen.sh", "patch -p1 < x.diff"];

test("D3: a change on disk after a check makes it stale, whatever command made it", async () => {
	for (const command of MUTATIONS) {
		const s = new Session();
		const file = path.join(s.cwd, "main.go");
		fs.writeFileSync(file, "package main\n");
		await later();
		s.user("check");
		s.bash("go test ./...", "ok m");
		await later();
		fs.writeFileSync(file, "package main // changed\n");
		s.bash(command, "");
		const out = s.compact();
		assert.match(entryFor(out, "go test ./..."), /STALE: main\.go changed on disk/, command);
	}
});

test("D3: deletions and renames are reported as possibly stale; nothing seen is not called current", async () => {
	const s = new Session();
	fs.writeFileSync(path.join(s.cwd, "old.go"), "x");
	const quiet = new Session();
	fs.writeFileSync(path.join(quiet.cwd, "k.go"), "x");
	await later();
	s.user("check");
	s.bash("make test", "ok");
	quiet.user("check");
	quiet.bash("make test", "ok");
	await later();
	fs.rmSync(path.join(s.cwd, "old.go"));
	assert.match(entryFor(s.compact(), "make test"), /possibly stale: files were added, removed or renamed/);
	const out = entryFor(quiet.compact(), "make test");
	assert.match(out, /no later change seen in its directory/);
	assert.doesNotMatch(out, /STALE|current|still valid/i);
});

test("D3: without access to the directory, later commands mean uncertainty", () => {
	const s = new Session("/nonexistent-project");
	s.user("check");
	s.bash("go test ./...", "ok m");
	s.bash("python3 fix.py", "");
	assert.match(entryFor(s.compact(), "go test ./..."), /possibly stale/);
});

test("D3: changes and edits in another project do not mark this one", async () => {
	const s = new Session();
	const other = fs.mkdtempSync(path.join(root, "other-"));
	await later();
	s.user("check");
	s.bash("go test ./...", "ok m");
	await later();
	fs.writeFileSync(path.join(other, "z.go"), "x");
	s.edit(path.join(other, "z.go"));
	assert.doesNotMatch(entryFor(s.compact(), "go test ./..."), /STALE/);
});

// ---- 4: user ! commands

test("D4: output of user ! commands counts towards the size of a model summary; !! does not", () => {
	const decide = (excludeFromContext: boolean) => {
		const handlers = load(); // normal retry budget: the decision is by size
		const s = new Session();
		s.user("hello");
		s.message({ role: "bashExecution", command: "cat big.log", output: "x".repeat(600_000), exitCode: 0, excludeFromContext });
		return s.compact({ handlers });
	};
	process.env.PI_COMPACTION_RETRY_BUDGET = "";
	assert.equal(typeof decide, "function");
	assert.match(decide(false), /extracted without a model/);
	assert.equal(decide(true), "");
});

// ---- 5: reviewer findings

const FORMATS = [
	"1. HIGH: data race in cache.go:40",
	"2) Lock is never released — store.go:12",
	"BUG-1: retries are unbounded",
	"F1 — nil map write on first use",
	"R1: timeout ignored",
	"P0: tokens are logged",
	"P1: migration is not reversible",
	"Critical: authentication bypass",
	"High — off by one in pagination",
	"- Medium: error swallowed in worker",
	"- Low - misleading log text",
	"### ISSUE-12 — config is read twice",
	"| 3 | HIGH | unchecked type assertion |",
];

test("D5: common finding formats are indexed", () => {
	const s = new Session();
	s.user("review");
	s.review(`## Findings\n\n${FORMATS.join("\n\n")}`);
	const out = section(s.compact(), "Reviewer and subagent reports");
	const index = out.slice(0, out.indexOf("### Report 1"));
	for (const want of ["data race in cache.go", "Lock is never released", "retries are unbounded", "nil map write", "timeout ignored", "tokens are logged", "not reversible", "authentication bypass", "off by one", "error swallowed", "misleading log text", "config is read twice", "unchecked type assertion"]) assert.ok(index.includes(want), want);
	assert.doesNotMatch(index, /resolved:|is fixed/i);
});

test("D5: questions, steps and unrelated lists are not findings", () => {
	const s = new Session();
	s.user("review");
	s.review("## What I checked\n1. read cache.go\n2. ran the tests\n\n## Questions\n1. Should retries be capped?\n\n## Next steps\n1. add a test\n2. update the docs\n\n## Recommendations\n- consider a linter\n\nNo defects found.\n\n1. first\n2. second");
	assert.doesNotMatch(section(s.compact(), "Reviewer and subagent reports"), /treat as open/);
});

test("D5: an ambiguous item is marked, and a later mention never resolves a finding", () => {
	const s = new Session();
	s.user("review");
	s.review("## Findings\n1. the cache may be stale after reload\n\nBUG-7: double close");
	s.say("BUG-7 is fixed now.");
	const out = section(s.compact(), "Reviewer and subagent reports");
	assert.match(out, /may not be a defect: read the report[^\n]*cache may be stale[^\n]*\n>\s+no identifier to follow up: treat as open/);
	assert.match(out, /BUG-7[^\n]*\n>\s+later mention \(not proof of a fix\)/);
});

test("D5: two findings of the same severity are not merged", () => {
	const s = new Session();
	s.user("review");
	s.review("P1: first problem\n\nP1: second problem\n\nHigh: third\n\nHigh: fourth");
	const out = section(s.compact(), "Reviewer and subagent reports");
	for (const w of ["first problem", "second problem", "third", "fourth"]) assert.match(out, new RegExp(`\\[report 1[^\\n]*${w}`));
});

// ---- 6: priority under pressure

const SMALL = { window: { contextWindow: 262144, maxTokens: 32768 }, settings: { reserveTokens: 180000, keepRecentTokens: 40000 } };

test("D6: newer decisions are not displaced by an older restriction", () => {
	const s = new Session();
	s.user(`Task: build the importer.`);
	s.user(`Never use the v2 API. ${"context ".repeat(400)}`);
	for (let i = 0; i < 12; i++) s.user(`Decision ${i}: use the v2 API from now on. ${"detail ".repeat(400)}`);
	for (const t of ["one", "two", "three"]) s.user(t);
	const block = userBlock(s.compact(SMALL));
	const kept = [...block.matchAll(/\nDecision (\d+):/g)].map((m) => Number(m[1]));
	assert.ok(kept.length >= 2, block.slice(0, 500));
	assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 12 - kept.length + i), "the newest decisions, with no gap");
	assert.doesNotMatch(block, /\nNever use the v2 API\. context/, "the old message must not outrank newer ones");
	assert.match(block, /MAY NO LONGER APPLY[\s\S]*Never use the v2 API\./);
});

test("D6: authorisation, standing restriction, new task, and conflicting Persian instructions keep their order", () => {
	const s = new Session();
	s.user("Task A: clean the cache. Do not delete any database. هرگز بدون اجازه پایگاه داده را حذف نکن.");
	s.say("done");
	s.user("Task B (unrelated): write the release notes. Do not publish them.");
	s.user("I now authorize deleting the test database. اکنون اجازه دارید پایگاه دادهٔ آزمایشی را حذف کنید.");
	const out = s.compact();
	const block = userBlock(out);
	const order = ["Do not delete any database", "Task B (unrelated)", "I now authorize deleting"].map((t) => block.indexOf(t));
	assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), String(order));
	assert.match(out, /older prohibition may have been lifted later/);
	assert.match(out, /was not determined/);
});

test("summary budgets at 50%, 90%, 100%, 150% and 300% of demand", () => {
	const build = () => {
		const s = new Session();
		s.user("FOUNDING: build the importer. Never touch production.");
		for (let i = 0; i < 20; i++) s.user(`Message ${i}: ${"please handle this part carefully. ".repeat(60)}`);
		return s;
	};
	const demand = build().compact().length;
	for (const percent of [50, 90, 100, 150, 300]) {
		const budget = Math.floor((demand * 100) / percent);
		const window = { contextWindow: Math.ceil(budget / 0.75) + 20_000 + 40_000 + 100_000, maxTokens: 32768 };
		const out = build().compact({ window, settings: { reserveTokens: 100_000, keepRecentTokens: 40_000 } });
		assert.ok(out.length <= Math.max(4000, budget) + 2, `${percent}%: ${out.length} > ${budget}`);
		const block = userBlock(out);
		assert.match(block, /Message 19:/, `${percent}%`);
		assert.match(block, /FOUNDING: build the importer/, `${percent}%`);
		assert.match(block, /Never touch production/, `${percent}%`);
		const kept = [...block.matchAll(/\nMessage (\d+):/g)].map((m) => Number(m[1]));
		assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 20 - kept.length + i), `${percent}%: no newer message skipped`);
		if (percent >= 150) assert.match(block, /omitted for space/);
	}
});

// ---- 7: evidence in tool output

test("a marked diagnostic line survives without the output or the reasoning around it", () => {
	const s = new Session();
	s.user("audit the logs");
	const log = [...Array.from({ length: 300 }, (_, i) => `entry ${i}: ordinary`), "shift 03: ANOMALY REF-QWERTY: totals differ", ...Array.from({ length: 300 }, (_, i) => `ERROR retry ${i}`), "password=example-secret-value ERROR x"].join("\n");
	s.call("read", { path: "ops/part03.log" }, log);
	s.call("read", { path: ".env" }, "ERROR API_KEY=abcdef123456");
	const out = s.compact();
	const ev = section(out, "Diagnostic lines");
	assert.match(ev, /ANOMALY REF-QWERTY/);
	assert.match(ev, /part03\.log/);
	assert.match(ev, /300 similar/);
	assert.ok(ev.length < 4200, String(ev.length));
	assert.doesNotMatch(ev, /ordinary/);
	assert.doesNotMatch(out, /example-secret-value|abcdef123456/);
});

// ---- robustness

test("ten and more consecutive compactions stay bounded and keep the essentials", () => {
	const s = new Session();
	s.user("FOUNDING: build it. Never touch production.");
	s.review("BUG-1: unbounded retry");
	const sizes: number[] = [];
	for (let round = 0; round < 14; round++) {
		s.user(`Round ${round}: ${"continue with the next part. ".repeat(100)}`);
		s.edit(`src/f${round}.go`);
		s.bash(`go test ./p${round}/`, `ERROR round ${round}\n${"ok ".repeat(300)}`);
		sizes.push(s.compact().length);
	}
	assert.ok(Math.max(...sizes) <= 120_000);
	assert.match(s.summary, /FOUNDING: build it/);
	assert.match(s.summary, /BUG-1: unbounded retry/);
	assert.match(s.summary, /Round 13:/);
	for (const h of ["## User instructions", "## Commands and verification", "## Reviewer and subagent reports"]) assert.equal(s.summary.split(`\n${h}`).length, 2, h);
	// no immediate recompaction: what remains is far below the 500K trigger
	assert.ok(s.summary.length / 2 + 60_000 + 20_000 < 500_000);
});

test("malformed historical events do not break extraction", () => {
	const s = new Session();
	s.user("keep this requirement");
	s.push({ type: "message", message: { role: "assistant", content: null } });
	s.push({ type: "message", message: { role: "assistant", content: "a plain string" } });
	s.push({ type: "message", message: { role: "toolResult", toolCallId: "missing", content: undefined } });
	s.push({ type: "message", message: { role: "bashExecution" } });
	s.push({ type: "message", message: null });
	s.push({ type: "message" });
	s.message({ role: "assistant", content: [{ type: "toolCall", id: "z", name: "bash", arguments: { command: 42 } }, { type: "toolCall", id: "y", name: "bash" }] });
	s.entries.push({ type: "message", id: "nostamp", message: { role: "toolResult", toolCallId: "y", toolName: "bash", content: [] } });
	s.review("");
	const out = s.compact();
	assert.match(out, /keep this requirement/);
	assert.doesNotMatch(out, /extraction failed/);
});

test("the directory scan is bounded and never walks the home directory", () => {
	const s = new Session(os.homedir());
	s.user("check");
	s.bash("make test", "ok");
	const t = Date.now();
	assert.match(entryFor(s.compact(), "make test"), /could not be checked/);
	const big = new Session();
	for (let i = 0; i < 6000; i++) fs.writeFileSync(path.join(big.cwd, `f${i}`), "");
	big.user("check");
	big.bash("make test", "ok");
	big.bash("ls", "");
	assert.doesNotMatch(entryFor(big.compact(), "make test"), /no later change seen/);
	assert.ok(Date.now() - t < 20_000);
});

// ---- found by the independent review

const one = (command: string, output: string, exit = 0) => {
	const s = new Session("/nonexistent-project");
	s.user("run");
	s.bash(command, output, exit);
	return checks(s.compact());
};
const pair = (failing: string, passing: string) => {
	const s = new Session("/r");
	s.user("run");
	s.bash(failing, "--- FAIL: T", 1);
	s.bash(passing, "ok");
	return checks(s.compact());
};

test("R1: a masked exit status is never reported as passed", () => {
	for (const [c, o] of [["make verify 2>&1 | tail -3", "ok pkg/a 0.1s\nmake: *** [Makefile:9: verify] Error 2"], ["./deploy.sh; echo rc=$?", "--- uploading\nrc=2"], ["go test ./... 2>&1 | tail -2", "./a.go:3: undefined: x\nok pkg/b"]]) assert.doesNotMatch(one(c, o), /latest: PASSED/, c);
});

test("R4/R5: environment, subshell, cd, variables and heredoc bodies are part of a check's identity", () => {
	const pairs = [["(cd a && go test ./...)", "(cd b && go test ./...)"], ["cd /r && cd a && make test", "cd /r && cd b && make test"], ["GOFLAGS=-tags=integration go test ./...", "go test ./..."], ["P=./a; go test $P", "P=./b; go test $P"], ["python3 - <<'EOF'\ncheck_db()\nEOF", "python3 - <<'EOF'\nprint('hello')\nEOF"]];
	for (const [a, b] of pairs) assert.doesNotMatch(pair(a, b), /an earlier run of the same command/, a);
});

test("R6: a later pass replaces a failure of the very same command, whatever the command", () => {
	for (const c of ["diff -r gen golden", "git diff --exit-code", "env CI=1 make test"]) assert.match(pair(c, c), /\(2 runs\)[\s\S]*latest: re-run:/, c);
	assert.match(one("env CGO_ENABLED=0 go test ./...", "ok m"), /go test/);
});

test("R7: skips beside passes, and words inside output, do not change the verdict", () => {
	assert.doesNotMatch(one("pytest -q", "====== 120 passed, 3 skipped in 4.1s ======"), /nothing verified/);
	assert.doesNotMatch(one("npm test", "ok handles 'Command timed out' error\nTests 5 passed"), /INTERRUPTED/);
});

const findings = (report: string) => {
	const s = new Session();
	s.user("review");
	s.review(report);
	const out = section(s.compact(), "Reviewer and subagent reports");
	return out.slice(0, out.indexOf("### Report 1"));
};

test("R2/R3: findings written as headings or under topic subheadings are indexed", () => {
	const headed = findings("## Findings\n\n### 1. Data race in cache.go\nTwo writers.\n\n### 2. Lock never released\nOn error.\n\n#### Race condition in pool\nUnguarded map.\n\n**3. Nil dereference in handler**\nNo check.");
	for (const w of ["Data race in cache.go", "Lock never released", "Race condition in pool", "Nil dereference in handler"]) assert.ok(headed.includes(w), w);
	const topics = findings("## Findings\n\n### Input validation\nHIGH: SQL injection in q.go:3\n\nBUG-2: path traversal\n\n### Verification bypass\n- token check skipped in auth.go:9");
	for (const w of ["SQL injection", "path traversal", "token check skipped"]) assert.ok(topics.includes(w), w);
});

test("R8: the newest severe line survives many older ones, and omissions are counted", () => {
	const s = new Session();
	s.user("audit");
	s.call("read", { path: "old.log" }, Array.from({ length: 260 }, (_, i) => `ERROR old ${"abcdefghij"[i % 10]}${"abcdefghij"[Math.floor(i / 10) % 10]}${"abcdefghij"[Math.floor(i / 100)]}`).join("\n"));
	s.call("read", { path: "new.log" }, "FATAL: LATEST-CRASH in prod");
	const ev = section(s.compact(), "Diagnostic lines");
	assert.match(ev, /LATEST-CRASH/);
	assert.match(ev, /\d+ diagnostic line\(s\) omitted/);
});

test("R9: credentials in any common shape are not copied", () => {
	const s = new Session();
	s.user("audit");
	s.call("read", { path: "/workspace/sample/.netrc" }, "ERROR login bob password example-secret-value");
	s.call("read", { path: "app.log" }, 'ERROR auth failed {"password": "example-secret-value"}\nERROR db password: example-secret-value\nERROR login bob password example-secret-value');
	s.bash("cat app.log", 'token: "example-token-value"');
	assert.doesNotMatch(s.compact(), /example-secret/);
});

test("R10: a command reaching outside its directory gets no reassurance", async () => {
	for (const command of ["make -C ../b test", "go test ../other/...", "(cd ../b && make test)"]) {
		const s = new Session();
		await later();
		s.user("check");
		s.bash(command, "ok");
		assert.doesNotMatch(checks(s.compact()), /no later change seen/, command);
	}
});

// ---- found by the second review round

test("S1: writing a script is not running it; a script fed to a shell is", () => {
	for (const c of ["cat > run.sh <<'EOF'\ngo test ./...\nEOF", "tee ci.sh <<'EOF'\npytest -q\nEOF"]) assert.doesNotMatch(one(c, ""), /PASSED/, c);
	assert.match(one("bash <<'EOF'\ngo test ./...\nEOF", "ok m"), /PASSED/);
});

test("S2: ordinary words like token or secretary do not hide a diagnostic", () => {
	const s = new Session();
	s.user("audit");
	s.call("read", { path: "a.log" }, "ERROR unexpected token '}' at parser.ts:41\nFATAL: tokenizer crashed on input 7\nERROR secretary table missing\nERROR api_key=sk_live_123456 rejected");
	const ev = section(s.compact(), "Diagnostic lines");
	for (const w of ["unexpected token", "tokenizer crashed", "secretary table"]) assert.ok(ev.includes(w), w);
	assert.doesNotMatch(ev, /sk_live/);
});

test("S3/S4: numbered headings and label lines keep their section; sound items are not findings", () => {
	const numbered = findings("## 1. Findings\n\n- lock never released on error\n- counter overflows");
	assert.ok(numbered.includes("lock never released") && numbered.includes("counter overflows"), numbered);
	const labels = findings("Findings:\n\n1. lock never released\nImpact:\nhang\n2. counter overflows");
	assert.ok(labels.includes("counter overflows"), labels);
	for (const report of ["## Checked and found sound\n- locking in a.go:10 is correct", "## 2. Checked\n- locking in a.go:10 is correct", "## Questions for the author\n- why is a.go:10 locked"]) assert.doesNotMatch(findings(report), /treat as open/, report);
});

test("S5: other spellings of 'outside' get no reassurance", async () => {
	for (const command of ["go test ./../b/...", "make test DIR=$PWD/../b", "pytest ~/other/tests", "pytest $HOME/other/tests"]) {
		const s = new Session();
		await later();
		s.user("check");
		s.bash(command, "ok");
		assert.doesNotMatch(checks(s.compact()), /no later change seen/, command);
	}
});

test("S6: prefixed and colon forms of secrets are redacted in command output", () => {
	const out = one("make test", '{"access_token": "abcdef123456"}\nclient_secret: "abcdef123456"\napi_key: abcdef123456');
	assert.doesNotMatch(out, /abcdef123456/);
});

test("S7: checks that differ have names that differ", () => {
	const names = (a: string, b: string) => [...pair(a, b).matchAll(/\n> - (`.*)/g)].map((m) => m[1].replace(/: (re-run.*|[A-Z].*)$/, ""));
	for (const [a, b] of [["cd /r && cd a && make test", "cd /r && cd b && make test"], ["python3 - <<'EOF'\ncheck_db()\nEOF", "python3 - <<'EOF'\nprint('hello')\nEOF"]]) {
		const n = names(a, b);
		assert.equal(n.length, 2, a);
		assert.notEqual(n[0], n[1], a);
	}
});
