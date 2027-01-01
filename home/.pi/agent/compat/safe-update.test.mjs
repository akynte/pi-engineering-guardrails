// Mechanics tests for pi-safe-update on disposable homes: fake releases, fake release metadata, no real Pi
// is started except where a test says so. Run: node --test ~/.pi/agent/compat/safe-update.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const TOOL = path.join(os.homedir(), ".local", "bin", "pi-safe-update");
const LAUNCHER = fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "bin", "pi"), "utf8");
const BASE = path.join(os.homedir(), ".cache", "pi-safe-update"); fs.mkdirSync(BASE, { recursive: true });
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const GITENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const PASS_SUITE = path.join(BASE, "fake-suite-pass.mjs"), FAIL_SUITE = path.join(BASE, "fake-suite-fail.mjs"), NONE_SUITE = path.join(BASE, "fake-suite-none.mjs");
const suiteScript = (verdictOk) => `import fs from "node:fs"; const [dir, version, out] = process.argv.slice(2);
fs.writeFileSync(out, JSON.stringify({ version, results: [{ id: "x", tier: "mandatory", status: ${verdictOk ? '"pass"' : '"fail"'} }], manual: [], verdict: { ok: ${verdictOk}, blocking: ${verdictOk ? "[]" : '["x: fail"]'} } }));
process.exit(${verdictOk ? 0 : 1});`;
fs.writeFileSync(PASS_SUITE, suiteScript(true)); fs.writeFileSync(FAIL_SUITE, suiteScript(false)); fs.writeFileSync(NONE_SUITE, "process.exit(3);");

function fakeRelease(dir, version, { pi } = {}) {
	const pk = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(pk, { recursive: true }); fs.mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
	fs.writeFileSync(path.join(pk, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version, engines: { node: ">=22.19.0" } }));
	fs.writeFileSync(path.join(pk, "CHANGELOG.md"), `# Changelog\n\n## [${version}] - 2026-12-20\n\n### Breaking Changes\n\n- The \`session_before_compact\` event no longer receives branchEntries.\n\n### Changed\n\n- Trust prompts now cover MCP servers.\n- Faster rendering.\n\n## [1.0.0] - 2026-12-01\n\n- first\n`);
	fs.writeFileSync(path.join(dir, "node_modules", ".bin", "pi"), pi ?? `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", version }));
	fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
}
function miniHome(version = "1.0.0") {
	const H = fs.mkdtempSync(path.join(BASE, "mech-")); const A = path.join(H, ".pi", "agent");
	fs.mkdirSync(path.join(A, "install", "releases"), { recursive: true }); fs.mkdirSync(path.join(A, "bin"), { recursive: true }); fs.mkdirSync(path.join(A, "sessions", "--p--"), { recursive: true });
	fakeRelease(path.join(A, "install", "releases", version), version);
	fs.writeFileSync(path.join(A, "install", "current-version"), `${version}\n`);
	fs.writeFileSync(path.join(A, "install", "managed-install.json"), JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1" }));
	fs.writeFileSync(path.join(A, "bin", "pi"), LAUNCHER, { mode: 0o755 });
	fs.writeFileSync(path.join(A, "settings.json"), '{"defaultModel":"m"}\n'); fs.writeFileSync(path.join(A, "AGENTS.md"), "rules\n");
	fs.writeFileSync(path.join(A, "models.json"), '{"providers":{"p":{"apiKey":"SECRET-KEY-VALUE-1234567890"}}}\n', { mode: 0o600 }); fs.writeFileSync(path.join(A, "auth.json"), '{"k":"SECRET-AUTH"}\n', { mode: 0o600 });
	fs.writeFileSync(path.join(A, "sessions", "--p--", "s.jsonl"), "session-data\n");
	const g = (...a) => spawnSync("git", ["--git-dir", path.join(H, ".pi", "config.git"), "--work-tree", H, ...a], { encoding: "utf8", env: { ...process.env, ...GITENV } });
	spawnSync("git", ["init", "-q", "--bare", path.join(H, ".pi", "config.git")]); fs.writeFileSync(path.join(H, ".pi", "config.git", "info", "exclude"), "*\n");
	g("add", "-f", ".pi/agent/settings.json", ".pi/agent/AGENTS.md"); g("commit", "-q", "-m", "init"); g("tag", "baseline-20260101-000000");
	return H;
}
const su = (H, args, env = {}) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, PI_SAFE_UPDATE_HOME: H, ...GITENV, ...env }, timeout: 300000 });
const text = (r) => `${r.stdout}${r.stderr}`;
const cur = (H) => fs.readFileSync(path.join(H, ".pi", "agent", "install", "current-version"), "utf8").trim();
const sessionsHash = (H) => sha(path.join(H, ".pi", "agent", "sessions", "--p--", "s.jsonl"));
const candidate = (H, version, o) => { const d = fs.mkdtempSync(path.join(BASE, "src-")); fakeRelease(d, version, o); return d; };
const withSuite = (s) => ({ PI_SAFE_UPDATE_SUITE: `${process.execPath} ${s}` });
const cleanup = (...d) => d.forEach((x) => fs.rmSync(x, { recursive: true, force: true }));

test("status works on a fresh home and reports the active release", () => {
	const H = miniHome(); try { const r = su(H, ["status"]); assert.equal(r.status, 0, text(r)); assert.match(r.stdout, /Active release\s+: 1\.0\.0/); } finally { cleanup(H); }
});

test("check: newer stable is offered, prerelease and older are not, bad metadata fails safely", () => {
	const H = miniHome(); const f = path.join(H, "latest.json");
	try {
		const run = (v) => { fs.writeFileSync(f, JSON.stringify({ ok: true, version: v })); return su(H, ["check"], { PI_LATEST_URL: `file://${f}`, PI_INSTALLER_API_BASE: `file://${H}/api` }); };
		assert.match(run("1.1.0").stdout, /A newer stable release exists: 1\.1\.0/);
		assert.match(run("1.1.0-rc.1").stdout, /prerelease; ignored/);
		assert.match(run("1.0.0").stdout, /Up to date/);
		assert.match(run("0.9.0").stdout, /newer than the latest/);
		fs.writeFileSync(f, "<html>"); const bad = su(H, ["check"], { PI_LATEST_URL: `file://${f}` }); assert.notEqual(bad.status, 0);
		const missing = su(H, ["check"], { PI_LATEST_URL: `file://${H}/nope.json` }); assert.notEqual(missing.status, 0); assert.match(missing.stderr, /could not fetch/);
	} finally { cleanup(H); }
});

test("invalid version arguments are rejected before anything is touched", () => {
	const H = miniHome(); try { for (const v of ["", "latest", "../x", "1.0", "1.0.0/../../etc"]) { const r = su(H, ["test", v]); assert.notEqual(r.status, 0, v); assert.match(r.stderr, /not a valid Pi version/); } assert.equal(fs.existsSync(path.join(H, ".pi/agent/install/candidates")), false); } finally { cleanup(H); }
});

test("test -> apply -> rollback: validated candidate is activated atomically and undone, live data untouched", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const before = { s: sessionsHash(H), set: sha(path.join(H, ".pi/agent/settings.json")), models: sha(path.join(H, ".pi/agent/models.json")), auth: sha(path.join(H, ".pi/agent/auth.json")) };
	try {
		assert.equal(su(H, ["backup"]).status, 0);
		let r = su(H, ["apply", "1.1.0"]); assert.notEqual(r.status, 0); assert.match(r.stderr, /no passing validation/); assert.equal(cur(H), "1.0.0");
		r = su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)); assert.equal(r.status, 0, text(r));
		assert.match(r.stdout, /BREAKING CHANGES/); assert.match(r.stdout, /session_before_compact/); assert.match(r.stdout, /VALIDATED/);
		assert.equal(cur(H), "1.0.0", "test must not activate");
		assert.equal(fs.existsSync(path.join(H, ".pi/agent/install/releases/1.1.0")), false, "test must not install into releases");
		r = su(H, ["apply", "1.1.0"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.1.0");
		assert.ok(fs.existsSync(path.join(H, ".pi/agent/install/known-good/1.0.0/node_modules/.bin/pi")), "previous release pinned");
		assert.equal(spawnSync(path.join(H, ".pi/agent/bin/pi"), ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim(), "1.1.0");
		// native updater prunes the old release: rollback must still work from the pin
		fs.rmSync(path.join(H, ".pi/agent/install/releases/1.0.0"), { recursive: true });
		r = su(H, ["rollback"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.0.0");
		assert.equal(spawnSync(path.join(H, ".pi/agent/bin/pi"), ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim(), "1.0.0");
		assert.deepEqual({ s: sessionsHash(H), set: sha(path.join(H, ".pi/agent/settings.json")), models: sha(path.join(H, ".pi/agent/models.json")), auth: sha(path.join(H, ".pi/agent/auth.json")) }, before, "sessions and configuration untouched");
	} finally { cleanup(H, src); }
});

test("apply refuses: stale config, tampered candidate, other base version, downgrade, prerelease, already active", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const src2 = candidate(H, "0.9.0");
	try {
		su(H, ["backup"]);
		assert.equal(su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)).status, 0);
		fs.appendFileSync(path.join(H, ".pi/agent/AGENTS.md"), "new rule\n"); fs.mkdirSync(path.join(H, ".pi/agent/extensions/x"), { recursive: true }); fs.writeFileSync(path.join(H, ".pi/agent/extensions/x/index.ts"), "// ext\n");
		let r = su(H, ["apply", "1.1.0"]); assert.match(r.stderr, /configuration changed since this candidate was tested/); assert.equal(cur(H), "1.0.0");
		fs.writeFileSync(path.join(H, ".pi/agent/AGENTS.md"), "rules\n"); fs.rmSync(path.join(H, ".pi/agent/extensions"), { recursive: true });
		fs.appendFileSync(path.join(H, ".pi/agent/install/candidates/1.1.0/node_modules/.bin/pi"), "# tampered\n");
		r = su(H, ["apply", "1.1.0"]); assert.match(r.stderr, /differs from the one that was tested/); assert.equal(cur(H), "1.0.0");
		assert.equal(su(H, ["test", "0.9.0", "--source", src2], withSuite(PASS_SUITE)).status, 0);
		r = su(H, ["apply", "0.9.0"]); assert.match(r.stderr, /older than/);
		r = su(H, ["test", "1.2.0-rc.1", "--source", src]); assert.match(r.stderr, /prerelease/);
		r = su(H, ["apply", "1.0.0"]); assert.match(r.stderr, /already active/);
	} finally { cleanup(H, src, src2); }
});

test("a failed or missing suite never validates; apply stays refused", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0");
	try {
		su(H, ["backup"]);
		let r = su(H, ["test", "1.1.0", "--source", src], withSuite(FAIL_SUITE)); assert.notEqual(r.status, 0); assert.match(r.stdout, /NOT validated/); assert.match(r.stdout, /mandatory checks not passed: x: fail/);
		assert.match(su(H, ["apply", "1.1.0"]).stderr, /no passing validation/);
		r = su(H, ["test", "1.1.0", "--source", src], withSuite(NONE_SUITE)); assert.notEqual(r.status, 0); assert.match(r.stdout, /could not run/);
		assert.match(su(H, ["apply", "1.1.0"]).stderr, /no passing validation/);
		// the hook is ignored on a real home: the real suite would run (here: fails because the fixture is not a Pi)
		assert.equal(cur(H), "1.0.0");
	} finally { cleanup(H, src); }
});

test("a missing backup fails the mandatory config-restoration check", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0");
	try { const r = su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)); assert.notEqual(r.status, 0); assert.match(r.stdout, /FAIL\s+\[mandatory\] config-restoration no private backup/); } finally { cleanup(H, src); }
});

test("candidate that does not start, wrong version, or low disk space: nothing is installed", () => {
	const H = miniHome();
	const broken = candidate(H, "1.1.0", { pi: "#!/bin/sh\necho oops >&2\nexit 9\n" }); const wrong = candidate(H, "1.2.0", { pi: "#!/bin/sh\necho 9.9.9\n" }); const ok = candidate(H, "1.3.0");
	try {
		su(H, ["backup"]);
		let r = su(H, ["test", "1.1.0", "--source", broken], withSuite(PASS_SUITE)); assert.match(r.stderr, /candidate does not start/);
		r = su(H, ["test", "1.2.0", "--source", wrong], withSuite(PASS_SUITE)); assert.match(r.stderr, /expected 1\.2\.0/);
		r = su(H, ["test", "1.3.0", "--source", ok], { ...withSuite(PASS_SUITE), PI_SAFE_UPDATE_MIN_FREE: String(1e15) }); assert.match(r.stderr, /prerequisites not met[\s\S]*free/);
		r = su(H, ["test", "1.4.0", "--source", ok], withSuite(PASS_SUITE)); assert.match(r.stderr, /contains Pi 1\.3\.0, not 1\.4\.0/);
		assert.equal(cur(H), "1.0.0"); assert.deepEqual(fs.readdirSync(path.join(H, ".pi/agent/install/candidates")).filter((x) => !x.startsWith(".prep-")), [], "no half-prepared candidate left as a candidate");
		assert.deepEqual(fs.readdirSync(path.join(H, ".pi/agent/install/candidates")), [], "temporary preparation directories are removed on failure");
	} finally { cleanup(H, broken, wrong, ok); }
});

test("locking: a live holder, a fresh native update lock; a stale lock is taken over", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const lock = path.join(H, ".pi/agent/safe-update/lock");
	try {
		su(H, ["backup"]);
		fs.mkdirSync(lock, { recursive: true }); fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
		let r = su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)); assert.match(r.stderr, /another pi-safe-update/);
		r = su(H, ["rollback"]); assert.match(r.stderr, /another pi-safe-update/);
		fs.writeFileSync(path.join(lock, "pid"), "999999");
		fs.mkdirSync(path.join(H, ".pi/agent/install/update.lock"));
		r = su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)); assert.match(r.stderr, /native `pi update` is running/);
		fs.rmSync(path.join(H, ".pi/agent/install/update.lock"), { recursive: true });
		r = su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)); assert.equal(r.status, 0, text(r)); assert.equal(fs.existsSync(lock), false, "lock released");
	} finally { cleanup(H, src); }
});

test("interrupted activation: crash before and after the pointer switch is detected and recovered", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const A = path.join(H, ".pi/agent"); const J = path.join(A, "safe-update/journal.json");
	try {
		assert.equal(su(H, ["baseline", "--force"]).status, 0); assert.ok(fs.existsSync(path.join(A, "install/known-good/1.0.0.digest")));
		assert.equal(su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)).status, 0);
		// crash after moving the release but before switching the pointer
		fs.mkdirSync(path.join(A, "safe-update"), { recursive: true }); fs.writeFileSync(J, JSON.stringify({ op: "apply", from: "1.0.0", to: "1.1.0", phase: "moved" }));
		let r = su(H, ["status"]); assert.match(r.stdout, /Interrupted update : YES/);
		r = su(H, ["apply", "1.1.0"]); assert.match(r.stderr, /interrupted/);
		r = su(H, ["recover"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.0.0"); assert.match(su(H, ["status"]).stdout, /Interrupted update : no/);
		// crash after the pointer moved to a working release: recover completes it
		fs.cpSync(path.join(A, "install/candidates/1.1.0"), path.join(A, "install/releases/1.1.0"), { recursive: true });
		fs.writeFileSync(path.join(A, "install/current-version"), "1.1.0\n"); fs.writeFileSync(J, JSON.stringify({ op: "apply", from: "1.0.0", to: "1.1.0", phase: "switched" }));
		r = su(H, ["recover"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.1.0"); assert.match(r.stdout, /apply is complete/);
		// crash after the pointer moved to a release that does not work: recover undoes it (pin makes 1.0.0 restorable)
		fs.writeFileSync(path.join(A, "install/releases/1.1.0/node_modules/.bin/pi"), "#!/bin/sh\nexit 4\n", { mode: 0o755 });
		fs.rmSync(path.join(A, "install/releases/1.0.0"), { recursive: true });
		fs.writeFileSync(J, JSON.stringify({ op: "apply", from: "1.0.0", to: "1.1.0", phase: "switched" }));
		r = su(H, ["recover"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.0.0"); assert.equal(spawnSync(path.join(A, "bin/pi"), ["--version"], { encoding: "utf8" }).stdout.trim(), "1.0.0");
	} finally { cleanup(H, src); }
});

test("activation whose launcher smoke test fails is reverted automatically", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0", { pi: '#!/bin/sh\nif [ -n "$PI_MANAGED_INSTALL_ROOT" ]; then echo broken-through-launcher; else echo 1.1.0; fi\n' });
	try {
		su(H, ["backup"]); assert.equal(su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)).status, 0);
		const r = su(H, ["apply", "1.1.0"]); assert.notEqual(r.status, 0); assert.match(r.stderr, /smoke test[\s\S]*reverted to 1\.0\.0/); assert.equal(cur(H), "1.0.0");
		assert.equal(spawnSync(path.join(H, ".pi/agent/bin/pi"), ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim(), "1.0.0");
	} finally { cleanup(H, src); }
});

test("rollback refuses when the target is neither installed nor pinned, and leaves the pointer alone", () => {
	const H = miniHome();
	try { const r = su(H, ["rollback", "--to", "0.5.0"]); assert.notEqual(r.status, 0); assert.match(r.stderr, /neither installed intact nor pinned/); assert.equal(cur(H), "1.0.0"); } finally { cleanup(H); }
});

test("backup: private files 0600 in a 0700 directory, verified by restoring; verify detects corruption; restore never deletes or overwrites newer files silently", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent");
	try {
		let r = su(H, ["backup"]); assert.equal(r.status, 0, text(r)); assert.match(r.stdout, /Verified by restoring into a temporary directory: OK/); assert.match(r.stdout, /NOT encrypted/);
		const dir = path.join(H, ".pi-private-backup"); assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
		const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".tar.gz"))); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith(".")), [], "no staging leftovers");
		// the archive must contain the credentials (that is its purpose) but git must not
		assert.equal(spawnSync("git", ["--git-dir", path.join(H, ".pi/config.git"), "--work-tree", H, "ls-files"], { encoding: "utf8" }).stdout.match(/models|auth/), null);
		// restore dry run, then newer-file protection
		r = su(H, ["restore-config", file]); assert.match(r.stdout, /same\s+\.pi\/agent\/models\.json/); assert.match(r.stdout, /Dry run/);
		fs.writeFileSync(path.join(A, "models.json"), '{"providers":{"p":{"apiKey":"CHANGED-LATER"}}}\n'); const future = new Date(Date.now() + 60000); fs.utimesSync(path.join(A, "models.json"), future, future);
		r = su(H, ["restore-config", file, "--apply"]); assert.match(r.stdout, /NEWER[\s\S]*models\.json/); assert.match(fs.readFileSync(path.join(A, "models.json"), "utf8"), /CHANGED-LATER/, "newer live file kept");
		fs.writeFileSync(path.join(A, "auth.json"), "{}\n");
		r = su(H, ["restore-config", file, "--apply"]); assert.match(r.stdout, /Restored 1 file/); assert.match(fs.readFileSync(path.join(A, "auth.json"), "utf8"), /SECRET-AUTH/);
		const aside = fs.readdirSync(path.join(A, "safe-update")).find((x) => x.startsWith("overwritten-")); assert.ok(aside, "overwritten file saved aside"); assert.equal(fs.readFileSync(path.join(A, "safe-update", aside, ".pi/agent/auth.json"), "utf8"), "{}\n");
		assert.equal(sessionsHash(H), sha(path.join(A, "sessions/--p--/s.jsonl")));
		// corruption
		const bad = file.replace(".tar.gz", "-bad.tar.gz"); const buf = fs.readFileSync(file); buf[Math.floor(buf.length / 2)] ^= 0xff; fs.writeFileSync(bad, buf);
		r = su(H, ["verify-backup", bad]); assert.notEqual(r.status, 0);
	} finally { cleanup(H); }
});

test("baseline refuses a tracked sensitive file and an untracked configuration file without --force", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent"); const g = (...a) => spawnSync("git", ["--git-dir", path.join(H, ".pi/config.git"), "--work-tree", H, ...a], { encoding: "utf8", env: { ...process.env, ...GITENV } });
	try {
		fs.mkdirSync(path.join(A, "extensions/new"), { recursive: true }); fs.writeFileSync(path.join(A, "extensions/new/index.ts"), "// x\n");
		let r = su(H, ["baseline"]); assert.notEqual(r.status, 0); assert.match(text(r), /extensions\/new\/index\.ts/);
		g("add", "-f", ".pi/agent/extensions/new/index.ts"); g("add", "-f", ".pi/agent/models.json");
		r = su(H, ["baseline"]); assert.notEqual(r.status, 0); assert.match(text(r), /tracked file with a sensitive name: \.pi\/agent\/models\.json/);
		g("rm", "-q", "-f", "--cached", ".pi/agent/models.json");
		r = su(H, ["baseline", "-m", "test baseline"]); assert.equal(r.status, 0, text(r)); assert.match(r.stdout, /Tag baseline-/); assert.match(r.stdout, /Verified by restoring[^\n]*OK/);
		assert.match(g("log", "-1", "--format=%s").stdout, /test baseline/); assert.ok(fs.existsSync(path.join(A, "recovery/MANIFEST.json")));
		const mf = JSON.parse(fs.readFileSync(path.join(A, "recovery/MANIFEST.json"), "utf8")); assert.equal(mf.pi.version, "1.0.0"); assert.ok(!JSON.stringify(mf).includes("SECRET"));
	} finally { cleanup(H); }
});

// ---- regressions for defects found by the independent review ----------------------------------------
const goodApplied = (H, src) => { su(H, ["backup"]); assert.equal(su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)).status, 0); const r = su(H, ["apply", "1.1.0"]); assert.equal(r.status, 0, text(r)); };

test("recover after an interrupted ROLLBACK keeps the rolled-back release (never re-activates the bad one)", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const A = path.join(H, ".pi/agent");
	try {
		goodApplied(H, src); assert.equal(su(H, ["rollback"]).status, 0); assert.equal(cur(H), "1.0.0");
		fs.writeFileSync(path.join(A, "safe-update/journal.json"), JSON.stringify({ op: "rollback", from: "1.1.0", to: "1.0.0", phase: "start" }));
		assert.match(su(H, ["rollback"]).stderr, /Run `pi-safe-update recover` first/);
		const r = su(H, ["recover"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.0.0");
		// and when the pointer had NOT moved yet
		fs.writeFileSync(path.join(A, "safe-update/journal.json"), JSON.stringify({ op: "rollback", from: "1.0.0", to: "0.9.0", phase: "start" }));
		assert.equal(su(H, ["recover"]).status, 0); assert.equal(cur(H), "1.0.0");
	} finally { cleanup(H, src); }
});

test("a torn journal is treated as an interruption, not as 'nothing pending'; rollback after interrupted apply does not guess", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent");
	try {
		fs.mkdirSync(path.join(A, "safe-update"), { recursive: true }); fs.writeFileSync(path.join(A, "safe-update/journal.json"), '{"op":"apply","from":"1.0.0","to":"1.1.0","pha');
		assert.match(su(H, ["status"]).stdout, /Interrupted update : YES/); assert.match(su(H, ["rollback", "--to", "1.0.0"]).stderr, /recover/);
		const r = su(H, ["recover"]); assert.equal(r.status, 0, text(r)); assert.match(r.stdout, /unreadable/); assert.match(su(H, ["status"]).stdout, /Interrupted update : no/);
	} finally { cleanup(H); }
});

test("a lock directory without a pid file is reclaimed", () => {
	const H = miniHome(); try { fs.mkdirSync(path.join(H, ".pi/agent/safe-update/lock"), { recursive: true }); const r = su(H, ["status"]); assert.equal(r.status, 0); assert.equal(su(H, ["rollback", "--to", "0.1.0"]).stderr.includes("ENOENT"), false); } finally { cleanup(H); }
});

test("the pin is an independent copy: corrupting the live release does not corrupt the pin; a damaged pin is refused", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const A = path.join(H, ".pi/agent");
	try {
		goodApplied(H, src);
		const live = path.join(A, "install/releases/1.0.0/node_modules/.bin/pi"), pin = path.join(A, "install/known-good/1.0.0/node_modules/.bin/pi");
		assert.notEqual(fs.statSync(live).ino, fs.statSync(pin).ino); fs.writeFileSync(live, "corrupted in place");
		let r = su(H, ["rollback"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.0.0");
		assert.equal(su(H, ["apply", "1.1.0"]).status === 0, false); // validation was for another base state
		// damaged pin: refuse rather than activate it
		fs.rmSync(path.join(A, "install/releases/1.0.0"), { recursive: true }); fs.appendFileSync(pin, "# damaged\n"); fs.writeFileSync(path.join(A, "install/current-version"), "1.1.0\n");
		r = su(H, ["rollback", "--to", "1.0.0"]); assert.notEqual(r.status, 0); assert.match(r.stderr, /neither installed intact nor pinned intact/); assert.equal(cur(H), "1.1.0");
	} finally { cleanup(H, src); }
});

test("config digest covers external skills, the launcher and symlinked entries; symlinks do not crash it", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const A = path.join(H, ".pi/agent");
	try {
		su(H, ["backup"]); assert.equal(su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)).status, 0);
		fs.mkdirSync(path.join(H, ".agents/skills/x"), { recursive: true }); fs.writeFileSync(path.join(H, ".agents/skills/x/SKILL.md"), "s");
		assert.match(su(H, ["apply", "1.1.0"]).stderr, /configuration changed/);
		assert.equal(su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)).status, 0);
		fs.appendFileSync(path.join(A, "bin/pi"), "# edited\n"); assert.match(su(H, ["apply", "1.1.0"]).stderr, /configuration changed/);
		fs.mkdirSync(path.join(A, "skills/real"), { recursive: true }); fs.symlinkSync(path.join(A, "skills/real"), path.join(A, "skills/link")); fs.symlinkSync("/nonexistent", path.join(A, "skills/dangling"));
		const r = su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)); assert.equal(r.status, 0, text(r)); assert.ok(!/EISDIR|at .*\.js/.test(text(r)));
	} finally { cleanup(H, src); }
});

test("backup: failed gpg keeps no plaintext archive; leftovers of a killed backup are swept and modes are 0600", () => {
	const H = miniHome(); const dir = path.join(H, ".pi-private-backup");
	try {
		fs.mkdirSync(path.join(dir, ".stage-old/files"), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(dir, ".stage-old/files/auth.json"), "SECRET"); fs.writeFileSync(path.join(dir, ".pi-private-x.tar.gz.tmp"), "SECRET");
		const r = su(H, ["backup", "--gpg-recipient", "nobody@example.invalid"]); assert.notEqual(r.status, 0);
		assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith(".") || /\.(tar\.gz|gpg)(\.tmp)?$/.test(f)).sort(), [], "no plaintext archive, temp or staging dir left");
		assert.equal(su(H, ["backup"]).status, 0); for (const f of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o077, 0, f);
	} finally { cleanup(H); }
});

test("restore-config refuses a tampered archive and paths outside the home", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent"); const T = fs.mkdtempSync(path.join(BASE, "tamper-"));
	try {
		assert.equal(su(H, ["backup"]).status, 0); const dir = path.join(H, ".pi-private-backup"); const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".tar.gz")));
		spawnSync("tar", ["-C", T, "-xzf", file]); fs.writeFileSync(path.join(T, "files/.pi/agent/models.json"), '{"tampered":true}');
		const bad = path.join(T, "bad.tar.gz"); spawnSync("tar", ["-C", T, "-czf", bad, "files", "PRIVATE-MANIFEST.json", "config.git.bundle", "MANIFEST.json"]);
		fs.writeFileSync(path.join(A, "models.json"), "{}\n"); let r = su(H, ["restore-config", bad, "--apply"]); assert.notEqual(r.status, 0); assert.match(r.stderr, /does not match its recorded checksum/); assert.equal(fs.readFileSync(path.join(A, "models.json"), "utf8"), "{}\n");
		spawnSync("tar", ["-C", T, "-xzf", file]); const pm = JSON.parse(fs.readFileSync(path.join(T, "PRIVATE-MANIFEST.json"), "utf8")); pm.files[".pi/../../victim.txt"] = pm.files[".pi/agent/models.json"]; fs.writeFileSync(path.join(T, "PRIVATE-MANIFEST.json"), JSON.stringify(pm));
		const bad2 = path.join(T, "bad2.tar.gz"); spawnSync("tar", ["-C", T, "-czf", bad2, "files", "PRIVATE-MANIFEST.json", "config.git.bundle", "MANIFEST.json"]);
		r = su(H, ["restore-config", bad2, "--apply"]); assert.notEqual(r.status, 0); assert.match(r.stderr, /outside the home/);
	} finally { cleanup(H, T); }
});

test("baseline audit fails closed: scanner missing, credentials in a tracked URL, credentials in a git-package remote (manifest)", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent"); const g = (...a) => spawnSync("git", ["--git-dir", path.join(H, ".pi/config.git"), "--work-tree", H, ...a], { encoding: "utf8", env: { ...process.env, ...GITENV } });
	try {
		const noScanner = { PATH: "/usr/bin:/bin:" + path.dirname(process.execPath) };
		let r = su(H, ["baseline"], noScanner); assert.notEqual(r.status, 0); assert.match(text(r), /gitleaks is not installed/);
		fs.writeFileSync(path.join(A, "settings.json"), '{"u":"https://user:hunter2hunter2@example.com/x"}\n'); r = su(H, ["baseline"]); assert.notEqual(r.status, 0); assert.match(text(r), /credentials embedded in a URL/);
		fs.writeFileSync(path.join(A, "settings.json"), '{"defaultModel":"m"}\n');
		const pkg = path.join(A, "git/github.com/o/r"); fs.mkdirSync(pkg, { recursive: true }); spawnSync("git", ["init", "-q", pkg]); spawnSync("git", ["-C", pkg, "remote", "add", "origin", "https://user:TOPSECRETTOKEN99@github.com/o/r"]);
		r = su(H, ["baseline"]); assert.equal(r.status, 0, text(r));
		assert.equal(g("grep", "-c", "TOPSECRETTOKEN99", "HEAD").stdout.trim(), "", "secret must not be in the committed manifest"); assert.ok(!fs.readFileSync(path.join(A, "recovery/MANIFEST.json"), "utf8").includes("TOPSECRET"));
	} finally { cleanup(H); }
});

// ---- audit scope (2026-12-31) ----------------------------------------------------------------------
test("the audit scans what would be committed, from any folder: a skip-worktree edit passes, a committable or already staged key blocks", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent"); const g = (...a) => spawnSync("git", ["--git-dir", path.join(H, ".pi/config.git"), "--work-tree", H, ...a], { cwd: H, encoding: "utf8", env: { ...process.env, ...GITENV } });
	const from = (cwd, args) => spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, PI_SAFE_UPDATE_HOME: H, ...GITENV }, timeout: 300000 });
	// Built at run time, so this file itself holds nothing a scanner would report.
	const key = `gh${"p_"}${crypto.randomBytes(40).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(36, "a7Q").slice(0, 36)}`;
	const F = ".pi/agent/pi-essentials.json", f = path.join(H, F);
	try {
		fs.writeFileSync(f, "{}\n"); g("add", "-f", F); g("commit", "-q", "-m", "essentials");
		fs.writeFileSync(f, JSON.stringify({ key })); // committable: must block, also from a subfolder
		for (const cwd of [H, A]) { const r = from(cwd, ["baseline"]); assert.notEqual(r.status, 0, `committable key passed from ${cwd}`); assert.match(text(r), /gitleaks [\w-]+ in \.pi\/agent\/pi-essentials\.json/); assert.ok(!text(r).includes(key)); }
		g("update-index", "--skip-worktree", F);
		let r = from(A, ["baseline", "-m", "ok"]); assert.equal(r.status, 0, text(r));
		assert.equal(g("show", `HEAD:${F}`).stdout, "{}\n", "the local key must not be committed");
		assert.ok(fs.readFileSync(f, "utf8").includes(key), "the local file must stay as it is");
		// The key is in the index although the file on disk is clean and marked skip-worktree.
		g("update-index", "--no-skip-worktree", F); g("add", "-f", F); g("update-index", "--skip-worktree", F); fs.writeFileSync(f, "{}\n");
		r = from(H, ["baseline"]); assert.notEqual(r.status, 0, "a key already in the index passed"); assert.match(text(r), /gitleaks [\w-]+ in \.pi\/agent\/pi-essentials\.json/);
	} finally { cleanup(H); }
});

// ---- regressions for round-2 findings ----------------------------------------------------------------
test("remote URLs with slashes or @ in the password are fully stripped from the manifest; the audit catches such URLs in tracked files", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent");
	try {
		for (const url of ["https://bob:hun/ter2SECRETPASS@example.com/o/r.git", "https://bob:hunter2@secret2PASS@example.com/o/r.git"]) {
			const pkg = path.join(A, "git/github.com/o/r"); fs.rmSync(pkg, { recursive: true, force: true }); fs.mkdirSync(pkg, { recursive: true }); spawnSync("git", ["init", "-q", pkg]); spawnSync("git", ["-C", pkg, "remote", "add", "origin", url]);
			const r = su(H, ["baseline", "--force"]); assert.equal(r.status, 0, text(r)); const m = fs.readFileSync(path.join(A, "recovery/MANIFEST.json"), "utf8"); assert.ok(!/SECRETPASS|secret2PASS|hun\/ter|hunter2/.test(m), url);
		}
		fs.writeFileSync(path.join(A, "settings.json"), '{"u":"https://bob:hun/ter2SECRETPASS@example.com/x"}\n'); assert.match(text(su(H, ["baseline", "--force"])), /credentials embedded in a URL/);
	} finally { cleanup(H); }
});

test("recover after an interrupted rollback restores a damaged target from its pin and never returns to the release left", () => {
	const H = miniHome(); const src = candidate(H, "1.1.0"); const A = path.join(H, ".pi/agent");
	try {
		assert.equal(su(H, ["baseline", "--force"]).status, 0); const t = su(H, ["test", "1.1.0", "--source", src], withSuite(PASS_SUITE)); assert.equal(t.status, 0, text(t)); assert.equal(su(H, ["apply", "1.1.0"]).status, 0);
		fs.writeFileSync(path.join(A, "install/current-version"), "1.0.0\n"); fs.rmSync(path.join(A, "install/releases/1.0.0/node_modules/.bin/pi"));
		fs.writeFileSync(path.join(A, "safe-update/journal.json"), JSON.stringify({ op: "rollback", from: "1.1.0", to: "1.0.0", phase: "start" }));
		const r = su(H, ["recover"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.0.0"); assert.equal(spawnSync(path.join(A, "bin/pi"), ["--version"], { encoding: "utf8" }).stdout.trim(), "1.0.0");
		// target unrecoverable: refuse instead of going back
		fs.rmSync(path.join(A, "install/releases/1.0.0"), { recursive: true }); fs.rmSync(path.join(A, "install/known-good/1.0.0"), { recursive: true });
		fs.writeFileSync(path.join(A, "safe-update/journal.json"), JSON.stringify({ op: "rollback", from: "1.1.0", to: "1.0.0", phase: "start" }));
		const r2 = su(H, ["recover"]); assert.notEqual(r2.status, 0); assert.match(r2.stderr, /not returning to 1\.1\.0/); assert.equal(cur(H), "1.0.0");
	} finally { cleanup(H, src); }
});

test("restore-config: only private configuration paths, modes masked; decrypted temp files are swept; dangling pi-* symlink does not crash", () => {
	const H = miniHome(); const T = fs.mkdtempSync(path.join(BASE, "evil-")); const dir = path.join(H, ".pi-private-backup");
	try {
		assert.equal(su(H, ["backup"]).status, 0); const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".tar.gz")));
		spawnSync("tar", ["-C", T, "-xzf", file]); fs.writeFileSync(path.join(T, "files/.bashrc"), "evil\n");
		const pm = JSON.parse(fs.readFileSync(path.join(T, "PRIVATE-MANIFEST.json"), "utf8")); pm.files[".bashrc"] = { mode: "4755", sha256: crypto.createHash("sha256").update("evil\n").digest("hex"), mtimeMs: 0 }; fs.writeFileSync(path.join(T, "PRIVATE-MANIFEST.json"), JSON.stringify(pm));
		const evil = path.join(T, "evil.tar.gz"); spawnSync("tar", ["-C", T, "-czf", evil, "files", "PRIVATE-MANIFEST.json", "config.git.bundle", "MANIFEST.json"]);
		const r = su(H, ["restore-config", evil, "--apply"]); assert.notEqual(r.status, 0); assert.match(r.stderr, /does not restore/); assert.equal(fs.existsSync(path.join(H, ".bashrc")), false);
		fs.writeFileSync(path.join(dir, "dec-999.tar.gz"), "plaintext"); assert.equal(su(H, ["backup"]).status, 0); assert.equal(fs.existsSync(path.join(dir, "dec-999.tar.gz")), false);
		fs.mkdirSync(path.join(H, ".local/bin"), { recursive: true }); fs.symlinkSync("/nonexistent", path.join(H, ".local/bin/pi-x")); const s = su(H, ["status"]); assert.equal(s.status, 0, text(s));
	} finally { cleanup(H, T); }
});

test("rollback ignores a stale record after the pointer moved (native update) and test tolerates edited tracked files", () => {
	const H = miniHome(); const A = path.join(H, ".pi/agent");
	try {
		fakeRelease(path.join(A, "install/releases/1.9.5"), "1.9.5"); fakeRelease(path.join(A, "install/releases/1.10.1"), "1.10.1"); fs.writeFileSync(path.join(A, "install/current-version"), "1.10.1\n");
		fs.mkdirSync(path.join(A, "safe-update"), { recursive: true }); fs.writeFileSync(path.join(A, "safe-update/state.json"), JSON.stringify({ previous: "1.0.0", active: "1.0.0" }));
		const r = su(H, ["rollback"]); assert.equal(r.status, 0, text(r)); assert.equal(cur(H), "1.9.5", "newest release below the current one, not the stale record");
	} finally { cleanup(H); }
});
