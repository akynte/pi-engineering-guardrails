/**
 * Regression tests for logic.ts (no Pi runtime needed).
 * Run: node --test tests/   (from the extension directory; Node >= 23 strips types natively)
 *
 * Every filesystem fixture is created in a fresh temporary directory and
 * removed afterwards.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	analyzeCommand,
	categoryOf,
	classifyBashResult,
	type ClassifyInput,
	commandIdentity,
	compareFingerprints,
	computeFingerprint,
	contentHashOfPath,
	displayText,
	enforcementOf,
	errorCode,
	type EvidenceRecord,
	EvidenceStore,
	type Fingerprint,
	freshnessOf,
	GIT_STATUS_ARGS,
	hashManifests,
	isStale,
	isVerificationCommand,
	MANUAL_STATUSES,
	MAX_RECORDS,
	MAX_STORE_BYTES,
	newBudget,
	NOTE_CAP,
	parsePorcelainV2,
	parseRecord,
	readRecent,
	sanitizeNote,
	SCHEMA_V,
	scopeOfCommand,
	SEGMENT_BYTES,
	SEGMENT_RECORDS,
	shapeCommand,
	testEvidence,
	validateScope,
	workspaceKey,
	WorkspaceObserver,
} from "../logic.ts";

// ---- helpers ----

function tmpDir(t: TestContext, files: Record<string, string> = {}): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ve-test-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), content);
	}
	return dir;
}

const HEAD = "a".repeat(40);
const changed = (p: string, xy = ".M", sub = "N..."): string => `1 ${xy} ${sub} 100644 100644 100644 ${HEAD} ${HEAD} ${p}\0`;
const untracked = (p: string): string => `? ${p}\0`;
const statusOutput = (entries = "", head = HEAD): string => `# branch.oid ${head}\0# branch.head main\0${entries}`;

/** Fake git: answers the two queries computeFingerprint makes. */
function gitExec(dir: string, status: { code?: number; stdout?: string } = {}) {
	return async (_cmd: string, args: string[]) => {
		if (args[0] === "rev-parse") return { code: 0, stdout: `${dir}\n` };
		if (args.join(" ") === GIT_STATUS_ARGS.join(" ")) return { code: status.code ?? 0, stdout: status.stdout ?? statusOutput() };
		return { code: 128, stdout: "" };
	};
}

const PYTEST_OK = "===== 3 passed in 0.12s =====";
const base: Omit<ClassifyInput, "command"> = { exitCode: 0, output: PYTEST_OK, truncated: false, aborted: false, changedDuring: false };
const classify = (command: string, extra: Partial<ClassifyInput> = {}) => classifyBashResult({ ...base, command, ...extra });

const completeFp: Fingerprint = {
	inGit: true,
	complete: true,
	repo: "/repo",
	head: "example-token",
	manifestsHash: "m1",
	dirtyCount: 0,
	dirtyHash: "d0",
};

function rec(extra: Partial<EvidenceRecord> = {}): EvidenceRecord {
	return {
		v: SCHEMA_V,
		id: "r1",
		ts: "2026-01-01T00:00:00.000Z",
		cwd: "/repo",
		category: "unit_testing",
		command: "pytest",
		scope: ["*"],
		exitCode: 0,
		interrupted: false,
		truncated: false,
		changedDuring: false,
		fingerprint: completeFp,
		status: "passed",
		source: "tool_result",
		...extra,
	};
}

// ---- shell shape ----

test("shape: one plain command is simple", () => {
	const s = shapeCommand("pytest tests/ -x 2>&1");
	assert.equal(s.simple, true);
	assert.equal(s.redirects, false, "2>&1 hides nothing");
});

test("shape: &&, || and ; are compound", () => {
	for (const c of ["npm test && npm run lint", "a || b", "a; b"]) assert.equal(shapeCommand(c).compound, true, c);
});

test("shape: a newline separates commands", () => {
	const s = shapeCommand("go test ./...\necho done");
	assert.equal(s.compound, true);
	assert.equal(s.simple, false);
});

test("shape: trailing newline, comment line and line continuation stay simple", () => {
	assert.equal(shapeCommand("go build ./...\n").simple, true);
	assert.equal(shapeCommand("go build ./...\n# trailing note").simple, true);
	assert.equal(shapeCommand("go test \\\n  ./...").simple, true);
});

test("shape: pipeline is not compound", () => {
	const s = shapeCommand("go test ./... | tee out.txt");
	assert.equal(s.pipeline, true);
	assert.equal(s.compound, false);
});

test("shape: quoted separators are data", () => {
	assert.equal(shapeCommand("grep 'a && b; c | d &' file.txt").simple, true);
	assert.equal(shapeCommand('grep "a && b" file.txt').simple, true);
});

test("shape: hidden failures", () => {
	for (const c of ["risky || true", "risky || :", "risky; true", "risky\ntrue", "risky; exit 0"]) {
		assert.equal(shapeCommand(c).hidesFailures, true, c);
	}
	assert.equal(shapeCommand("risky || false").hidesFailures, false);
});

test("shape: background & anywhere", () => {
	assert.equal(shapeCommand("long-job &").backgrounded, true);
	assert.equal(shapeCommand("pytest & echo started").backgrounded, true);
	assert.equal(shapeCommand("long-job && other").backgrounded, false);
	assert.equal(shapeCommand("cmd &> log").backgrounded, false);
});

test("shape: redirects", () => {
	assert.equal(shapeCommand("cmd > out.txt").redirects, true);
	assert.equal(shapeCommand("cmd 2> err.txt").redirects, true);
	assert.equal(shapeCommand("cmd &> all.txt").redirects, true);
});

test("shape: substitutions and expansions, also inside double quotes", () => {
	for (const c of ["echo $(whoami)", "echo `whoami`", 'pytest "$(cat args)"']) assert.equal(shapeCommand(c).subshells, true, c);
	assert.equal(shapeCommand("pytest $ARGS").expansions, true);
	assert.equal(shapeCommand('pytest "$ARGS"').expansions, true);
	assert.equal(shapeCommand("pytest '$ARGS'").expansions, false);
});

test("shape: groups, negation, control flow, heredocs and open quotes are unsupported", () => {
	for (const c of [
		"(cd a; pytest)",
		"{ pytest; }",
		"! pytest",
		"if pytest; then echo ok; fi",
		"python3 - <<EOF\nprint(1)\nEOF",
		"pytest 'unclosed",
	]) {
		assert.equal(shapeCommand(c).unsupported, true, c);
		assert.equal(shapeCommand(c).simple, false, c);
	}
});

// ---- which commands are verification ----

test("operation: version, help, environment and listing queries are not verification", () => {
	for (const c of ["go version", "go env", "go list ./...", "pytest --version", "tsc --version", "cargo --version", "eslint --help"]) {
		assert.equal(isVerificationCommand(c), false, c);
		assert.notEqual(enforcementOf(c), "enforcing", c);
		assert.notEqual(classify(c).status, "passed", c);
	}
});

test("operation: navigation and inspection are not verification", () => {
	for (const c of ["ls -la", "cd src", "git status", "grep -rn test src", "test -f package.json", "cat tests/a.py", "mkdir test", "command -v pytest"]) {
		assert.equal(isVerificationCommand(c), false, c);
	}
});

test("operation: text inside a heredoc is not a command", () => {
	assert.equal(isVerificationCommand("cat > notes.md <<'EOF'\nnpm test\nEOF"), false);
	assert.equal(isVerificationCommand("cat > notes.md <<'EOF'\ntext\nEOF\npytest"), true, "the command after the heredoc still counts");
});

test("operation: verification inside a compound command is still noticed", () => {
	const a = analyzeCommand("cd svc && go test ./...");
	assert.notEqual(a.kind, "none");
	assert.equal(a.category, "unit_testing");
	assert.equal(a.identity, "go test");
});

test("operation: supported checks enforce", () => {
	for (const c of [
		"pytest -x",
		"python3 -m pytest tests",
		"uv run pytest",
		"timeout 30 go test ./...",
		"go vet ./...",
		"tsc --noEmit",
		"npx tsc --noEmit -p tsconfig.json",
		"./node_modules/.bin/eslint src",
		"ruff check .",
		"prettier --check .",
		"black --check src",
		"semgrep --error --config x .",
		"cargo clippy --all-targets -- -D warnings",
	]) {
		assert.equal(enforcementOf(c), "enforcing", c);
	}
});

test("operation: reporting and rewriting modes do not enforce", () => {
	for (const c of ["gofmt -l .", "prettier --write .", "black src", "semgrep --config x .", "ruff format .", "cargo clippy"]) {
		assert.equal(enforcementOf(c), "informational", c);
		assert.equal(classify(c).status, "partial", c);
	}
});

test("operation: options that disable the work or its enforcement never pass", () => {
	for (const c of [
		"pytest --collect-only",
		"pytest --co -q",
		"go test -c ./...",
		"go test -list . ./...",
		"go test -exec /bin/true ./...",
		"cargo test --no-run",
		"mocha --dry-run",
		"jest --listTests",
		"tsc --showConfig",
		"tsc --init",
		"ruff check --exit-zero .",
		"flake8 --exit-zero",
		"eslint --fix src",
		"golangci-lint run --issues-exit-code=0",
	]) {
		const r = classify(c);
		assert.equal(r.status, "partial", c);
	}
});

test("operation: scripts, recipes and configurable runners are opaque", () => {
	for (const c of ["npm test", "yarn test", "pnpm run test", "make test", "just check", "tox", "./scripts/check.sh", "my-custom-tool check"]) {
		assert.equal(enforcementOf(c), "unknown", c);
		const r = classify(c);
		assert.equal(r.status, "partial", c);
		assert.match(r.uncertainty ?? "", /unconfirmed/, c);
	}
});

test("operation: environment assignments and local paths may change what ran", () => {
	assert.equal(classify("PYTEST_ADDOPTS=--collect-only pytest").status, "partial");
	assert.equal(classify("PATH=/tmp/fake:/usr/bin pytest").status, "partial");
	assert.equal(classify("./pytest").status, "partial");
	assert.equal(classify("bin/pytest").status, "partial", "a repository's own bin/ holds local scripts");
	assert.equal(classify(".venv/bin/pytest").status, "passed");
	assert.equal(classify("/usr/bin/pytest").status, "passed");
	assert.equal(classify("CI=1 pytest").status, "passed", "known harmless assignment");
});

test("operation: invisible arguments are never a pass", () => {
	assert.equal(classify("pytest $ARGS").status, "partial");
	assert.equal(classify('tsc --noEmit "$EXTRA"').status, "partial");
});

// ---- categories ----

test("categoryOf: runners, checkers, formatters, builds", () => {
	const expected: Record<string, string> = {
		"pytest -x": "unit_testing",
		"go test ./...": "unit_testing",
		"npm test": "unit_testing",
		"cargo test": "unit_testing",
		"make test": "unit_testing",
		"just unit": "unit_testing",
		"npm run test:e2e": "integration_testing",
		"tsc --noEmit": "type_checking",
		"mypy src": "type_checking",
		"ruff check .": "linting",
		"eslint src": "linting",
		"make lint": "linting",
		"golangci-lint run": "static_analysis",
		"go vet ./...": "static_analysis",
		"prettier --check .": "formatting",
		"gofmt -l .": "formatting",
		"npm run build": "build",
		"go build ./...": "build",
		"make build": "build",
		"terraform apply": "infrastructure_validation",
		"alembic upgrade head": "migration_verification",
		"pact verify": "contract_testing",
		"k6 run load.js": "performance",
		"hello world": "other",
	};
	for (const [command, category] of Object.entries(expected)) assert.equal(categoryOf(command), category, command);
});

// ---- test evidence ----

test("testEvidence: executed tests are recognised per runner", () => {
	for (const out of [
		PYTEST_OK,
		"ok  \texample.com/pkg\t0.012s",
		"ok  \texample.com/pkg\t(cached)",
		"Tests:       5 passed, 5 total",
		"\x1b[32m  12 passing\x1b[0m (30ms)",
		"test result: ok. 7 passed; 0 failed; 0 ignored",
		"Ran 4 tests in 0.001s\n\nOK",
		"ℹ tests 5\nℹ pass 5",
		"100% tests passed, 0 tests failed out of 5",
		"Passed!  - Failed:     0, Passed:     9, Skipped:     0",
	]) {
		assert.equal(testEvidence(out), "executed", out);
	}
});

test("testEvidence: zero executed tests are recognised per runner", () => {
	for (const out of [
		"no tests ran in 0.01s",
		"?   \tpkg\t[no test files]",
		"ok  \tpkg\t0.003s [no tests to run]",
		"test result: ok. 0 passed; 0 failed; 0 ignored",
		"Ran 0 tests in 0.000s",
		"No tests were found!!!",
		"===== 4 skipped in 0.01s =====",
	]) {
		assert.equal(testEvidence(out), "none", out);
	}
});

test("testEvidence: the summary may be far into the output", () => {
	assert.equal(testEvidence(`${"x\n".repeat(20_000)}no tests ran in 0.01s`), "none");
});

test("testEvidence: packages without tests do not hide executed ones", () => {
	assert.equal(testEvidence("?   \tpkg/a\t[no test files]\nok  \tpkg/b\t0.01s"), "executed");
});

// ---- classification ----

test("classify: supported check, exit 0, tests visible, workspace unchanged -> passed", () => {
	assert.equal(classify("pytest tests/").status, "passed");
	assert.equal(classify("go test ./...", { output: "ok  \tpkg\t0.01s" }).status, "passed");
	assert.equal(classify("tsc --noEmit", { output: "" }).status, "passed");
	assert.equal(classify("prettier --check .", { output: "All matched files use Prettier code style!" }).status, "passed");
});

test("classify: a test run without visible executed tests is not a pass", () => {
	assert.equal(classify("pytest", { output: undefined }).status, "partial");
	assert.equal(classify("pytest > out.txt", { output: "" }).status, "partial");
	assert.equal(classify("pytest", { output: "cut off", truncated: true }).status, "partial");
});

test("classify: zero executed tests -> skipped", () => {
	assert.equal(classify("pytest -k nonexistent", { output: "no tests ran in 0.01s" }).status, "skipped");
	assert.equal(classify("npm test", { output: "No tests found" }).status, "skipped");
	assert.equal(classify("pytest", { exitCode: 5, output: "no tests ran in 0.01s" }).status, "skipped", "pytest exit 5");
});

test("classify: a check that found no files is not a pass", () => {
	assert.equal(classify("ruff check .", { output: "warning: No Python files found under the given path(s)\nAll checks passed!" }).status, "skipped");
	assert.equal(classify("ruff check .", { output: "All checks passed!" }).status, "passed");
});

test("classify: failing check -> failed", () => {
	assert.equal(classify("pytest", { exitCode: 1 }).status, "failed");
	const opaque = classify("npm test", { exitCode: 1 });
	assert.equal(opaque.status, "failed");
	assert.match(opaque.uncertainty ?? "", /unconfirmed/);
});

test("classify: exit codes meaning 'did not complete' are not failed checks", () => {
	assert.equal(classify("pytest", { exitCode: 127 }).status, "blocked");
	assert.equal(classify("pytest", { exitCode: 126 }).status, "blocked");
	assert.equal(classify("pytest", { exitCode: 124 }).status, "interrupted", "pi-bash-capped / timeout limit");
	assert.equal(classify("pytest", { exitCode: 137 }).status, "interrupted", "memory limit or SIGKILL");
});

test("classify: missing exit code -> unknown, abort -> interrupted", () => {
	assert.equal(classify("pytest", { exitCode: undefined }).status, "unknown");
	assert.equal(classify("pytest", { exitCode: null }).status, "unknown");
	assert.equal(classify("pytest", { exitCode: null, aborted: true }).status, "interrupted");
});

test("classify: compound, newline-separated and piped commands never pass", () => {
	assert.equal(classify("pytest && ruff check .").status, "partial");
	assert.equal(classify("go test ./...\necho done").status, "partial");
	assert.equal(classify("pytest; echo done").status, "partial");
	assert.equal(classify("pytest | tee out").status, "partial");
});

test("classify: masked, backgrounded, substituted and negated commands are unknown", () => {
	for (const c of ["pytest || true", "pytest &", "pytest & echo started", 'pytest "$(cat args)"', "! pytest", "(pytest)"]) {
		assert.equal(classify(c).status, "unknown", c);
	}
});

test("classify: non-zero exit of a compound command does not name a failed check", () => {
	const r = classify("pytest; grep -q x y", { exitCode: 1 });
	assert.equal(r.status, "unknown");
	assert.match(r.uncertainty ?? "", /which part/);
});

test("classify: changed or unobserved workspace downgrades a pass", () => {
	assert.match(classify("pytest", { changedDuring: true }).uncertainty ?? "", /changed/);
	assert.equal(classify("pytest", { changedDuring: true }).status, "partial");
	assert.equal(classify("pytest", { changedDuring: null }).status, "partial");
});

test("classify: evidence about another directory is not evidence about this one", () => {
	assert.equal(classify("pytest /elsewhere/tests", { outsideWorkspace: true }).status, "partial");
});

test("classify: truncation and filters are recorded with a pass", () => {
	const t1 = classify("pytest", { truncated: true });
	assert.equal(t1.status, "passed");
	assert.match(t1.uncertainty ?? "", /truncated/);
	assert.match(classify("pytest -k login").uncertainty ?? "", /filter/);
});

// ---- freshness ----

test("freshness: identical complete observations are current", () => {
	assert.equal(freshnessOf(rec(), { ...completeFp }), "current");
	assert.equal(isStale(rec(), { ...completeFp }), false);
});

test("freshness: repository, HEAD, manifest or content change -> stale", () => {
	for (const change of [{ repo: "/other" }, { head: "def456" }, { manifestsHash: "m2" }, { dirtyHash: "d1" }]) {
		assert.equal(freshnessOf(rec(), { ...completeFp, ...change }), "stale", JSON.stringify(change));
	}
});

test("freshness: an incomplete or missing observation on either side is never current", () => {
	const incomplete: Fingerprint = { ...completeFp, complete: false };
	assert.equal(freshnessOf(rec(), undefined), "unverifiable");
	assert.equal(freshnessOf(rec(), incomplete), "unverifiable");
	assert.equal(freshnessOf(rec({ fingerprint: incomplete }), completeFp), "unverifiable");
	assert.equal(isStale(rec(), incomplete), true);
});

test("freshness: equal fingerprints with missing hashes are not current", () => {
	const noHash: Fingerprint = { ...completeFp, dirtyHash: undefined };
	assert.equal(compareFingerprints(noHash, { ...noHash }), "unknown");
});

test("freshness: records of older schemas are never current", () => {
	const { complete: _dropped, ...old } = completeFp;
	assert.equal(freshnessOf(rec({ v: 3, fingerprint: old }), completeFp), "unverifiable");
});

test("freshness: a narrow scope does not preserve a result, even when declared independent", () => {
	const declared = { ...rec({ scope: ["src/a.ts"] }), scopeIndependent: true } as EvidenceRecord;
	assert.equal(freshnessOf(declared, { ...completeFp, dirtyHash: "d1" }), "stale");
});

test("freshness: a non-Git workspace is never current", () => {
	const fp: Fingerprint = { inGit: false, complete: false };
	assert.equal(freshnessOf(rec({ fingerprint: fp }), { ...fp }), "unverifiable");
});

test("freshness: stale does not change the recorded status", () => {
	const r = rec({ status: "failed" });
	assert.equal(freshnessOf(r, { ...completeFp, head: "def456" }), "stale");
	assert.equal(r.status, "failed");
});

// ---- git status parsing ----

test("porcelain v2: spaces, tabs, newlines, arrows and quotes in names are kept verbatim", () => {
	const names = ["a b.txt", "tab\there", "new\nline", "x -> y.txt", 'quo"te', "-dash", " lead"];
	const r = parsePorcelainV2(statusOutput(names.map((n) => changed(n)).join("") + untracked("un tracked")));
	assert.equal(r.malformed, false);
	assert.deepEqual(r.entries.map((e) => e.path), [...names, "un tracked"]);
	assert.equal(r.head, HEAD);
	assert.equal(r.branch, "main");
});

test("porcelain v2: unmerged and submodule entries, unborn and detached HEAD", () => {
	const unmerged = `u UU N... 100644 100644 100644 100644 ${HEAD} ${HEAD} ${HEAD} conflict file\0`;
	const r = parsePorcelainV2(statusOutput(unmerged + changed("lib", ".M", "S.M.")));
	assert.deepEqual(r.entries.map((e) => [e.path, e.submodule]), [["conflict file", false], ["lib", true]]);
	const r2 = parsePorcelainV2("# branch.oid (initial)\0# branch.head (detached)\0");
	assert.equal(r2.head, "unborn");
	assert.equal(r2.branch, undefined);
	assert.equal(r2.malformed, false);
});

test("porcelain v2: cut-off, empty or unknown output is malformed", () => {
	assert.equal(parsePorcelainV2("").malformed, true);
	assert.equal(parsePorcelainV2(statusOutput(changed("a")).slice(0, -1)).malformed, true);
	assert.equal(parsePorcelainV2(statusOutput("9 what is this\0")).malformed, true);
});

// ---- computeFingerprint ----

test("fingerprint: clean repository is complete and reproducible", async (t) => {
	const dir = tmpDir(t, { "package.json": "{}", ".github/workflows/ci.yml": "on: push" });
	const a = await computeFingerprint(dir, gitExec(dir));
	const b = await computeFingerprint(dir, gitExec(dir));
	assert.equal(a.complete, true, a.incompleteReason);
	assert.equal(a.repo, dir);
	assert.equal(a.head, HEAD);
	assert.equal(a.dirtyCount, 0);
	assert.equal(compareFingerprints(a, b), "same");
});

test("fingerprint: a further edit of an already changed file is seen", async (t) => {
	const dir = tmpDir(t, { "src/a b.ts": "v1" });
	const exec = gitExec(dir, { stdout: statusOutput(changed("src/a b.ts")) });
	const a = await computeFingerprint(dir, exec);
	fs.writeFileSync(path.join(dir, "src/a b.ts"), "v2");
	const b = await computeFingerprint(dir, exec);
	assert.equal(a.complete, true, a.incompleteReason);
	assert.equal(compareFingerprints(a, b), "changed");
});

test("fingerprint: staged and unstaged states differ", async (t) => {
	const dir = tmpDir(t, { "a.ts": "x" });
	const a = await computeFingerprint(dir, gitExec(dir, { stdout: statusOutput(changed("a.ts", "M.")) }));
	const b = await computeFingerprint(dir, gitExec(dir, { stdout: statusOutput(changed("a.ts", ".M")) }));
	assert.equal(compareFingerprints(a, b), "changed");
});

test("fingerprint: untracked content and deletion are seen; a deletion is a complete observation", async (t) => {
	const dir = tmpDir(t, { "new.txt": "A" });
	const exec = gitExec(dir, { stdout: statusOutput(untracked("new.txt")) });
	const a = await computeFingerprint(dir, exec);
	fs.writeFileSync(path.join(dir, "new.txt"), "B");
	const b = await computeFingerprint(dir, exec);
	fs.rmSync(path.join(dir, "new.txt"));
	const c = await computeFingerprint(dir, exec);
	assert.equal(compareFingerprints(a, b), "changed");
	assert.equal(c.complete, true);
	assert.equal(compareFingerprints(b, c), "changed");
});

test("fingerprint: symlink target change is seen without following the link", async (t) => {
	const dir = tmpDir(t);
	const exec = gitExec(dir, { stdout: statusOutput(untracked("link")) });
	fs.symlinkSync("/nonexistent/one", path.join(dir, "link"));
	const a = await computeFingerprint(dir, exec);
	fs.rmSync(path.join(dir, "link"));
	fs.symlinkSync("/nonexistent/two", path.join(dir, "link"));
	const b = await computeFingerprint(dir, exec);
	assert.equal(a.complete, true, a.incompleteReason);
	assert.equal(compareFingerprints(a, b), "changed");
});

test("fingerprint: failed, cut-off or missing git answers are incomplete", async (t) => {
	const dir = tmpDir(t);
	for (const status of [{ code: 1 }, { code: 143 }, { stdout: "" }, { stdout: statusOutput(changed("a")).slice(0, -1) }]) {
		const fp = await computeFingerprint(dir, gitExec(dir, status));
		assert.equal(fp.inGit, true);
		assert.equal(fp.complete, false, JSON.stringify(status));
		assert.ok(fp.incompleteReason);
	}
	const thrown = await computeFingerprint(dir, async () => {
		throw new Error("spawn failed");
	});
	assert.equal(thrown.complete, false);
});

test("fingerprint: a non-Git workspace is incomplete even with manifests", async (t) => {
	const dir = tmpDir(t, { "go.mod": "module x" });
	const fp = await computeFingerprint(dir, async () => ({ code: 128, stdout: "" }));
	assert.equal(fp.inGit, false);
	assert.equal(fp.complete, false);
});

test("fingerprint: submodules, nested repositories and undecodable names are incomplete", async (t) => {
	const dir = tmpDir(t, { "nested/file": "x" });
	for (const entry of [changed("lib", ".M", "S.M."), untracked("nested/"), untracked("bad�name")]) {
		const fp = await computeFingerprint(dir, gitExec(dir, { stdout: statusOutput(entry) }));
		assert.equal(fp.complete, false, JSON.stringify(entry));
	}
});

test("fingerprint: too many changed files are incomplete and not read", async (t) => {
	const dir = tmpDir(t);
	const entries = Array.from({ length: 257 }, (_, i) => untracked(`f${i}`)).join("");
	const fp = await computeFingerprint(dir, gitExec(dir, { stdout: statusOutput(entries) }));
	assert.equal(fp.dirtyCount, 257);
	assert.equal(fp.complete, false);
	assert.equal(fp.dirtyHash, undefined);
});

test("fingerprint: the byte budget covers all files together", async (t) => {
	const dir = tmpDir(t, { a: "x".repeat(600), b: "y".repeat(600) });
	const exec = gitExec(dir, { stdout: statusOutput(untracked("a") + untracked("b")) });
	const enough = await computeFingerprint(dir, exec, { bytes: 1300, ms: 5000, files: 10 });
	const tooLittle = await computeFingerprint(dir, exec, { bytes: 1000, ms: 5000, files: 10 });
	assert.equal(enough.complete, true, enough.incompleteReason);
	assert.equal(tooLittle.complete, false, "each file fits, both together do not");
	assert.match(tooLittle.incompleteReason ?? "", /byte budget/);
});

test("fingerprint: a hanging git call ends with the time budget", { timeout: 10_000 }, async (t) => {
	const dir = tmpDir(t);
	const fp = await computeFingerprint(dir, () => new Promise(() => {}), { bytes: 1000, ms: 50, files: 10 });
	assert.equal(fp.complete, false);
	assert.match(fp.incompleteReason ?? "", /time budget/);
});

// ---- safe reads ----

test("contentHashOfPath: content-sensitive; missing file is an observation", async (t) => {
	const dir = tmpDir(t, { "a.txt": "hello" });
	const a = await contentHashOfPath(dir, "a.txt");
	fs.writeFileSync(path.join(dir, "a.txt"), "hello!");
	const b = await contentHashOfPath(dir, "a.txt");
	assert.equal(a.incomplete, false);
	assert.notEqual(a.hash, b.hash);
	assert.deepEqual(await contentHashOfPath(dir, "gone.txt"), { hash: "absent", incomplete: false });
});

test("contentHashOfPath: a file over the budget is not read", async (t) => {
	const dir = tmpDir(t, { big: "x".repeat(2000) });
	const budget = { ...newBudget(), bytesLeft: 1000 };
	const r = await contentHashOfPath(dir, "big", budget);
	assert.equal(r.incomplete, true);
	assert.equal(budget.bytesLeft, 0, "later files stop early too");
});

test("contentHashOfPath: a directory is incomplete", async (t) => {
	const dir = tmpDir(t, { "sub/x": "1" });
	assert.equal((await contentHashOfPath(dir, "sub")).incomplete, true);
});

test("contentHashOfPath: a path through a symlinked directory leaving the repository is not read", async (t) => {
	const outside = tmpDir(t, { "secret.txt": "s" });
	const dir = tmpDir(t);
	fs.symlinkSync(outside, path.join(dir, "out"));
	const r = await contentHashOfPath(dir, "out/secret.txt");
	assert.equal(r.incomplete, true);
	assert.match(r.reason ?? "", /outside/);
});

test("named pipes are never opened for reading", { timeout: 10_000, skip: process.platform === "win32" }, async (t) => {
	const dir = tmpDir(t, { ".github/workflows/ok.yml": "on: push" });
	try {
		execFileSync("mkfifo", [path.join(dir, "probe"), path.join(dir, "requirements-dev.txt")]);
	} catch (error) {
		if (["EPERM", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) return t.skip("the environment does not permit creating named pipes");
		throw error;
	}
	assert.equal((await contentHashOfPath(dir, "probe")).incomplete, true);
	const m = await hashManifests(dir);
	assert.equal(m.incomplete, true);
	assert.match(m.reason ?? "", /regular file/);
});

test("hashManifests: content-sensitive, pattern files included, empty directory has no hash", async (t) => {
	const dir = tmpDir(t, { "package.json": '{"a":1}', "requirements-dev.txt": "x==1" });
	const a = await hashManifests(dir);
	fs.writeFileSync(path.join(dir, "requirements-dev.txt"), "x==2");
	const b = await hashManifests(dir);
	assert.equal(a.incomplete, false);
	assert.ok(a.hash);
	assert.notEqual(a.hash, b.hash);
	assert.deepEqual(await hashManifests(tmpDir(t)), { hash: undefined, incomplete: false });
});

test("hashManifests: a manifest symlink leaving the repository and too many files are incomplete", async (t) => {
	const outside = tmpDir(t, { Makefile: "all:" });
	const dir = tmpDir(t);
	fs.symlinkSync(path.join(outside, "Makefile"), path.join(dir, "Makefile"));
	assert.equal((await hashManifests(dir)).incomplete, true);
	const many = tmpDir(t, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`t${i}.config.js`, "x"])));
	assert.equal((await hashManifests(many)).incomplete, true);
});

// ---- observation ordering ----

test("observer: runs one at a time, joins only requests that have not started", async () => {
	const release: Array<() => void> = [];
	let started = 0;
	const observer = new WorkspaceObserver(
		(cwd) =>
			new Promise((resolve) => {
				const n = ++started;
				release.push(() => resolve({ ...completeFp, repo: cwd, head: `h${n}` }));
			}),
	);
	const first = observer.observe("/repo");
	await new Promise((r) => setImmediate(r));
	assert.equal(started, 1);
	const second = observer.observe("/repo");
	const third = observer.observe("/repo");
	assert.notEqual(first, second, "a running observation may predate the request");
	assert.equal(second, third, "a waiting observation is shared");
	assert.equal(started, 1, "no overlap");
	release[0]();
	assert.equal((await first).head, "h1");
	await new Promise((r) => setImmediate(r));
	release[1]();
	assert.equal((await second).head, "h2");
	assert.equal(observer.live("/repo")?.head, "h2");
	assert.equal(started, 2);
});

test("observer: a mutation during or after an observation makes it not live", async () => {
	let finish: () => void = () => {};
	const observer = new WorkspaceObserver(() => new Promise((resolve) => (finish = () => resolve(completeFp))));
	const p = observer.observe("/repo");
	await new Promise((r) => setImmediate(r));
	observer.markMutation();
	finish();
	await p;
	assert.equal(observer.live("/repo"), undefined);
});

test("observer: reset drops state and late results; other directories are not mixed up", async () => {
	const observer = new WorkspaceObserver(async () => completeFp);
	const p = observer.observe("/repo");
	observer.reset();
	await p;
	assert.equal(observer.live("/repo"), undefined);
	await observer.observe("/repo");
	assert.ok(observer.live("/repo"));
	assert.equal(observer.live("/other"), undefined);
});

// ---- metadata ----

test("commandIdentity: program and subcommand only", () => {
	assert.equal(commandIdentity("pytest tests/unit -x --tb=short"), "pytest");
	assert.equal(commandIdentity("npm test -- --watch"), "npm test");
	assert.equal(commandIdentity("curl -H 'Authorization: Bearer example-token' https://api.example.com/x"), "curl");
	assert.equal(commandIdentity("psql postgres://user:pass@host:5432/db"), "psql");
	assert.equal(commandIdentity("sudo pytest -x"), "pytest");
	assert.equal(commandIdentity("nohup ./scripts/check.sh --all"), "check.sh");
	assert.equal(commandIdentity("timeout 30 go test ./..."), "go test");
	assert.equal(commandIdentity("go build ./...\n# trailing note"), "go build");
});

test("commandIdentity: quoted assignments and unknown words do not leak", () => {
	assert.equal(commandIdentity("API_KEY='my secret key' pytest"), "pytest");
	assert.equal(commandIdentity("example-provider-key-placeholder"), "(other)");
	assert.equal(commandIdentity("https://user:pw@example.com/x"), "(other)");
});

test("scopeOfCommand: only existing repository paths are kept", (t) => {
	const dir = tmpDir(t, { "tests/unit/a_test.py": "", "src/x.ts": "" });
	assert.deepEqual(scopeOfCommand("pytest tests/unit/ src/x.ts", dir, dir).scope, ["tests/unit", "src/x.ts"]);
	assert.deepEqual(scopeOfCommand("pytest -x --tb=short", dir, dir).scope, ["*"]);
	assert.deepEqual(scopeOfCommand("go test ./...", dir, dir).scope, ["*"]);
	assert.deepEqual(scopeOfCommand("pytest tests/unit/", dir, undefined).scope, ["*"], "no repository, nothing to validate against");
});

test("scopeOfCommand: URLs, headers and tokens never become scope", (t) => {
	const dir = tmpDir(t);
	const command =
		"curl -H 'Authorization: Basic dXNlci9wYXNz' --token=abc/def https://user:example-password@example.com/x?token=example-token/1 tok/example-token && pytest";
	assert.deepEqual(scopeOfCommand(command, dir, dir).scope, ["*"]);
});

test("scopeOfCommand: arguments leading outside the repository are flagged, not stored", (t) => {
	const outside = tmpDir(t, { "tests/a.py": "" });
	const dir = tmpDir(t);
	fs.symlinkSync(outside, path.join(dir, "link.d"));
	for (const arg of [`${outside}/tests`, "../elsewhere", "--rootdir=/nonexistent-root", "link.d"]) {
		const r = scopeOfCommand(`pytest ${arg}`, dir, dir);
		assert.equal(r.outside, true, arg);
		assert.deepEqual(r.scope, ["*"], arg);
	}
});

test("validateScope: model-supplied paths get the same validation", (t) => {
	const dir = tmpDir(t, { "src/a.ts": "" });
	const r = validateScope(["src/a.ts", "https://example.invalid/?token=1", "../up", "missing/file", "/etc/hostname"], dir, dir);
	assert.deepEqual(r, { scope: ["src/a.ts"], rejected: 4 });
	assert.deepEqual(validateScope(undefined, dir, dir), { scope: ["*"], rejected: 0 });
	assert.deepEqual(validateScope(["src/a.ts"], dir, undefined), { scope: ["*"], rejected: 1 });
});

test("sanitizeNote: removes common secret shapes and bounds the length", () => {
	const note = sanitizeNote(
		"blocked: Authorization: Bearer example-token, see https://u:p@example.invalid/x?token=1 password='a b c' API_KEY=example-token example-github-token me@example.com",
	);
	for (const secret of ["example-token", "u:p", "a b c", "qwe123", "ghp_", "example.com"]) assert.ok(!note?.includes(secret), secret);
	assert.match(note ?? "", /^blocked/);
	assert.equal(sanitizeNote("needs a database"), "needs a database");
	assert.ok((sanitizeNote("word ".repeat(1000)) ?? "").length <= NOTE_CAP + 1);
	assert.equal(sanitizeNote(undefined), undefined);
});

test("display and error text carry no control characters or messages", () => {
	assert.equal(displayText("a\x1b[31m\nb", 50), "a [31m b");
	assert.equal(errorCode(Object.assign(new Error("workspace/sample/secret"), { code: "ENOSPC" })), "ENOSPC");
	assert.equal(errorCode(new Error("workspace/sample/secret")), "error");
});

test("manual statuses: neither an observed pass nor derived staleness can be reported", () => {
	assert.equal(MANUAL_STATUSES.has("passed"), false);
	assert.equal(MANUAL_STATUSES.has("stale"), false);
	assert.equal(MANUAL_STATUSES.has("skipped"), true);
});

// ---- storage ----

const segments = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
const totalBytes = (dir: string): number => segments(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
/** A process id that certainly belonged to a process that has ended. */
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid;

test("workspaceKey: stable, path-hashed, sanitised", () => {
	assert.equal(workspaceKey("workspace/my repo"), workspaceKey("workspace/my repo"));
	assert.match(workspaceKey("workspace/my repo"), /^my_repo-[0-9a-f]{8}$/);
	assert.notEqual(workspaceKey("workspace/my repo"), workspaceKey("workspace/my_repo"));
});

test("store: round trip, newest first, private permissions", (t) => {
	const dir = path.join(tmpDir(t), "state");
	const store = new EvidenceStore(dir);
	store.append(rec({ id: "r1" }));
	store.append(rec({ id: "r2" }));
	assert.deepEqual(readRecent(dir, 10).records.map((r) => r.id), ["r2", "r1"]);
	assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
	assert.equal(fs.statSync(path.join(dir, segments(dir)[0])).mode & 0o777, 0o600);
});

test("store: concurrent writers use separate files and lose nothing", (t) => {
	const dir = tmpDir(t);
	const a = new EvidenceStore(dir);
	const b = new EvidenceStore(dir);
	const n = SEGMENT_RECORDS + 20; // both writers roll over while the other one appends
	for (let i = 0; i < n; i++) {
		a.append(rec({ id: `a${i}` }));
		b.append(rec({ id: `b${i}` }));
	}
	const ids = new Set(readRecent(dir, MAX_RECORDS).records.map((r) => r.id));
	assert.equal(ids.size, 2 * n);
});

test("store: record and byte limits hold after many appends", (t) => {
	const dir = tmpDir(t);
	const store = new EvidenceStore(dir);
	for (let i = 0; i < MAX_RECORDS * 2 + 7; i++) store.append(rec({ id: `r${i}`, ts: new Date(1e12 + i).toISOString() }));
	const lines = segments(dir).reduce((n, f) => n + fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n").length, 0);
	assert.ok(lines <= MAX_RECORDS, `${lines} records`);
	assert.equal(readRecent(dir, 1).records[0].id, `r${MAX_RECORDS * 2 + 6}`, "newest kept");

	const big = tmpDir(t);
	const bigStore = new EvidenceStore(big);
	const scope = Array.from({ length: 16 }, (_, i) => `${i}${"x".repeat(250)}`);
	for (let i = 0; i < 300; i++) bigStore.append(rec({ id: `r${i}`, scope }));
	assert.ok(totalBytes(big) <= MAX_STORE_BYTES, `${totalBytes(big)} bytes`);
	for (const f of segments(big)) assert.ok(fs.statSync(path.join(big, f)).size <= SEGMENT_BYTES);
});

test("store: retention keeps a live writer's open segment and removes a dead writer's", (t) => {
	const dir = tmpDir(t);
	const fifty = `${JSON.stringify(rec({ id: "old" }))}\n`.repeat(50);
	const live = `00000001-${process.pid}-aaaaaaaa.open.jsonl`;
	const dead = `00000002-${deadPid()}-bbbbbbbb.open.jsonl`;
	fs.writeFileSync(path.join(dir, live), fifty);
	fs.writeFileSync(path.join(dir, dead), fifty);
	for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(dir, `0000001${i}-1-cccccccc.jsonl`), fifty);
	new EvidenceStore(dir).append(rec({ id: "new" }));
	const names = fs.readdirSync(dir);
	assert.ok(names.includes(live), "open segment of a running process is never deleted");
	assert.ok(!names.includes(dead), "open segment of an ended process is the oldest deletable one");
});

test("store: a failed append throws and the next one can succeed", (t) => {
	const root = tmpDir(t, { blocked: "a file where the directory should be" });
	assert.throws(() => new EvidenceStore(path.join(root, "blocked")).append(rec()));
	const store = new EvidenceStore(path.join(root, "ok"));
	assert.throws(() => store.append(rec({ uncertainty: "x".repeat(20_000) })), /too large/);
	store.append(rec({ id: "after" }));
	assert.deepEqual(readRecent(path.join(root, "ok"), 5).records.map((r) => r.id), ["after"]);
});

test("store: closed segments are released under their final name", (t) => {
	const dir = tmpDir(t);
	const store = new EvidenceStore(dir);
	store.append(rec({ id: "r1" }));
	assert.match(segments(dir)[0], /\.open\.jsonl$/);
	store.close();
	assert.doesNotMatch(segments(dir)[0], /\.open\.jsonl$/);
	store.append(rec({ id: "r2" }));
	assert.equal(segments(dir).length, 2, "a closed segment is never appended to again");
});

test("readRecent: damaged lines and foreign files are skipped and counted", (t) => {
	const dir = tmpDir(t, { "notes.jsonl": "not a segment" });
	new EvidenceStore(dir).append(rec({ id: "good" }));
	const lines = ['{"torn": ', "null", "[]", '"text"', JSON.stringify({ ...rec(), status: "great" }), JSON.stringify({ id: 1 })];
	fs.writeFileSync(path.join(dir, "00000001-1-aaaaaaaa.jsonl"), lines.join("\n"));
	fs.mkdirSync(path.join(dir, "00000002-1-aaaaaaaa.jsonl"));
	const r = readRecent(dir, 10);
	assert.deepEqual(r.records.map((x) => x.id), ["good"]);
	assert.equal(r.malformed, lines.length);
	assert.equal(r.unreadable, 1);
	assert.deepEqual(readRecent(path.join(dir, "missing"), 10), { records: [], malformed: 0, unreadable: 0 });
});

test("parseRecord: a record without usable optional fields is still safe to show", () => {
	const r = parseRecord(JSON.stringify({ id: "x", ts: "2026-01-01T00:00:00Z", cwd: "/r", status: "passed", source: "tool_result", scope: 7 }));
	assert.ok(r);
	assert.deepEqual(r.scope, ["*"]);
	assert.equal(freshnessOf(r, completeFp), "unverifiable");
});

test("parseRecord: raw command text of version 1 is reduced to its identity", () => {
	const r = parseRecord(JSON.stringify(rec({ v: 1, command: "curl -H 'Authorization: Bearer abc' https://example.invalid" })));
	assert.equal(r?.command, "curl");
});
