/**
 * serena-langsync — keeps Serena's per-project language servers in step with the project, without
 * the model or the user doing anything.
 *
 * Serena (2.1.0) detects languages only once, when it first writes .serena/project.yml, enables
 * only the most common language, starts every configured server eagerly and stops all of them when
 * one fails, and reads project.yml only at startup. Pi's mcp.json servers cannot be restarted by an
 * extension, but servers an extension registers are restarted when re-registered with a new config.
 *
 * So this extension owns the "serena" MCP server (config in ./serena.json, same tools/exposure as
 * the former mcp.json entry) and:
 *   - at load: runs `serena-langsync sync` (no installs) and registers Serena;
 *   - at session start in a trusted project: installs/verifies missing servers in the background
 *     (`sync --install`) and restarts Serena if the language list changed;
 *   - mid-session: after write/edit/bash tool calls (turn end) and before each prompt (files changed
 *     outside Pi: checkout, editors), compares a cheap manifest signature (git ls-files, ~10–30 ms);
 *     only when it changes does it re-sync, and it restarts Serena only if languages were added.
 * Subagents (PI_ESSENTIALS_SUBAGENT=1) only register Serena; they never sync or install.
 *
 * While decision-latch holds changes, it neither writes project.yml nor installs anything; it catches up at the
 * next turn or prompt after the hold ends.
 *
 * Trust: all of the above, including starting Serena, happens only where trust.json holds a saved
 * "yes" (use /trust, then restart). Pi reports a folder without .pi resources as trusted even with
 * no decision, so ctx.isProjectTrusted() alone is not enough. PI_RESTRICTED=1 turns it all off.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ExtensionAPI, getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";

const HELPER = process.env.SERENA_LANGSYNC_BIN || path.join(os.homedir(), ".local", "bin", "serena-langsync");
const SERVER_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), "serena.json");
const SERVER_NAME = "serena";
const QUICK_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 30 * 60_000;
const KILL_AFTER_MS = 3_000;
/** Ends the helper that is running now, if any. */
let running: (() => void) | undefined;
const WRITE_TOOLS = new Set(["write", "edit", "bash"]);

type SyncResult = {
	root?: string | null;
	changed?: boolean;
	added?: string[];
	pending?: Record<string, string>;
	configured?: string[] | null;
	error?: string;
	paused?: boolean; // ended because a hold began
};

function runHelper(args: string[], cwd: string, timeout: number): Promise<SyncResult> {
	return new Promise((resolve) => {
		// Own process group: a hold must also end the installers that the helper started.
		const child = spawn(HELPER, args, { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"] });
		let out = "", ended = "", kill: NodeJS.Timeout | undefined;
		const signal = (s: NodeJS.Signals) => { try { process.kill(-(child.pid as number), s); } catch { /* already gone */ } };
		const end = (why: string) => {
			if (ended || !child.pid) return;
			ended = why;
			signal("SIGTERM");
			kill = setTimeout(() => signal("SIGKILL"), KILL_AFTER_MS);
		};
		const timer = setTimeout(() => end("timed out"), timeout);
		const finish = (res: SyncResult) => { clearTimeout(timer); if (running === pause) running = undefined; resolve(res); };
		const pause = () => end("paused");
		running = pause;
		child.stdout.on("data", (d) => { if (out.length < 1 << 20) out += d; });
		child.on("error", (err) => finish({ error: String(err.message).split("\n")[0] }));
		child.on("close", () => {
			if (kill) { clearTimeout(kill); signal("SIGKILL"); }
			if (ended === "paused") return finish({ paused: true });
			try {
				finish(JSON.parse(out.trim().split("\n").pop() || "{}"));
			} catch {
				finish({ error: ended || "no output" });
			}
		});
	});
}

export default function serenaLangsync(pi: ExtensionAPI) {
	if (process.env.PI_RESTRICTED === "1") return; // no Serena, no installs, no project.yml writes
	let base: any;
	try {
		base = JSON.parse(fs.readFileSync(SERVER_FILE, "utf8"));
	} catch (e) {
		return; // no config: leave Serena to whatever mcp.json says
	}
	const helperOk = fs.existsSync(HELPER);
	const nested = process.env.PI_ESSENTIALS_SUBAGENT === "1";
	let generation = 0;
	const register = () => {
		const env = { ...(base.env ?? {}), SERENA_LANGSYNC_GEN: String(generation) };
		pi.registerMcpServer(SERVER_NAME, { ...base, env });
	};

	let cwd = process.cwd();
	let last: SyncResult = {};
	let manifestRe: RegExp[] = [];
	let excludedDirs = new Set<string>();
	let signature = "";
	let dirty = false;
	let busy: Promise<void> = Promise.resolve();
	const reported = new Set<string>();

	const computeSignature = (root: string | null | undefined): string => {
		if (!root || !fs.existsSync(path.join(root, ".git")) || manifestRe.length === 0) return "";
		try {
			const out = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], {
				timeout: 10_000,
				maxBuffer: 256 << 20,
			}).toString();
			const hits: string[] = [];
			for (const f of out.split("\0")) {
				if (!f) continue;
				const parts = f.split("/");
				const name = parts[parts.length - 1];
				if (!manifestRe.some((re) => re.test(name))) continue;
				if (parts.slice(0, -1).some((p) => excludedDirs.has(p))) continue;
				hits.push(f);
			}
			return createHash("sha1").update(hits.sort().join("\n")).digest("hex");
		} catch {
			return signature; // unknown: treat as unchanged
		}
	};

	const report = (res: SyncResult, ctx: any) => {
		if (!ctx?.hasUI) return;
		if (res.error && !reported.has(`err:${res.error}`)) {
			reported.add(`err:${res.error}`);
			ctx.ui.notify(`serena-langsync: ${res.error} (Serena keeps its current languages)`, "warning");
		}
		for (const [k, why] of Object.entries(res.pending ?? {})) {
			if (reported.has(k)) continue;
			reported.add(k);
			ctx.ui.notify(`serena-langsync: ${k} not enabled — ${why}. Use grep/read and the build tools for ${k}.`, "warning");
		}
	};

	const applyChange = (res: SyncResult, ctx: any, why: string) => {
		if (!res.changed || !res.added?.length) return;
		generation += 1;
		register(); // new config -> Pi closes the old Serena process and starts a new one
		const langs = (res.configured ?? []).join(", ");
		if (ctx?.hasUI) ctx.ui.notify(`serena-langsync: added ${res.added.join(", ")} (${why}); Serena restarted with ${langs}`, "info");
		pi.sendMessage(
			{
				customType: "serena-langsync",
				content: `Serena now has language servers for: ${langs} (added ${res.added.join(", ")}). Use Serena symbol tools for these languages.`,
				display: true,
			},
			// During a run: before the next model call; when idle: with the next prompt.
			{ deliverAs: ctx?.isIdle?.() === false ? "steer" : "nextTurn" },
		);
	};

	const resync = (ctx: any, why: string, install: boolean) => {
		busy = busy.then(async () => {
			if (closed) return;
			if (held(ctx)) { paused = true; return; } // it waited in line until after a hold began
			const res = await runHelper(["sync", "--json", ...(install ? ["--install"] : [])], cwd, install ? INSTALL_TIMEOUT_MS : QUICK_TIMEOUT_MS);
			if (closed) return;
			if (res.paused) { paused = true; return; }
			last = res;
			registerLate();
			report(res, ctx);
			applyChange(res, ctx, why);
			signature = computeSignature(res.root ?? last.root);
		});
		return busy;
	};

	let active = false; // true only in an explicitly trusted folder
	let paused = false; // the start-up sync was put off because of a hold
	const held = (ctx: any): boolean => {
		const q = { ctx, held: false };
		pi.events.emit("decision-latch:check", q); // answered before emit returns
		return q.held;
	};

	// A hold or a stop pauses what runs now. It is done again, from the start, once nothing is open.
	pi.events.on("decision-latch:held", () => running?.());
	pi.on("session_shutdown", () => { closed = true; running?.(); });

	let closed = false;
	let late = false; // Serena waits for the first sync, because it would write a missing project.yml itself
	const registerLate = () => { if (late) { late = false; register(); } };
	const hasProjectFile = () => {
		for (let d = cwd; ; d = path.dirname(d)) {
			if (fs.existsSync(path.join(d, ".serena", "project.yml"))) return true;
			if (fs.existsSync(path.join(d, ".git")) || d === path.dirname(d)) return false;
		}
	};

	const syncBeforeStart = (hold: boolean) => {
		if (nested || !helperOk) return;
		try {
			const pat = JSON.parse(execFileSync(HELPER, ["patterns"], { timeout: QUICK_TIMEOUT_MS }).toString());
			manifestRe = pat.manifests.map((p: string) => new RegExp(`^(?:${p})$`));
			excludedDirs = new Set(pat.excluded_dirs);
			if (hold) return;
			// Quick sync before Serena starts, so Serena never auto-generates project.yml itself.
			last = JSON.parse(execFileSync(HELPER, ["sync", "--json"], { cwd, timeout: QUICK_TIMEOUT_MS }).toString());
		} catch (e) {
			last = { error: String(e).split("\n")[0] };
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		cwd = ctx.cwd || cwd;
		let saved: boolean | null = null;
		try {
			saved = new ProjectTrustStore(getAgentDir()).get(cwd);
		} catch {
			// unreadable trust file: treat as untrusted
		}
		active = saved === true && ctx.isProjectTrusted();
		if (!active) {
			if (!nested && ctx.hasUI) ctx.ui.notify("Serena is off: this folder has no saved trust. Use /trust and restart to enable it.", "info");
			return;
		}
		paused = held(ctx);
		syncBeforeStart(paused);
		// Pi's built-in MCP extension loads after this one and reads the registration in its session_start.
		late = paused && !nested && helperOk && !hasProjectFile();
		if (!late) register();
		else if (ctx.hasUI) ctx.ui.notify("Serena starts after the open question is answered, because it would create .serena/project.yml.", "info");
		if (nested || !helperOk || paused) return;
		report(last, ctx);
		signature = computeSignature(last.root);
		if (Object.keys(last.pending ?? {}).length > 0) {
			void resync(ctx, "installed and verified at session start", true);
		}
	});

	if (nested || !helperOk) return;

	pi.on("tool_execution_end", async (event) => {
		if (WRITE_TOOLS.has(event.toolName)) dirty = true;
	});

	const check = async (ctx: any, why: string) => {
		if (held(ctx)) return;
		if (paused) {
			paused = false;
			void resync(ctx, "after the hold", true);
			return;
		}
		const sig = computeSignature(last.root);
		if (!sig || sig === signature) return;
		signature = sig;
		void resync(ctx, why, true);
	};

	pi.on("turn_end", async (_event, ctx) => {
		if (!active || !(dirty || paused) || held(ctx)) return;
		dirty = false;
		await check(ctx, "new build manifest created during the session");
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		if (active) await check(ctx, "build manifests changed outside Pi");
	});
}
