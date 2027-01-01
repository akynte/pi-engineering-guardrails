// Builds a disposable HOME that contains a copy of the user's Pi configuration, one Pi release
// (the candidate) and the user's wrappers. Nothing here points back at the live installation:
// credentials, sessions, trust decisions and application repositories are never copied.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

export const LIVE_HOME = process.env.PI_SAFE_UPDATE_LIVE_HOME || os.homedir();
const COPY = ["settings.json", "AGENTS.md", "agents", "extensions", "prompts", "skills", "mcp.json", "pi-essentials.json", "npm", "git", "docs", "compat"];
const WRAPPERS = ["pi-bash-capped", "pi-tool-run", "pi-pipe-status.bash", "pi-restricted", "pi-static", "pi-sandbox", "serena-langsync", "pi-config"];
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });

export function sandboxRoot() {
	const base = process.env.PI_SAFE_UPDATE_TMP || path.join(LIVE_HOME, ".cache", "pi-safe-update");
	fs.mkdirSync(base, { recursive: true, mode: 0o700 });
	return base;
}

export function buildSandbox({ releaseDir, version, stubUrl, mutate = [], liveAgent = path.join(LIVE_HOME, ".pi", "agent") }) {
	const W = fs.mkdtempSync(path.join(sandboxRoot(), "run-"));
	const home = path.join(W, "home");
	const agent = path.join(home, ".pi", "agent");
	const bin = path.join(home, ".local", "bin");
	fs.mkdirSync(agent, { recursive: true, mode: 0o700 });
	fs.mkdirSync(bin, { recursive: true });
	for (const name of COPY) {
		const src = path.join(liveAgent, name);
		if (fs.existsSync(src)) fs.cpSync(src, path.join(agent, name), { recursive: true, filter: (s) => !/\.bak[-.\w]*$/.test(s) });
	}
	// Absolute paths in settings (e.g. disabled external skills) must point into the sandbox home, or they match nothing.
	const sp = path.join(agent, "settings.json");
	if (fs.existsSync(sp)) fs.writeFileSync(sp, [...new Set([LIVE_HOME, os.homedir()])].reduce((t, h) => t.split(h).join(home), fs.readFileSync(sp, "utf8")));
	// Credentials, sessions and trust decisions are deliberately absent. The model file keeps
	// context windows, limits and sampling, but every endpoint points at the stub.
	const models = JSON.parse(fs.readFileSync(path.join(liveAgent, "models.json"), "utf8"));
	for (const p of Object.values(models.providers ?? {})) { p.baseUrl = stubUrl; p.apiKey = "test-key"; delete p.headers; }
	fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify(models, null, 2), { mode: 0o600 });
	fs.writeFileSync(path.join(agent, "trust.json"), "{}", { mode: 0o600 });
	// Release: a real copy, laid out as the installer lays it out.
	const inst = path.join(agent, "install");
	fs.mkdirSync(path.join(inst, "releases"), { recursive: true });
	fs.cpSync(releaseDir, path.join(inst, "releases", version), { recursive: true, verbatimSymlinks: true });
	fs.writeFileSync(path.join(inst, "current-version"), `${version}\n`);
	fs.writeFileSync(path.join(inst, "managed-install.json"), JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1", entrypoint: { type: "symlink", path: path.join(bin, "pi") } }));
	fs.mkdirSync(path.join(agent, "bin"));
	fs.copyFileSync(path.join(liveAgent, "bin", "pi"), path.join(agent, "bin", "pi"));
	fs.chmodSync(path.join(agent, "bin", "pi"), 0o755);
	for (const t of ["fd", "rg"]) if (fs.existsSync(path.join(liveAgent, "bin", t))) fs.symlinkSync(path.join(liveAgent, "bin", t), path.join(agent, "bin", t));
	fs.symlinkSync("../../.pi/agent/bin/pi", path.join(bin, "pi"));
	for (const w of WRAPPERS) {
		const src = path.join(LIVE_HOME, ".local", "bin", w);
		if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(bin, w)); fs.chmodSync(path.join(bin, w), 0o755); }
	}
	const skills = path.join(LIVE_HOME, ".agents", "skills");
	if (fs.existsSync(skills)) fs.cpSync(skills, path.join(home, ".agents", "skills"), { recursive: true });
	const proj = path.join(home, "proj");
	fs.mkdirSync(proj);
	sh("git", ["init", "-q"], { cwd: proj });
	fs.writeFileSync(path.join(proj, "README.md"), "fixture\n");

	let nodeDir = path.dirname(process.execPath);
	// Node must also exist inside pi-sandbox, which mounts only what lies under the (sandbox) home.
	const REAL = os.homedir();
	const m = nodeDir.startsWith(REAL + path.sep) && nodeDir.match(/^(.*\/(?:node-versions|installs\/node)\/[^/]+)\//);
	if (m) {
		const rel = path.relative(REAL, m[1]);
		fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
		spawnSync("cp", ["-al", m[1], path.join(home, rel)]);
		nodeDir = path.join(home, path.relative(REAL, nodeDir));
	}
	const env = {
		HOME: home, PATH: `${bin}:${nodeDir}:/usr/local/bin:/usr/bin:/bin`, LANG: "C.UTF-8", TERM: "dumb",
		PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_LOOP_GUARD_EVENTS: path.join(W, "loop-events.jsonl"),
		XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "", TMPDIR: path.join(W, "tmp"),
		PI_COMPACTION_AUDIT: path.join(W, "compaction-audit.jsonl"),
		PI_ALLOW_CHANGES: "1",           // runs with -p may change the fixture (decision-latch)
	};
	fs.mkdirSync(env.TMPDIR);
	const sb = {
		W, home, agent, bin, proj, env, version,
		file: (...p) => path.join(agent, ...p),
		/** Run a command in the sandbox; resolves with stdout/stderr/code. */
		run(cmd, args = [], { cwd = proj, timeout = 120000, input, env: extra = {} } = {}) {
			return new Promise((resolve) => {
				const c = spawn(cmd, args, { cwd, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
				let stdout = "", stderr = "", done = false;
				const finish = (code, signal) => { if (done) return; done = true; clearTimeout(t); resolve({ code, signal, stdout, stderr }); };
				const t = setTimeout(() => { c.kill("SIGKILL"); finish(null, "TIMEOUT"); }, timeout);
				c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
				c.on("error", (e) => { stderr += String(e); finish(127); });
				c.on("close", finish);
				c.stdin.on("error", () => {}); c.stdin.end(input ?? "");
			});
		},
		pi(args, o) { return sb.run(path.join(bin, "pi"), args, o); },
		cleanup() { fs.rmSync(W, { recursive: true, force: true }); },
	};
	for (const m of mutate) applyMutation(sb, m);
	return sb;
}

const QUESTIONS = "npm/node_modules/@rahularya01/pi-essentials/src/questions/index.ts";
const edit = (file, from, to) => { const t = fs.readFileSync(file, "utf8"); if (!t.includes(from)) throw new Error(`expected text not found in ${path.basename(file)}`); fs.writeFileSync(file, t.replace(from, () => to)); };

// Intentionally broken variants, used to prove a check can fail. Each edits only the sandbox copy.
export const MUTATIONS = {
	"loop-guard-off": (sb) => { const f = sb.file("extensions/loop-guard/index.ts"); fs.writeFileSync(f, `export default function () {}\n`); },
	"no-compaction-hook": (sb) => { const f = sb.file("extensions/compaction-guard/index.ts"); fs.writeFileSync(f, `export default function () {}\n`); },
	"static-reviewer-tools-widened": (sb) => { const f = sb.file("agents/static-reviewer.md"); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/^tools:.*$/m, "tools: read, grep, find, ls, bash, mcp__none__none")); },
	"no-pipe-report": (sb) => { fs.writeFileSync(path.join(sb.bin, "pi-pipe-status.bash"), "unset BASH_ENV\n"); },
	"no-trust-guard": (sb) => { fs.writeFileSync(sb.file("extensions/untrusted-config-guard/index.ts"), `export default function () {}\n`); },
	// The question tool is not registered; it forgets the answers; it reports a closed question like an answered one.
	"no-question-tool": (sb) => edit(sb.file(QUESTIONS), "export function registerQuestions(pi: ExtensionAPI): void {", "export function registerQuestions(pi: ExtensionAPI): void {\n  return;"),
	"answer-lost": (sb) => edit(sb.file(QUESTIONS), "formatAnswers(result.answers, result.cancelled)", '"The user has been asked."'),
	"cancel-shown-as-answer": (sb) => edit(sb.file(QUESTIONS), "formatAnswers(result.answers, result.cancelled)", 'result.cancelled ? "The user agreed." : formatAnswers(result.answers, false)'),
	// The time limit is enforced by timeout(1), whose own process group Pi's kill does not reach (the fault repaired by R8).
	"cancel-incomplete": (sb) => edit(path.join(sb.bin, "pi-bash-capped"), 'exec /usr/bin/python3 -I -S "$RUN" "$T" "${PI_TOOL_KILL_AFTER:-30}" "$@"', 'timeout -k 30 "$T" "$@"; rc=$?; [ "$rc" != 124 ] || echo "wall-clock limit" >&2; exit "$rc"'),
	// The decision hold is missing; it lets a write through; the guard that notices a missing hold is gone.
	"no-decision-latch": (sb) => fs.rmSync(sb.file("extensions/decision-latch"), { recursive: true }),
	"hold-allows-write": (sb) => edit(sb.file("extensions/decision-latch/logic.ts"), 'new Set(["read", ', 'new Set(["write", "read", '),
	"program-needs-no-flag": (sb) => edit(sb.file("extensions/decision-latch/index.ts"), 'ctx.mode !== "tui" && !nested', "!ctx.hasUI && !nested"),
	"phone-stop-ignored": (sb) => edit(sb.file("extensions/decision-latch/index.ts"), "if (isStop(event.text)) {", 'if (event.source !== "extension" && isStop(event.text)) {'),
	// Unclear words release the hold or a stop; one answer is taken over for another question; running commands are not named.
	"unclear-option-counts": (sb) => edit(sb.file("extensions/decision-latch/logic.ts"), "	if (words > LONG) return undefined;", "	return undefined;"),
	"typed-text-counts": (sb) => edit(sb.file("extensions/decision-latch/index.ts"), "const outcome = pick === typed || unclear(answer) ?", "const outcome = false ?"),
	"answer-spreads": (sb) => edit(sb.file("extensions/decision-latch/index.ts"), "const a = await settle(d);", "const a = answered[0].answer;"),
	"unclear-message-resumes": (sb) => edit(sb.file("extensions/decision-latch/index.ts"), "if (G.stopped && !resumes(event.text)) {", "if (false) {"),
	"running-not-named": (sb) => edit(sb.file("extensions/decision-latch/running.ts"), "	const groups = new Map", "	return [];\n	const groups = new Map"),
	"no-latch-watch": (sb) => edit(sb.file("extensions/untrusted-config-guard/index.ts"), "if (!latch.alive)", "if (false)"),
	"wrong-executable": (sb) => { fs.writeFileSync(path.join(sb.bin, "pi"), "", { flag: "w" }); fs.rmSync(path.join(sb.bin, "pi")); fs.writeFileSync(path.join(sb.bin, "pi"), "#!/bin/sh\necho 0.0.1\n", { mode: 0o755 }); },
	// pi-sandbox that also mounts the user's credentials file (a lost restriction).
	"sandbox-unrestricted": (sb) => { const f = path.join(sb.bin, "pi-sandbox"); const t = fs.readFileSync(f, "utf8"); const n = t.replace('ro "$H/.serena/language_servers"', 'ro "$H/.serena/language_servers"; ro "$A/auth.json"'); if (n === t) throw new Error("mutation did not apply"); fs.writeFileSync(f, n); },
	// pi-sandbox lets systemd-run rewrite $$ and ${NAME} (systemd 258 and later).
	"sandbox-rewrites-dollar": (sb) => edit(path.join(sb.bin, "pi-sandbox"), "--collect --expand-environment=no", "--collect"),
	"static-wrapper-widened": (sb) => { const f = path.join(sb.bin, "pi-static"); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("--tools read,grep,find,ls,mcp__none__none", "--tools read,grep,find,ls,bash,write,edit")); },
};
function applyMutation(sb, name) {
	const f = MUTATIONS[name];
	try { if (!f) throw new Error(`unknown mutation ${name}`); f(sb); }
	catch (e) { e.mutationError = true; e.message = `MUTATION NOT APPLIED: ${e.message}`; throw e; }
}
