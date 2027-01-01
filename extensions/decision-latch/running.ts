// Optional Linux process visibility. It reads process metadata and never ends a process.
//
// Every process inherits two variables: PI_LATCH_ROOT (the Pi in the terminal, set by index.ts, also through
// subagents) and PI_TOOL_SHELL (set by pi-bash-capped). Each command has its own process session, led by
// pi-tool-run. If that leader has ended, the rest was left in the background; another leader means that the
// process was detached on purpose (setsid). A program that clears its environment is not seen.
import * as fs from "node:fs";

export type Running = { pid: number; text: string; kind: "command" | "background" | "separate" };

const SECRET = /((?:token|key|secret|passw(?:or)?d|authorization|bearer)[\w-]*["']?(?:\s*[=:]\s*|\s+))(?:bearer\s+)?[^\s"']+/gi;
export const clean = (args: string[]) => {
	const at = args[0]?.endsWith("bash") || args[0]?.endsWith("/sh") || args[0] === "sh" ? args.indexOf("-c") : -1;
	const t = (at > 0 ? args.slice(at + 1) : args).join(" ").replace(SECRET, "$1***").replace(/:\/\/[^\s/@]*@/g, "://***@").replace(/\s+/g, " ").trim();
	return t.length > 90 ? `${t.slice(0, 89)}…` : t;
};

export function running(root: number, proc = "/proc"): Running[] {
	if (process.platform !== "linux") return [];
	const read = (pid: number | string, f: string) => { try { return fs.readFileSync(`${proc}/${pid}/${f}`, "utf8"); } catch { return ""; } };
	const stat = (pid: number | string) => { const s = read(pid, "stat"), f = s.slice(s.lastIndexOf(")") + 2).split(" "); return f.length > 3 && !"ZX".includes(f[0]) ? { session: Number(f[3]) } : undefined; };
	const args = (pid: number | string) => read(pid, "cmdline").split("\0").filter(Boolean);
	const groups = new Map<number, number[]>();
	let names: string[];
	try { names = fs.readdirSync(proc); } catch { return []; }
	for (const name of names) {
		if (!/^\d+$/.test(name)) continue;
		const env = `\0${read(name, "environ")}\0`;
		if (!env.includes(`\0PI_LATCH_ROOT=${root}\0`) || !env.includes("\0PI_TOOL_SHELL=1\0")) continue;
		const s = stat(name);
		if (s) groups.set(s.session, [...(groups.get(s.session) ?? []), Number(name)]);
	}
	return [...groups].map(([session, pids]) => {
		const leader = stat(session) ? args(session) : [], ours = leader.some((a) => a.endsWith("/pi-tool-run")), pid = pids.includes(session) ? session : Math.min(...pids);
		const inner = ours ? leader.slice(leader.findIndex((a) => a.endsWith("/pi-tool-run")) + 3) : args(pid);
		return { pid, text: clean(inner) || "(unknown command)", kind: ours ? "command" as const : leader.length ? "separate" as const : "background" as const };
	}).sort((a, b) => a.pid - b.pid);
}

const WHAT = { command: "not finished yet", background: "left in the background", separate: "separate service" };
export const describeRunning = (rs: Running[]) => `${rs.slice(0, 8).map((r) => `- ${r.pid}: ${r.text} (${WHAT[r.kind]})`).join("\n")}${rs.length > 8 ? `\n- and ${rs.length - 8} more` : ""}`;
