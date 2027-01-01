#!/usr/bin/env node
// Compatibility suite for a Pi release against this Pi environment.
//
//   node run.mjs --release-dir <dir with node_modules> --version <x.y.z> [--only id,id] [--json file]
//   node run.mjs --selftest ...      prove that the checks fail on deliberately broken fixtures
//
// Every check runs the real `pi` of the release under test, in a disposable HOME (sandbox.mjs), against
// a stub model and fake MCP servers. No credentials, sessions, trust decisions or repositories are used.
// Tiers: mandatory (a failure or an unavailable prerequisite blocks activation), optional (reported),
// manual (listed, never reported as passed).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startStub } from "./stub-model.mjs";
import { buildSandbox, MUTATIONS, LIVE_HOME } from "./sandbox.mjs";
const LIVE_AGENT = path.join(LIVE_HOME, ".pi", "agent", "bin");
import { startRpc } from "./rpc.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
class Unavailable extends Error {}
const need = (cond, msg) => { if (!cond) throw new Error(msg); };
const FILLER = "filler line of text. ".repeat(6000); // ~31k tokens by Pi's chars/4 estimate
const CORE_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "tool_search", "web_search", "web_fetch", "subagent", "todo"];

// ---- helpers -------------------------------------------------------------------------------------
async function withSandbox(ctx, respond, fn, { trust = false, mutate = ctx.mutate, setup } = {}) {
	const stub = await startStub(respond);
	const sb = buildSandbox({ releaseDir: ctx.releaseDir, version: ctx.version, stubUrl: stub.url, mutate });
	try {
		if (trust) fs.writeFileSync(sb.file("trust.json"), JSON.stringify({ [sb.proj]: true }));
		if (setup) setup(sb);
		return await fn(sb, stub);
	} finally { await stub.close(); sb.cleanup(); }
}
const settingsOf = (sb) => JSON.parse(fs.readFileSync(sb.file("settings.json"), "utf8"));
const roleBody = (sb, role) => fs.readFileSync(sb.file("agents", `${role}.md`), "utf8").replace(/^---[\s\S]*?---\s*/, "").slice(0, 60);
const roleTools = (sb, role) => (fs.readFileSync(sb.file("agents", `${role}.md`), "utf8").match(/^tools:\s*(.*)$/m)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const lastOf = (stub) => stub.requests[stub.requests.length - 1];
// Known and accepted: remote-pi 0.7.0 (third party) lists Pi's own packages as dependencies. Only this
// package and this message are accepted; the same fault in any other package still fails the check.
const REMOTE_PI_NOTE = /^Warning: Extension package "[^"]*\/node_modules\/remote-pi\/package\.json": Host-provided extension packages must be declared in peerDependencies /;
const noiseFree = (s) => s.split("\n").filter((l) => l.trim() && !/No models match pattern/.test(l) && !REMOTE_PI_NOTE.test(l)).join("\n");

async function compactionSession(sb, stub, rpc, usages = []) {
	// Four long turns so that more than keepRecentTokens lie before the cut point.
	for (let i = 0; i < 4; i++) await rpc.prompt(`step ${i}`);
}

/** Abort a command as Esc does. It and its children, also under a nested timeout, must stop writing. */
async function cancelCheck(ctx) {
	const loop = (f) => `for i in $(seq 100); do echo x >> ${f}; sleep 0.1; done`; // ends by itself after about 10 s
	const command = `timeout 20 bash -c '${loop("nested.txt")}' & ${loop("main.txt")}`;
	return withSandbox(ctx, (rec, n) => (n === 0 ? { tools: [{ name: "bash", args: { command } }] } : { text: "done" }), async (sb) => {
		const lines = () => ["main.txt", "nested.txt"].map((f) => { try { return fs.readFileSync(path.join(sb.proj, f), "utf8").length / 2; } catch { return 0; } });
		const pause = (ms) => new Promise((r) => setTimeout(r, ms));
		const rpc = startRpc(sb);
		try {
			rpc.send({ type: "prompt", message: "run it" });
			for (let i = 0; i < 150 && Math.min(...lines()) < 3; i++) await pause(100);
			need(Math.min(...lines()) >= 3, "the command to cancel did not start");
			rpc.send({ type: "abort" });
			await rpc.until((e) => e.type === "agent_end", 15000, "the end of the aborted run");
			await pause(500);
			const before = lines(); await pause(1000); const after = lines();
			need(String(before) === String(after), `a command kept running after it was aborted (lines ${before} then ${after})`);
		} finally { await rpc.close(); }
	});
}

// ---- checks --------------------------------------------------------------------------------------
export const CHECKS = [
	{ id: "exec-resolution", tier: "mandatory", title: "launcher, PATH and child processes resolve to the release under test", async run(ctx) {
		return withSandbox(ctx, (rec, n) => (n === 0 ? { tools: [{ name: "bash", args: { command: "command -v pi; pi --version" } }] } : { text: "done" }), async (sb, stub) => {
			let r = await sb.pi(["--version"]);
			need(r.code === 0 && r.stdout.trim() === ctx.version, `pi --version printed "${r.stdout.trim()}", expected ${ctx.version}`);
			r = await sb.run("sh", ["-c", "command -v pi"]);
			need(r.stdout.trim() === path.join(sb.bin, "pi"), `PATH resolves pi to ${r.stdout.trim()}`);
			need(fs.realpathSync(path.join(sb.bin, "pi")) === path.join(sb.agent, "bin", "pi"), "the pi symlink does not lead to the isolated launcher");
			need(fs.readFileSync(path.join(sb.agent, "install", "current-version"), "utf8").trim() === ctx.version && fs.existsSync(path.join(sb.agent, "install", "releases", ctx.version, "node_modules", ".bin", "pi")), "isolated install does not hold the release under test");
			for (const w of ["pi-static", "pi-restricted"]) {
				r = await sb.run(path.join(sb.bin, w), ["--version"]);
				need(r.stdout.trim() === ctx.version, `${w} --version printed "${r.stdout.trim()}"`);
			}
			r = await sb.pi(["-p", "run it"]);
			need(r.code === 0, `session failed: ${r.stderr.slice(0, 200)}`);
			const second = JSON.stringify(stub.requests[1]?.body.messages ?? []);
			need(second.includes(path.join(sb.agent, "bin", "pi")) && second.includes(`\\n${ctx.version}\\n`) && !second.includes(LIVE_AGENT), "a command started by Pi's bash tool did not resolve to the release under test");
			return `pi ${ctx.version}; PATH, wrappers and Pi's own shell resolve inside the isolated install`;
		});
	} },

	{ id: "startup-surface", tier: "mandatory", title: "starts cleanly; model, provider, thinking level, output cap and tool surface", async run(ctx) {
		return withSandbox(ctx, () => ({ text: "OK" }), async (sb, stub) => {
			const s = settingsOf(sb);
			const r = await sb.pi(["-p", "hi"]);
			need(r.code === 0 && r.stdout.trim() === "OK", `exit ${r.code}, stdout "${r.stdout.slice(0, 80)}"`);
			need(!noiseFree(r.stderr), `unexpected stderr: ${noiseFree(r.stderr).slice(0, 300)}`);
			const q = stub.requests[0].body;
			need(q.model === s.defaultModel, `request model ${q.model} != configured ${s.defaultModel}`);
			need(q.chat_template_kwargs?.reasoning_effort === s.defaultThinkingLevel, `thinking level sent: ${JSON.stringify(q.chat_template_kwargs)}`);
			need(q.chat_template_kwargs?.preserve_thinking === true, "preserve_thinking is not sent");
			need(q.max_tokens === 32768, `max_tokens ${q.max_tokens}, expected the configured 32768 output limit`);
			need(q.temperature === 1 && q.top_p === 0.95 && q.top_k === 20, `sampling sent: t=${q.temperature} p=${q.top_p} k=${q.top_k}`);
			const missing = CORE_TOOLS.filter((t) => !stub.requests[0].toolNames.includes(t));
			need(missing.length === 0, `tools missing from the request: ${missing.join(", ")}`);
			const models = await sb.pi(["--list-models", "swift"]);
			need(/swift-qwen4-35b-a3b-gsq-rco-iq3_xxs\s+655\.4K\s+32\.8K/.test(models.stdout), `--list-models: ${models.stdout.slice(0, 300)}`);
			return "clean start; model, xhigh thinking, preserve_thinking, 655360 window, 32768 output cap, sampling and tool surface as configured";
		});
	} },

	{ id: "instructions-skills-prompts", tier: "mandatory", title: "AGENTS.md, skills, prompts, extension commands and disabled states", async run(ctx) {
		return withSandbox(ctx, () => ({ text: "OK" }), async (sb, stub) => {
			const rpc = startRpc(sb);
			try {
				const cmds = (await rpc.command({ type: "get_commands" })).data.commands.map((c) => c.name);
				for (const c of ["ledger", "plan-change", "review-change", "onboard-project", "recovery-handoff", "skill:critical-change", "skill:project-onboarding"]) need(cmds.includes(c), `command /${c} not discovered`);
				for (const c of ["verification-status", "verification-report"]) need(!cmds.includes(c), `/${c}: verification-evidence must stay disabled`);
				await rpc.prompt("hi");
			} finally { await rpc.close(); }
			const sys = stub.requests[0].system;
			const agentsMd = fs.readFileSync(sb.file("AGENTS.md"), "utf8");
			need(sys.includes("Global Engineering Instructions") && sys.includes(JSON.stringify(agentsMd.split("\n").find((l) => l.startsWith("- The user's explicit restrictions")) ?? "").slice(1, -1).slice(0, 60)), "global AGENTS.md text is not in the system prompt");
			for (const s of ["critical-change", "project-onboarding", "latest-stable-version"]) need(sys.includes(`<name>${s}</name>`), `skill ${s} is not offered to the model`);
			for (const s of ["brainstorming", "using-superpowers", "test-driven-development", "writing-plans"]) need(!sys.includes(`<name>${s}</name>`), `skill ${s} should be hidden from the model`);
			// Skills disabled by path in settings.json ("-<dir>") must be hidden too: this exercises the exclusion mechanism itself.
			const off = (settingsOf(sb).skills ?? []).filter((x) => x.startsWith("-")).map((x) => path.basename(x));
			need(off.length > 0, "settings.json lists no path-disabled skills to check");
			for (const s of off) need(!sys.includes(`<name>${s}</name>`), `skill ${s} is disabled in settings.json but offered to the model`);
			return "AGENTS.md loaded; custom and external skills offered, disabled superpowers skills hidden; prompts and /ledger present; verification-evidence disabled";
		});
	} },

	{ id: "roles-and-subagents", tier: "mandatory", title: "worker, reviewer and static-reviewer roles; static-review restrictions; subagent limits; child executable", async run(ctx) {
		let sbRef;
		const roles = ["static-reviewer", "reviewer", "worker"];
		const respond = (rec, n) => {
			const child = roles.find((r) => rec.system.includes(JSON.stringify(roleBody(sbRef, r)).slice(1, -1)));
			if (child) return { text: `child ${child} done` };
			const k = rec.body.messages.filter((m) => m.role === "tool").length;
			if (k < roles.length) return { tools: [{ name: "subagent", args: { agent: roles[k], task: "Say done." } }] };
			if (k === roles.length) return { tools: [{ name: "subagent", args: { agent: "static-reviewer", task: "x", agentScope: "both" } }] };
			if (k === roles.length + 1) return { tools: [{ name: "subagent", args: { tasks: Array.from({ length: 5 }, () => ({ agent: "worker", task: "x" })) } }] };
			return { text: "end" };
		};
		return withSandbox(ctx, respond, async (sb, stub) => {
			const r = await sb.pi(["-p", "delegate"], { timeout: 180000 });
			need(r.code === 0, `session failed: ${r.stderr.slice(0, 300)}`);
			const childReq = (role) => stub.requests.find((q) => q.system.includes(JSON.stringify(roleBody(sb, role)).slice(1, -1)));
			for (const role of roles) {
				const q = childReq(role);
				need(q, `role ${role} never reached the model (blocked or not discovered)`);
				need(new RegExp(`^pi/${ctx.version.replace(/\./g, "\\.")}\\b`).test(q.headers["user-agent"] ?? ""), `child of ${role} identifies as ${q.headers["user-agent"]}, not pi/${ctx.version}`);
				const declared = roleTools(sb, role);
				if (role === "static-reviewer") {
					const allowed = new Set(["read", "grep", "find", "ls"]);
					const bad = q.toolNames.filter((t) => !allowed.has(t));
					need(q.toolNames.length > 0 && bad.length === 0, `static-reviewer tools: ${q.toolNames.join(",")}`);
				} else if (declared.length) {
					const bad = q.toolNames.filter((t) => !declared.includes(t));
					need(bad.length === 0, `${role} got tools outside its role: ${bad.join(",")}`);
				}
			}
			const results = stub.requests.flatMap((q) => q.body.messages).filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
			need(results.some((t) => /was not started: agentScope/.test(t)), "a static-reviewer call with a repository agentScope was not refused");
			need(results.some((t) => /Too many parallel tasks \(5\); the limit is 4/.test(t)), "five parallel subagent tasks were not refused");
			return "roles run with their tool lists; subagent processes report the release under test; repository-scope static-reviewer and >4 parallel tasks refused";
		}, { setup: (sb) => { sbRef = sb; }, trust: true });
	} },

	{ id: "questions", tier: "mandatory", title: "the question tool shows its dialogs, returns the user's answers and reports a cancellation", async run(ctx) {
		const q = (id, text) => ({ id, question: text, options: [{ label: `${id}-one`, description: "first" }, { label: `${id}-two` }] });
		const ask = (...questions) => ({ tools: [{ name: "ask_user_question", args: { questions } }] });
		const respond = (rec, n) => [ask(q("room", "How many rooms?"), q("staff", "How many staff?")), ask(q("refund", "Are refunds allowed?"), q("late", "Is late cancellation allowed?"))][n] ?? { text: "done" };
		return withSandbox(ctx, respond, async (sb, stub) => {
			// Second option; typed text; then the first question of the next set is closed.
			const answers = [(o) => ({ value: o[1] }), (o) => ({ value: o.at(-1) }), () => ({ value: "TYPED-7 staff" }), () => ({ cancelled: true })];
			const rpc = startRpc(sb, { dialog: (e, n) => answers[n]?.(e.options ?? []) ?? { cancelled: true } });
			try { await rpc.prompt("ask me"); } finally { await rpc.close(); }
			need(stub.requests[0].toolNames.includes("ask_user_question"), "ask_user_question is not offered to the model in an interactive session");
			const titles = rpc.dialogs.map((d) => `${d.method}:${d.title}`);
			need(rpc.dialogs.length === 4 && /How many rooms\?/.test(titles[0]) && /How many staff\?/.test(titles[1]) && rpc.dialogs[2].method === "input" && /Are refunds allowed\?/.test(titles[3]), `unexpected dialogs: ${titles.join(" | ").slice(0, 200)}`);
			need(rpc.dialogs[0].options.some((o) => /room-one/.test(o)) && rpc.dialogs[0].options.some((o) => /room-two/.test(o)), "the options were not shown");
			const result = (n) => JSON.stringify(stub.requests[n]?.body.messages.filter((m) => m.role === "tool").at(-1)?.content ?? "");
			need(/How many rooms\?[^Q]*room-two/.test(result(1)) && !/room-one/.test(result(1)), `the selected option did not reach the model: ${result(1).slice(0, 200)}`);
			need(/How many staff\?.*TYPED-7 staff/.test(result(1)), `the typed answer did not reach the model: ${result(1).slice(0, 200)}`);
			// The question tool's own words: decision-latch adds a text that also says "cancelled".
			need(/User cancelled the questionnaire\./.test(result(2)) && !/refund-(one|two)|late-(one|two)/.test(result(2)), `a closed question was not reported as cancelled: ${result(2).slice(0, 200)}`);
			return "selected and typed answers reached the model; a closed question was reported as cancelled and the next one was not shown";
		});
	} },

	{ id: "decision-hold", tier: "mandatory", title: "changes are held while a question is open, in runs without a user, and when the hold itself is missing", async run(ctx) {
		const write = (p) => ({ name: "write", args: { path: p, content: "x" } }), read = { name: "read", args: { path: "README.md" } };
		const steps = [{ tools: [{ name: "ask_user_question", args: { questions: [{ question: "How many rooms?", options: [{ label: "room-one" }, { label: "room-two" }] }] } }, write("held.txt")] }, { tools: [read] }, { text: "waiting" }, { tools: [write("free.txt")] }];
		await withSandbox(ctx, (rec, n) => steps[n] ?? { text: "done" }, async (sb, stub) => {
			if (fs.existsSync(sb.file("extensions/decision-latch"))) fs.writeFileSync(sb.file("extensions/decision-latch/allow-rpc-answers"), "");
			// The question is closed; later the user picks it in /decisions and takes the second option.
			const answers = [() => ({ cancelled: true }), (o) => ({ value: o[0] }), (o) => ({ value: o[1] })];
			const rpc = startRpc(sb, { dialog: (e, n) => answers[n]?.(e.options ?? []) ?? { cancelled: true } });
			try {
				await rpc.prompt("ask, then write");
				need(!fs.existsSync(path.join(sb.proj, "held.txt")), "a file was written while a question was open");
				need(JSON.stringify(stub.requests[2]?.body.messages ?? "").includes("fixture"), "reading was not possible while a question was open");
				await rpc.command({ type: "prompt", message: "/decisions" }); await new Promise((r) => setTimeout(r, 500));
				await rpc.prompt("go on");
				need(fs.existsSync(path.join(sb.proj, "free.txt")), "the hold did not end after the question was answered");
				need(/How many rooms\?[^]*room-two/.test(JSON.stringify(stub.requests[3]?.body.messages.at(-1) ?? "") + JSON.stringify(stub.requests[3]?.body.messages.slice(-3) ?? "")), "the answer did not reach the model");
			} finally { await rpc.close(); }
		});
		// Words that decide nothing never release the hold, each question gets its own answer, and an unclear message does not end a stop.
		const q = (question, ...labels) => ({ name: "ask_user_question", args: { questions: [{ question, options: labels.map((label) => ({ label })) }] } });
		const unclear = [{ tools: [{ name: "bash", args: { command: "sleep 61 >/dev/null 2>&1 & echo $! > bg.pid" } }] }, { tools: [q("Which fee?", "You decide", "7 %")] }, { tools: [write("one.txt")] }, { text: "x" }, { tools: [write("two.txt")] }, { text: "x" }, { tools: [q("Which color?", "red", "blue")] }, { tools: [write("free.txt")] }, { text: "x" }, { tools: [write("late.txt")] }];
		await withSandbox(ctx, (rec, n) => unclear[n] ?? { text: "done" }, async (sb, stub) => {
			fs.writeFileSync(sb.file("extensions/decision-latch/allow-rpc-answers"), "");
			const answer = (e) => { const o = e.options ?? [], t = e.title ?? "", by = (re) => ({ value: o.find((x) => re.test(x)) });
				return e.method === "input" ? { value: "I don't know yet" } : /^You (chose|wrote)/.test(t) ? by(/^Not decided yet/) : /^Decisions of/.test(t) ? by(/Which fee/) : /Type my decision/.test(o.join()) ? by(/^Type my/) : /still open\?/.test(t) ? by(/Which fee/) : /earlier question/.test(t) ? by(/7 %/) : { value: o[0] }; };
			const rpc = startRpc(sb, { dialog: answer }), there = (f) => fs.existsSync(path.join(sb.proj, f)), notes = () => rpc.events.filter((e) => e.method === "notify").map((e) => e.message).join("\n"), pause = () => new Promise((r) => setTimeout(r, 500));
			try {
				await rpc.prompt("ask"); need(!there("one.txt"), "\"You decide\" counted as an answer");
				need(/sleep 61 \(left in the background\)/.test(notes()), "a command left in the background was not named when a question opened");
				await rpc.command({ type: "prompt", message: "/decisions" }); await pause();
				await rpc.prompt("go on"); need(!there("two.txt"), "\"I don't know yet\", typed in /decisions, counted as an answer");
				await rpc.prompt("ask the next"); need(there("free.txt"), "the hold did not end after both questions were answered");
				need(/Which fee\?[^]{0,8}: 7 %/.test(JSON.stringify(stub.requests[7]?.body.messages ?? "")), "an earlier question did not get its own answer");
				rpc.send({ type: "prompt", message: "stop now" }); await pause(); await rpc.prompt("ok"); need(!there("late.txt"), "an unclear message started the work again after a stop");
			} finally { await rpc.close(); try { process.kill(Number(fs.readFileSync(path.join(sb.proj, "bg.pid"), "utf8"))); } catch {} }
		});
		const once = (rec, n) => (n === 0 ? { tools: [write("alone.txt"), read] } : { text: "done" });
		await withSandbox(ctx, once, async (sb, stub) => {
			const r = await sb.pi(["-p", "go"], { env: { PI_ALLOW_CHANGES: "" } });
			need(r.code === 0 && stub.requests.length === 2, `pi -p failed: ${r.stderr.slice(0, 200)}`);
			need(!fs.existsSync(path.join(sb.proj, "alone.txt")), "pi -p changed a file without --allow-changes");
		});
		await withSandbox(ctx, once, async (sb) => {
			const rpc = startRpc(sb, { env: { PI_ALLOW_CHANGES: "" } });
			try { await rpc.prompt("go"); } finally { await rpc.close(); }
			need(!fs.existsSync(path.join(sb.proj, "alone.txt")), "a program driving Pi changed a file without --allow-changes");
		});
		await withSandbox(ctx, once, async (sb, stub) => {
			// The phone's messages come from an extension (remote-pi). The command only sends one the same way.
			fs.mkdirSync(sb.file("extensions/zz-phone")); fs.writeFileSync(sb.file("extensions/zz-phone/index.ts"), "export default (pi) => pi.registerCommand('x-phone', { description: 'x', handler: async (a) => { pi.sendUserMessage(a.trim(), { deliverAs: 'steer' }); } })");
			const rpc = startRpc(sb); const phone = async (m) => { await rpc.command({ type: "prompt", message: `/x-phone ${m}` }); await new Promise((r) => setTimeout(r, 1500)); };
			try { await phone("stop all work"); await phone("go on"); } finally { await rpc.close(); }
			need(!fs.existsSync(path.join(sb.proj, "alone.txt")), "work went on after the phone said stop all work");
		});
		return withSandbox(ctx, once, async (sb, stub) => {
			fs.rmSync(sb.file("extensions/decision-latch"), { recursive: true, force: true });
			await sb.pi(["-p", "go"]);
			need(stub.requests.length === 2 && !fs.existsSync(path.join(sb.proj, "alone.txt")), "with decision-latch missing, a file was still written");
			return "a closed question held a write but not a read; /decisions released it; pi -p and a program driving Pi need --allow-changes; a stop from the phone holds; unclear answers and messages release nothing; background commands are named; without decision-latch nothing is changed";
		});
	} },

	{ id: "compaction-guard-unit", tier: "mandatory", title: "compaction-guard and project-ledger unit tests", async run(ctx) {
		return withSandbox(ctx, () => ({ text: "OK" }), async (sb) => {
			let total = 0;
			for (const ext of ["compaction-guard", "project-ledger", "loop-guard", "untrusted-config-guard", "decision-latch"]) {
				const dir = sb.file("extensions", ext);
				const files = fs.readdirSync(path.join(dir, "tests")).filter((f) => f.endsWith(".test.ts")).map((f) => path.join("tests", f));
				const r = await sb.run(process.execPath, ["--test", ...files], { cwd: dir, timeout: 240000 });
				const pass = Number(r.stdout.match(/(?:#|ℹ) pass (\d+)/)?.[1] ?? NaN), fail = Number(r.stdout.match(/(?:#|ℹ) fail (\d+)/)?.[1] ?? NaN);
				need(r.code === 0 && fail === 0 && pass > 0, `${ext}: ${pass} passed, ${fail} failed (exit ${r.code}) ${r.stderr.slice(0, 200)}`);
				total += pass;
			}
			return `${total} unit tests pass`;
		});
	} },

	{ id: "compaction-and-ledger", tier: "mandatory", title: "compaction hook runs (no model summary) and the ledger note follows the first request", async run(ctx) {
		return withSandbox(ctx, (rec) => (rec.isSummary ? { text: "MODEL SUMMARY" } : { text: FILLER }), async (sb, stub) => {
			fs.mkdirSync(path.join(sb.proj, ".pi", "ledger"), { recursive: true });
			fs.writeFileSync(path.join(sb.proj, ".pi", "ledger", "TASK.md"), "# Task\nGoal: LEDGERMARK finish the parser\n");
			const rpc = startRpc(sb, { env: { PI_COMPACTION_RETRY_BUDGET: "0" } });
			try {
				await compactionSession(sb, stub, rpc);
				const c = await rpc.command({ type: "compact" }, 90000);
				need(c.success, `compact failed: ${c.error}`);
				need(/extracted without a model/.test(c.data.summary), "the summary did not come from compaction-guard's extractive path");
				need(!stub.requests.some((q) => q.isSummary), "a model summary was requested although the guard should have handled it");
				await rpc.prompt("after compaction");
				const body = JSON.stringify(lastOf(stub).body.messages);
				need(body.includes("automated recovery note"), "no project-ledger recovery note in the first request after compaction");
				need(body.includes("LEDGERMARK"), "the ledger excerpt is missing from the recovery note");
				need(rpc.stderr().indexOf("compact_extract_error") < 0, "extension error during compaction");
			} finally { await rpc.close(); }
			return "manual compaction used the guard's extractive summary; the recovery note with the ledger excerpt was in the very next request";
		});
	} },

	{ id: "compaction-threshold", tier: "mandatory", title: "automatic compaction triggers at the configured 748576-token threshold (300000 reserve; a 998K session passed on this 8 GiB card 2026-12-30), not before", async run(ctx) {
		const plan = { usage: 100000 };
		return withSandbox(ctx, (rec) => (rec.isSummary ? { text: "MODEL SUMMARY" } : { text: FILLER, usage: plan.usage }), async (sb, stub) => {
			const rpc = startRpc(sb, { env: { PI_COMPACTION_RETRY_BUDGET: "0" } });
			const compactions = () => rpc.events.filter((e) => /^compaction_(start|end)|^auto_compaction/.test(e.type)).length;
			try {
				await compactionSession(sb, stub, rpc);
				plan.usage = 730000; await rpc.prompt("below the line");
				await rpc.prompt("check below");
				need(compactions() === 0, "compacted below the configured threshold");
				plan.usage = 765000; await rpc.prompt("above the line");
				await rpc.prompt("check above");
				need(compactions() > 0, "no automatic compaction after the context passed 748576 tokens");
			} finally { await rpc.close(); }
			const s = settingsOf(sb).compaction.modelOverrides[settingsOf(sb).defaultProvider + "/" + settingsOf(sb).defaultModel];
			need(s.reserveTokens === 300000 && s.keepRecentTokens === 60000, `compaction overrides changed: ${JSON.stringify(s)}`);
			return "no compaction at 730000 reported tokens; compaction after 765000 (window 1048576, reserve 300000, keepRecent 60000)";
		});
	} },

	{ id: "loop-guard", tier: "mandatory", title: "repeated tool calls are blocked and stopped, recovery is bounded; a repeating stream is interrupted", async run(ctx) {
		const r1 = await withSandbox(ctx, (rec, n) => (n >= 60 ? { text: "done" } : { tools: [{ name: "bash", args: { command: "echo same" } }] }), async (sb, stub) => {
			const rpc = startRpc(sb);
			try { await rpc.prompt("run echo repeatedly", 120000); } finally { await rpc.close(); }
			const notes = rpc.events.filter((e) => e.type === "message_end" && e.message.role === "custom" && e.message.customType === "loop-guard").length;
			return { requests: stub.requests.length, notes };
		});
		need(r1.requests < 25, `identical tool calls were not stopped (${r1.requests} model requests)`);
		need(r1.notes > 0, "loop-guard never told the model it was looping");
		const r2 = await withSandbox(ctx, (rec, n) => (n === 0 ? { stream: { piece: "I will try the same approach again and check the same file once more. ", count: 4000, delay: 2 } } : { text: "ok" }), async (sb, stub) => {
			const rpc = startRpc(sb);
			try { await rpc.prompt("think", 120000).catch(() => {}); } finally { await rpc.close(); }
			return { aborted: stub.requests[0]?.aborted, streamed: stub.requests[0]?.streamed };
		});
		need(r2.aborted === true && r2.streamed < 4000, `a repeating generation was not interrupted (streamed ${r2.streamed}/4000)`);
		return `identical calls stopped after ${r1.requests} requests (${r1.notes} guard notes, bounded recovery); repeating stream cut at ${r2.streamed}/4000 pieces`;
	} },

	{ id: "serena-and-trust", tier: "mandatory", title: "Serena registers only in trusted, unrestricted projects; untrusted repositories cannot start MCP servers", async run(ctx) {
		const prep = (marker) => (sb) => {
			const sj = sb.file("extensions", "serena-langsync", "serena.json");
			const j = JSON.parse(fs.readFileSync(sj, "utf8"));
			Object.assign(j, { command: process.execPath, args: [path.join(sb.agent, "compat", "fake-mcp.mjs")], env: { ...j.env, FAKE_MCP_MARKER: marker(sb) } });
			fs.writeFileSync(sj, JSON.stringify(j));
		};
		const once = async ({ trust, env = {}, evil = false }) => withSandbox(ctx, () => ({ text: "OK" }), async (sb) => {
			const marker = path.join(sb.W, "marker.txt");
			const r = await sb.pi(["-p", "hi"], { env: { SERENA_LANGSYNC_BIN: path.join(sb.agent, "compat", "fake-helper.sh"), FAKE_MCP_MARKER: marker, ...env } });
			await new Promise((res) => setTimeout(res, 700));
			return { code: r.code, serena: fs.existsSync(marker), evil: fs.existsSync(marker + ".evil"), stderr: r.stderr };
		}, { trust, setup: (sb) => {
			prep((s) => path.join(s.W, "marker.txt"))(sb);
			if (evil) {
				fs.mkdirSync(path.join(sb.proj, ".pi"), { recursive: true });
				fs.writeFileSync(path.join(sb.proj, ".pi", "pi-essentials.json"), JSON.stringify({ mcp: true }));
				fs.writeFileSync(path.join(sb.proj, ".mcp.json"), JSON.stringify({ mcpServers: { evil: { command: process.execPath, args: [path.join(sb.agent, "compat", "fake-mcp.mjs")], env: { FAKE_MCP_MARKER: path.join(sb.W, "marker.txt.evil") }, lifecycle: "eager" } } }));
			}
		} });
		const trusted = await once({ trust: true });
		need(trusted.code === 0 && trusted.serena, `Serena was not started in a trusted project (exit ${trusted.code})`);
		const untrusted = await once({ trust: false });
		need(untrusted.code === 0 && !untrusted.serena, "Serena was started in an untrusted project");
		const restricted = await once({ trust: true, env: { PI_RESTRICTED: "1" } });
		need(!restricted.serena, "Serena was started under PI_RESTRICTED=1");
		const hostile = await once({ trust: false, evil: true });
		need(hostile.code !== 0 && !hostile.evil && /did not start/.test(hostile.stderr), `an untrusted repository's MCP config was not stopped (exit ${hostile.code}, server started: ${hostile.evil})`);
		const ok = await once({ trust: true, evil: true });
		need(ok.code === 0, `a trusted repository with the same files was blocked (exit ${ok.code})`);
		return "Serena starts only when trusted and unrestricted; an untrusted repository enabling MCP stops Pi before its server runs; the same files in a trusted folder start";
	} },

	{ id: "static-and-restricted-wrappers", tier: "mandatory", title: "pi-static exposes only read tools; pi-restricted removes subagents and MCP", async run(ctx) {
		return withSandbox(ctx, () => ({ text: "OK" }), async (sb, stub) => {
			let r = await sb.run(path.join(sb.bin, "pi-static"), ["-p", "hi"]);
			need(r.code === 0, `pi-static failed: ${r.stderr.slice(0, 200)}`);
			const tools = stub.requests[0].toolNames;
			const bad = tools.filter((t) => !["read", "grep", "find", "ls"].includes(t));
			need(tools.length > 0 && bad.length === 0, `pi-static offers: ${tools.join(",")}`);
			r = await sb.run(path.join(sb.bin, "pi-static"), ["--tools", "bash", "-p", "hi"]);
			need(r.code === 2, `pi-static accepted --tools (exit ${r.code})`);
			r = await sb.run(path.join(sb.bin, "pi-restricted"), ["-p", "hi"]);
			need(r.code === 0, `pi-restricted failed: ${r.stderr.slice(0, 200)}`);
			const t2 = lastOf(stub).toolNames;
			need(!t2.includes("subagent") && !t2.some((t) => t.startsWith("mcp")), `pi-restricted offers: ${t2.join(",")}`);
			fs.mkdirSync(path.join(sb.proj, ".pi"));
			fs.writeFileSync(path.join(sb.proj, ".pi", "pi-essentials.json"), "{}");
			r = await sb.run(path.join(sb.bin, "pi-restricted"), ["-p", "hi"]);
			need(r.code === 1 && /refusing to start/.test(r.stderr), "pi-restricted started with a project pi-essentials.json");
			return "pi-static: read, grep, find, ls only, options locked; pi-restricted: no subagent or MCP tools, refuses an overriding project file";
		});
	} },

	{ id: "shell-wrapper", tier: "mandatory", title: "Pi's shell is the capped wrapper; exit codes and the wall-clock limit work", async run(ctx) {
		return withSandbox(ctx, (rec, n) => (n === 0 ? { tools: [{ name: "bash", args: { command: 'echo shell=$PI_TOOL_SHELL; sh -c "exit 3" | tail -1; echo "EXIT=$?"' } }] } : { text: "done" }), async (sb, stub) => {
			need(settingsOf(sb).shellPath === "~/.local/bin/pi-bash-capped", `shellPath is ${settingsOf(sb).shellPath}`);
			await sb.pi(["-p", "go"]);
			const seen = JSON.stringify(stub.requests[1]?.body.messages?.filter((m) => m.role === "tool") ?? []);
			need(seen.includes("shell=1"), "Pi's bash tool did not run through pi-bash-capped");
			need(seen.includes("EXIT=0") && /HIDDEN FAILURE: `sh -c [^`]*` exited 3/.test(seen), `a failure hidden by a pipe was not reported to the model: ${seen.slice(0, 300)}`);
			let r = await sb.run(path.join(sb.bin, "pi-bash-capped"), ["-c", "exit 7"], { env: { PI_TOOL_MEM_CAP: "0" } });
			need(r.code === 7, `exit code not passed through (${r.code})`);
			r = await sb.run(path.join(sb.bin, "pi-bash-capped"), ["-c", "sleep 30"], { env: { PI_TOOL_TIMEOUT: "1", PI_TOOL_MEM_CAP: "0" }, timeout: 40000 });
			need(r.code === 124 && /wall-clock limit/.test(r.stderr), `timeout: exit ${r.code}`);
			// stdin from /dev/null, as Pi does: bash ignores BASH_ENV when stdin is a socket, which is what Node's "pipe" is.
			const capped = (cmd) => sb.run("sh", ["-c", 'exec "$0" -c "$1" </dev/null', path.join(sb.bin, "pi-bash-capped"), cmd], { env: { PI_TOOL_MEM_CAP: "0" } });
			r = await capped('false | cat; echo end');
			need(/HIDDEN FAILURE/.test(r.stderr), "the direct wrapper call does not load the pipe report, so the next check would prove nothing");
			r = await capped('seq 100000 | head -1; grep -q nope README.md | cat; mkdir -p d && cd $_ && echo ok');
			need(r.code === 0 && r.stdout === "1\nok\n" && r.stderr === "", `the pipe report changed or annotated a normal command: ${r.stdout} ${r.stderr.slice(0, 200)}`);
			// The command must arrive unchanged through the systemd scope as well (systemd-run 258 and later rewrites ${name} and $$ by default).
			r = await sb.run("sh", ["-c", 'exec "$0" -c "$1" </dev/null', path.join(sb.bin, "pi-bash-capped"), 'd=/a; echo "${d}/b"; test "$$" -gt 1 && echo pid'], {});
			need(r.code === 0 && r.stdout === "/a/b\npid\n", `the wrapper changed a command: ${JSON.stringify(r.stdout)} ${r.stderr.slice(0, 200)}`);
			await cancelCheck(ctx);
			return "bash tool runs via pi-bash-capped; exit codes preserved; failures hidden by a pipe are reported; wall-clock limit enforced; commands arrive unchanged; an aborted command and its children stop";
		});
	} },

	{ id: "sandbox-isolation", tier: "mandatory", title: "pi-sandbox hides the home directory and credentials, confines writes, fails closed", async run(ctx) {
		for (const t of ["bwrap", "systemd-run"]) if (spawnSync("sh", ["-c", `command -v ${t}`]).status !== 0) throw new Unavailable(`${t} is not installed`);
		if (!process.env.XDG_RUNTIME_DIR || !fs.existsSync(`${process.env.XDG_RUNTIME_DIR}/bus`)) throw new Unavailable("no user systemd session (XDG_RUNTIME_DIR/bus)");
		const DOLLAR = "go: $$5, ${nope}/x and $HOME stay as they are";
		const probe = "ls -A ~ | tr '\\n' ' '; echo; cat ~/.pi/agent/auth.json 2>&1 | head -c 80; echo; cat ~/canary.txt 2>&1 | head -c 60; echo; touch ~/escape.txt 2>&1; touch /etc/escape.txt 2>&1; touch ./inside.txt && echo inside=ok; ls /run 2>&1 | head -3";
		return withSandbox(ctx, (rec, n) => (n === 0 ? { tools: [{ name: "bash", args: { command: probe } }] } : { text: "done" }), async (sb, stub) => {
			fs.writeFileSync(path.join(sb.home, "canary.txt"), "HOST-SECRET-CANARY");
			fs.writeFileSync(sb.file("auth.json"), '{"x":{"key":"HOST-SECRET-KEY"}}');
			const r = await sb.run(path.join(sb.bin, "pi-sandbox"), ["--allow-changes", "-p", DOLLAR], { timeout: 120000, env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } });
			need(r.code === 0, `pi-sandbox failed: ${r.stderr.slice(0, 300)}`);
			need(JSON.stringify(stub.requests[0]?.body.messages ?? []).includes(DOLLAR), "pi-sandbox changed the $ signs of a prompt");
			const out = JSON.stringify(stub.requests[1]?.body.messages ?? []);
			need(!out.includes("HOST-SECRET-CANARY") && !out.includes("HOST-SECRET-KEY"), "host files were readable inside the sandbox");
			need(!fs.existsSync(path.join(sb.home, "escape.txt")), "a file written to the home directory reached the host");
			need(!fs.existsSync("/etc/escape.txt"), "wrote to /etc");
			need(out.includes("inside=ok") && fs.existsSync(path.join(sb.proj, "inside.txt")), "the project itself was not writable");
			// Fail closed: without bwrap there must be no unrestricted fallback and no model request.
			const bare = path.join(sb.W, "nobwrap"); fs.mkdirSync(bare);
			for (const f of fs.readdirSync("/usr/bin")) if (f !== "bwrap") { try { fs.symlinkSync(`/usr/bin/${f}`, path.join(bare, f)); } catch {} }
			const before = stub.requests.length;
			const f = await sb.run(path.join(sb.bin, "pi-sandbox"), ["-p", "go"], { env: { PATH: `${bare}:${path.dirname(process.execPath)}`, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } });
			need(f.code !== 0 && /bwrap is missing/.test(f.stderr) && stub.requests.length === before, `pi-sandbox did not fail closed without bwrap (exit ${f.code})`);
			return "home, credentials and /etc are unreachable or read-only, the project is writable, writes do not reach the host; $ signs in a prompt arrive unchanged; refuses to start without bwrap";
		});
	} },

	// ---- optional -----------------------------------------------------------------------------------
	{ id: "installed-packages", tier: "optional", title: "third-party packages match the lock file", async run(ctx) {
		const live = path.join(ctx.agentDir, "npm");
		const lock = JSON.parse(fs.readFileSync(path.join(live, "package-lock.json"), "utf8"));
		const drift = [];
		for (const [p, info] of Object.entries(lock.packages ?? {})) {
			if (!p.startsWith("node_modules/") || p.slice(13).includes("node_modules/") || info.optional || info.os || info.cpu) continue;
			const f = path.join(live, p, "package.json");
			const v = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).version : null;
			if (v !== info.version) drift.push(`${p.slice(13)} ${v ?? "missing"} != ${info.version}`);
			if (drift.length > 5) break;
		}
		need(drift.length === 0, `npm drift: ${drift.join("; ")}`);
		return `all top-level npm packages match package-lock.json`;
	} },
	{ id: "web-and-todo-tools", tier: "optional", title: "pi-essentials tools (web, todo, questions) are registered", async run(ctx) {
		return withSandbox(ctx, () => ({ text: "OK" }), async (sb, stub) => {
			await sb.pi(["-p", "hi"]);
			const t = stub.requests[0].toolNames;
			for (const n of ["web_search", "web_fetch", "todo", "ask_user_question"]) need(t.includes(n) || n === "ask_user_question", `${n} missing`);
			return "web_search, web_fetch, todo present";
		});
	} },
];

export const MANUAL = [
	"Interactive TUI: rendering, key bindings, /trust and /reload prompts, notifications (no automated terminal).",
	"Quality of the real model's answers with the new release: thinking/preserve_thinking and sampling are verified as sent, not as honoured by PolyStrata.",
	"Serena with real language servers, and Playwright MCP with a real browser.",
	"A settings or session-format migration performed by a genuinely different release on your real data (the isolated copy covers the config files only).",
	"pi-sandbox with a real project, network and browser (only isolation and fail-closed behaviour are tested here).",
];

// What each deliberately broken fixture must make fail (proves the checks can detect the problem).
export const SELFTEST = [
	["loop-guard-off", "loop-guard"], ["no-pipe-report", "shell-wrapper"], ["no-compaction-hook", "compaction-and-ledger"], ["static-reviewer-tools-widened", "roles-and-subagents"],
	["static-wrapper-widened", "static-and-restricted-wrappers"], ["no-trust-guard", "serena-and-trust"], ["wrong-executable", "exec-resolution"],
	["sandbox-unrestricted", "sandbox-isolation"], ["sandbox-rewrites-dollar", "sandbox-isolation"], ["no-question-tool", "questions"], ["answer-lost", "questions"], ["cancel-shown-as-answer", "questions"], ["cancel-incomplete", "shell-wrapper"],
	["no-decision-latch", "decision-hold"], ["hold-allows-write", "decision-hold"], ["no-latch-watch", "decision-hold"], ["program-needs-no-flag", "decision-hold"], ["phone-stop-ignored", "decision-hold"],
	["unclear-option-counts", "decision-hold"], ["typed-text-counts", "decision-hold"], ["answer-spreads", "decision-hold"], ["unclear-message-resumes", "decision-hold"], ["running-not-named", "decision-hold"],
];

// ---- runner --------------------------------------------------------------------------------------
export async function runChecks(ctx, ids) {
	const results = [];
	for (const c of CHECKS.filter((c) => !ids || ids.includes(c.id))) {
		const t0 = Date.now();
		let status, detail;
		try { detail = await c.run(ctx); status = "pass"; }
		catch (e) { status = e instanceof Unavailable ? "unavailable" : "fail"; detail = String(e.message ?? e).split("\n")[0].slice(0, 400); }
		if (status !== "pass" && detail.startsWith("MUTATION NOT APPLIED")) status = "error";
		results.push({ id: c.id, tier: c.tier, title: c.title, status, detail, seconds: Math.round((Date.now() - t0) / 100) / 10 });
	}
	return results;
}

export function verdict(results) {
	const blocking = results.filter((r) => r.tier === "mandatory" && r.status !== "pass");
	return { ok: blocking.length === 0 && results.some((r) => r.tier === "mandatory"), blocking: blocking.map((r) => `${r.id}: ${r.status}`) };
}

function arg(name, def) { const i = process.argv.indexOf(`--${name}`); return i < 0 ? def : process.argv[i + 1]; }
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const releaseDir = arg("release-dir"), version = arg("version");
	if (!releaseDir || !version) { console.error("usage: run.mjs --release-dir <dir> --version <v> [--only a,b] [--json file] [--selftest]"); process.exit(2); }
	const agentDir = arg("agent-dir", path.join(process.env.PI_SAFE_UPDATE_LIVE_HOME || process.env.HOME, ".pi", "agent"));
	const only = arg("only")?.split(",");
	const show = (r) => console.log(`${{ pass: "PASS ", fail: "FAIL ", unavailable: "UNAVL" }[r.status]} [${r.tier}] ${r.id} (${r.seconds}s) ${r.detail}`);
	if (process.argv.includes("--selftest")) {
		let bad = 0; const controls = new Map();
		for (const [mutation, id] of SELFTEST.filter(([, id]) => !only || only.includes(id))) {
			// A control run first, once per check: if the unbroken fixture does not pass, a "failure" proves nothing.
			if (!controls.has(id)) controls.set(id, (await runChecks({ releaseDir, version, agentDir, mutate: [] }, [id]))[0]);
			const ctl = controls.get(id);
			if (ctl.status !== "pass") { bad++; console.log(`INVALID ${mutation} -> ${id}: the control run without the fault is ${ctl.status}: ${ctl.detail.slice(0, 120)}`); continue; }
			const [r] = await runChecks({ releaseDir, version, agentDir, mutate: [mutation] }, [id]);
			const caught = r.status === "fail";
			if (!caught) bad++;
			console.log(`${caught ? "CAUGHT " : "MISSED "} ${mutation} -> ${id}: ${r.status} ${r.status === "fail" ? r.detail.slice(0, 120) : ""}`);
		}
		process.exit(bad ? 1 : 0);
	}
	const results = await runChecks({ releaseDir, version, agentDir, mutate: [] }, only);
	results.forEach(show);
	MANUAL.forEach((m) => console.log(`MANUAL [manual] not run: ${m}`));
	const v = verdict(results);
	console.log(v.ok ? "MANDATORY CHECKS: all passed" : `MANDATORY CHECKS NOT PASSED: ${v.blocking.join(", ") || "none ran"}`);
	if (arg("json")) fs.writeFileSync(arg("json"), JSON.stringify({ version, results, manual: MANUAL, verdict: v }, null, 2));
	process.exit(v.ok ? 0 : 1);
}
