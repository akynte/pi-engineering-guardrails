// Drives `pi --mode rpc` inside a sandbox. Events are collected; helpers wait on them.
// dialog(request, n) answers the n-th dialog: { value } or { cancelled: true } (the default).
import { spawn } from "node:child_process";
import path from "node:path";

export function startRpc(sb, { args = [], cwd = sb.proj, env = {}, dialog = () => ({ cancelled: true }) } = {}) {
	const p = spawn(path.join(sb.bin, "pi"), ["--mode", "rpc", ...args], { cwd, env: { ...sb.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
	const events = [], dialogs = []; let buf = "", stderr = "", exited = null, seq = 0;
	const waiters = [];
	p.stderr.on("data", (d) => (stderr += d));
	p.on("exit", (c) => { exited = c; waiters.splice(0).forEach((w) => w()); });
	p.stdout.on("data", (d) => {
		buf += d; let i;
		while ((i = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, i); buf = buf.slice(i + 1);
			let e; try { e = JSON.parse(line); } catch { continue; }
			if (e.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(e.method)) { dialogs.push(e); send({ type: "extension_ui_response", id: e.id, ...dialog(e, dialogs.length - 1) }); }
			if (e.type === "message_update" || e.type === "tool_execution_update") continue;
			events.push(e); waiters.splice(0).forEach((w) => w());
		}
	});
	const send = (o) => { try { p.stdin.write(JSON.stringify(o) + "\n"); } catch {} };
	const until = (pred, ms, what) => new Promise((resolve, reject) => {
		const t0 = Date.now(); const tick = () => {
			const hit = events.find(pred);
			if (hit) return resolve(hit);
			if (exited !== null) return reject(new Error(`pi exited (${exited}) while waiting for ${what}: ${stderr.slice(0, 300)}`));
			if (Date.now() - t0 > ms) return reject(new Error(`timeout waiting for ${what}`));
			waiters.push(tick); setTimeout(tick, 250);
		}; tick();
	});
	return {
		events, dialogs, send, until, stderr: () => stderr, exited: () => exited, pid: p.pid,
		async command(cmd, ms = 60000) { const id = `c${++seq}`; send({ ...cmd, id }); return until((e) => e.type === "response" && e.id === id, ms, cmd.type); },
		async prompt(message, ms = 120000) {
			const from = events.length; send({ type: "prompt", message });
			const end = (e, i) => i >= from && e.type === "agent_end";
			await new Promise((resolve, reject) => { const t0 = Date.now(); const tick = () => { if (events.some(end)) return resolve(); if (exited !== null) return reject(new Error(`pi exited (${exited}): ${stderr.slice(0, 300)}`)); if (Date.now() - t0 > ms) return reject(new Error("timeout waiting for agent_end")); setTimeout(tick, 200); }; tick(); });
			return events.slice(from);
		},
		kill() { try { p.kill("SIGKILL"); } catch {} },
		async close() { try { p.stdin.end(); } catch {} await new Promise((r) => { if (exited !== null) return r(); const t = setTimeout(() => { p.kill("SIGKILL"); r(); }, 4000); p.on("exit", () => { clearTimeout(t); r(); }); }); },
	};
}
