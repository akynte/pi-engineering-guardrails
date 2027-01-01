/**
 * project-ledger — durable task state that survives compaction, restarts and /resume.
 *
 * Durable records (never touched by compaction):
 *   <project>/.pi/ledger/TASK.md                 the live task ledger (model edits it with normal tools)
 *   <project>/.pi/ledger/checkpoints/<ts>.md     a copy of every compaction summary + file lists
 *
 * Behaviour:
 *   - first turn of a session: show the ledger as non-authoritative notes (see logic.ts); not in subagents.
 *   - session_compact: if a ledger exists, save the summary to a checkpoint file. No ledger, a subagent
 *     or PI_RESTRICTED=1 means nothing is written.
 *   - context_with_system: after a compaction, place a recovery note (with a ledger excerpt) behind the
 *     summary, in every request including the first one of a mid-run compaction. Nothing is queued or
 *     persisted, so there are no duplicates. Not in subagents.
 *   - /ledger [init|show|path]: manage the ledger from the TUI.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildInjection, buildRecoveryNote, checkpointSummary, TEMPLATE } from "./logic.ts";

const LEDGER_DIR = path.join(".pi", "ledger");
const LEDGER_FILE = "TASK.md";

function ledgerPath(cwd: string) {
	return path.join(cwd, LEDGER_DIR, LEDGER_FILE);
}

function readLedger(cwd: string): { text: string; mtimeMs: number } | undefined {
	try {
		const p = ledgerPath(cwd);
		const stat = fs.statSync(p);
		if (!stat.isFile()) return undefined; // never open pipes or devices
		const text = fs.readFileSync(p, "utf8");
		return text.trim().length > 0 ? { text, mtimeMs: stat.mtimeMs } : undefined;
	} catch {
		return undefined;
	}
}

export default function projectLedger(pi: ExtensionAPI) {
	let injectedThisSession = false;
	const nested = process.env.PI_ESSENTIALS_SUBAGENT === "1";
	const restricted = process.env.PI_RESTRICTED === "1";

	// One note per compaction, built once so the request prefix stays stable for the model's cache.
	const notes = new Map<string, string>();

	pi.on("session_start", async () => {
		injectedThisSession = false;
		notes.clear();
	});

	pi.on("context_with_system", (event, ctx) => {
		if (nested) return;
		const messages = event.messages as any[];
		const at = messages.findLastIndex((m) => m.role === "compactionSummary");
		if (at < 0) return;
		const session = ctx.sessionManager.getSessionFile();
		const key = `${ctx.cwd}\0${session ?? ctx.sessionManager.getSessionId()}\0${messages[at].timestamp}`;
		let content = notes.get(key);
		if (content === undefined) {
			const earlier = messages.filter((m) => m.role === "custom" && m.customType === "project-ledger");
			content = buildRecoveryNote({
				ledger: readLedger(ctx.cwd),
				compactedAt: messages[at].timestamp,
				file: path.join(LEDGER_DIR, LEDGER_FILE),
				sessionFile: session,
				alreadyShown: (body) => earlier.some((m) => JSON.stringify(m.content).includes(JSON.stringify(body).slice(1, -1))),
			});
			notes.set(key, content);
		}
		const note = { role: "custom" as const, customType: "project-ledger-recovery", content, display: false, timestamp: messages[at].timestamp };
		return { messages: [...messages.slice(0, at + 1), note, ...messages.slice(at + 1)] as typeof event.messages };
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		// A subagent gets what its parent passes in the task, not the parent's ledger.
		if (injectedThisSession || nested) return;
		injectedThisSession = true;
		const ledger = readLedger(ctx.cwd);
		if (!ledger) return;
		const content = buildInjection(ledger.text, ledger.mtimeMs, Date.now(), path.join(LEDGER_DIR, LEDGER_FILE));
		if (!content) return;
		return { message: { customType: "project-ledger", content, display: true } };
	});

	pi.on("session_compact", async (event, ctx) => {
		if (nested) return;
		const { compactionEntry, reason } = event;
		const hasLedger = !!readLedger(ctx.cwd);
		if (hasLedger && !restricted) {
			try {
				const dir = path.join(ctx.cwd, LEDGER_DIR, "checkpoints");
				fs.mkdirSync(dir, { recursive: true });
				const ts = new Date().toISOString().replace(/[:.]/g, "-");
				const details = (compactionEntry.details ?? {}) as { readFiles?: string[]; modifiedFiles?: string[] };
				const lines = [
					`# Compaction checkpoint ${ts}`,
					"",
					`- reason: ${reason}`,
					`- session: ${ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId()}`,
					`- tokens before: ${compactionEntry.tokensBefore}`,
					"",
					"## Summary",
					"",
					checkpointSummary(compactionEntry.summary),
					"",
					"## Files modified (tracked by Pi)",
					...(details.modifiedFiles?.length ? details.modifiedFiles.map((f) => `- ${f}`) : ["- (none recorded)"]),
					"",
					"## Files read (tracked by Pi)",
					...(details.readFiles?.length ? details.readFiles.map((f) => `- ${f}`) : ["- (none recorded)"]),
					"",
				];
				fs.writeFileSync(path.join(dir, `${ts}-compaction.md`), lines.join("\n"));
			} catch (err) {
				if (ctx.hasUI) ctx.ui.notify(`project-ledger: could not write checkpoint: ${String(err)}`, "warning");
			}
		}
	});

	pi.registerCommand("ledger", {
		description: "Task ledger: /ledger [show|init|path]",
		handler: async (args, ctx) => {
			const sub = (args ?? "").trim() || "show";
			const p = ledgerPath(ctx.cwd);
			if (sub === "path") {
				ctx.ui.notify(p, "info");
				return;
			}
			if (sub === "init") {
				if (fs.existsSync(p)) {
					ctx.ui.notify(`Ledger already exists: ${p}`, "warning");
					return;
				}
				fs.mkdirSync(path.dirname(p), { recursive: true });
				fs.writeFileSync(p, TEMPLATE);
				ctx.ui.notify(`Created ${p}`, "info");
				return;
			}
			const text = readLedger(ctx.cwd)?.text;
			if (!text) {
				ctx.ui.notify(`No ledger at ${p}. Run /ledger init to create one.`, "info");
				return;
			}
			ctx.ui.notify(text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text, "info");
		},
	});

}
