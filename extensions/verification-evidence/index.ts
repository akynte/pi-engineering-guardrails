/**
 * verification-evidence — observational verification tracking for the Pi agent.
 *
 * Records what verification actually happened, from structured tool results and
 * never from the model's prose, so that a completion claim can be checked
 * against evidence.
 *
 * Mode: OBSERVATIONAL. It never blocks a tool, never continues a run, never
 * edits workspace files and runs nothing except read-only `git` queries. Its only
 * input to the model is one stale-evidence line on the first edit/write after a pass.
 *
 * Event facts this file relies on (read in the installed Pi 1.10.0 source, not
 * observed at runtime):
 *   - Handlers are awaited, so a fingerprint taken in tool_execution_start is
 *     finished before that call runs (agent-loop.js executeToolCalls*).
 *   - Tool calls of one message run in parallel by default; all their start
 *     events are emitted before the first of them runs.
 *   - tool_result fires after the tool returned and before
 *     tool_execution_end. Calls that never ran (blocked, invalid, aborted
 *     early) only get tool_execution_end.
 *   - A timed-out or aborted bash call throws, so its tool_result carries no
 *     structuredContent and no exit code.
 *
 * Storage: ~/.pi/agent/state/verification-evidence/<workspace>/ (override:
 * PI_VERIF_EVIDENCE_DIR), see "Storage" in logic.ts.
 *
 * Activation: this directory lives in extensions-staging/ and is not
 * discovered. See README "Activation". PI_VERIF_EVIDENCE=0 disables it.
 */
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import { type ExtensionAPI, type ExtensionContext, isBashToolResult } from "@earendil-works/pi-coding-agent";
import {
	analyzeCommand,
	CATEGORY_SET,
	classifyBashResult,
	commandIdentity,
	compareFingerprints,
	computeFingerprint,
	enforcementOf,
	errorCode,
	type EvidenceRecord,
	EvidenceStore,
	type Fingerprint,
	freshnessOf,
	isVerificationCommand,
	MANUAL_STATUSES,
	MAX_RECORDS,
	newId,
	readRecent,
	sanitizeNote,
	SCHEMA_V,
	scopeOfCommand,
	STATUSES,
	validateScope,
	type VerificationStatus,
	workspaceKey,
	WorkspaceObserver,
} from "./logic.ts";

const STATE_DIR =
	process.env.PI_VERIF_EVIDENCE_DIR || path.join(os.homedir(), ".pi", "agent", "state", "verification-evidence");
/** Output limit for `git status`; exceeding it makes the fingerprint incomplete. */
const GIT_MAX_OUTPUT = 8 * 1024 * 1024;
/** Tools that cannot change the workspace. Every other tool is assumed to. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls", "tool_search", "verification_record"]);

interface PendingBash {
	command: string;
	startedAt: number;
	before?: Fingerprint;
	recorded: boolean;
}

interface SessionRecord {
	rec: EvidenceRecord;
	persisted: boolean;
}

function stateDir(cwd: string): string {
	return path.join(STATE_DIR, workspaceKey(cwd));
}

function countStatuses(records: EvidenceRecord[]): string {
	const counts = new Map<string, number>();
	for (const r of records) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
	return STATUSES.filter((s) => counts.has(s))
		.map((s) => `${counts.get(s)} ${s}`)
		.join(" · ");
}

function show(ctx: ExtensionContext, text: string, type: "info" | "warning" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(text, type);
	else console.log(text);
}

export default function verificationEvidence(pi: ExtensionAPI): void {
	if (process.env.PI_VERIF_EVIDENCE === "0") return; // disabled by knob

	const exec = async (cmd: string, args: string[], cwd: string, timeoutMs: number) => {
		const r = await pi.exec(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: GIT_MAX_OUTPUT });
		// Terminated or cut-off output must not read as a complete answer.
		return { code: (r.killed || r.truncated) && r.code === 0 ? 1 : r.code, stdout: r.stdout ?? "" };
	};

	// Per-session state; reset() clears all of it.
	const workspace = new WorkspaceObserver((cwd) => computeFingerprint(cwd, exec));
	let store: EvidenceStore | undefined;
	let storageError: string | undefined;
	const pending = new Map<string, PendingBash>();
	let session: SessionRecord[] = [];
	let lastSettle: { outcome: string; at: number } | undefined;
	/** Passing records the model has not yet been told are outdated. */
	let unannounced = 0;

	const reset = (): void => {
		workspace.reset();
		store?.close();
		store = undefined;
		storageError = undefined;
		pending.clear();
		session = [];
		lastSettle = undefined;
		unannounced = 0;
	};

	const setStatus = (ctx: ExtensionContext): void => {
		try {
			if (!ctx.hasUI) return;
			const records = session.map((s) => s.rec);
			const parts = [countStatuses(records) || "no records"];
			const fp = workspace.live(ctx.cwd);
			if (records.length > 0 && !fp) parts.push("freshness not rechecked");
			if (fp) {
				const stale = records.filter((r) => freshnessOf(r, fp) === "stale").length;
				const unverifiable = records.filter((r) => freshnessOf(r, fp) === "unverifiable").length;
				if (stale > 0) parts.push(`${stale} stale`);
				if (unverifiable > 0) parts.push(`${unverifiable} freshness unverifiable`);
			}
			const unsaved = session.filter((s) => !s.persisted).length;
			if (unsaved > 0) parts.push(`${unsaved} NOT SAVED (${storageError ?? "error"})`);
			ctx.ui.setStatus("verification", `verification: ${parts.join(" · ")}`);
		} catch {
			// UI failure must not break observation.
		}
	};

	/** Keep the record in memory and try to store it. The result says whether it was stored. */
	const record = (ctx: ExtensionContext, rec: EvidenceRecord): boolean => {
		let persisted = false;
		try {
			const dir = stateDir(rec.cwd);
			if (store?.dir !== dir) {
				store?.close();
				store = new EvidenceStore(dir);
			}
			store.append(rec);
			persisted = true;
			storageError = undefined;
		} catch (err) {
			const code = errorCode(err);
			if (storageError === undefined) {
				try {
					const text = `verification-evidence: records are not being saved (${code}); kept in memory for this session only`;
					if (ctx.hasUI) ctx.ui.notify(text, "warning");
					else console.error(text);
				} catch {
					// Reporting failure is non-fatal; the status line repeats it.
				}
			}
			storageError = code;
		}
		session.push({ rec, persisted });
		if (rec.status === "passed") unannounced++;
		if (session.length > MAX_RECORDS) session.splice(0, session.length - MAX_RECORDS);
		setStatus(ctx);
		return persisted;
	};

	/** Record a verification command that produced no tool_result. */
	const recordUnfinished = (ctx: ExtensionContext, p: PendingBash, aborted: boolean, uncertainty: string): void => {
		const now = Date.now();
		p.recorded = true;
		record(ctx, {
			v: SCHEMA_V,
			id: newId(),
			ts: new Date(now).toISOString(),
			sessionId: ctx.sessionManager.getSessionId(),
			repo: p.before?.repo,
			cwd: ctx.cwd,
			category: analyzeCommand(p.command).category,
			command: commandIdentity(p.command),
			scope: scopeOfCommand(p.command, ctx.cwd, p.before?.repo).scope,
			startedAt: p.startedAt,
			endedAt: now,
			durationMs: now - p.startedAt,
			exitCode: null,
			processOutcome: aborted ? "aborted" : "missing",
			checkSemantics: enforcementOf(p.command),
			interrupted: aborted,
			truncated: false,
			changedDuring: null,
			fingerprint: p.before ?? { inGit: false, complete: false, incompleteReason: "not observed" },
			status: aborted ? "interrupted" : "blocked",
			source: "tool_execution_end",
			uncertainty,
		});
	};

	pi.on("session_start", async (_event, ctx) => {
		// Pi builds a new extension instance per session; resetting here keeps
		// sessions apart even if an instance were reused.
		reset();
		setStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		reset();
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		try {
			if (!READ_ONLY_TOOLS.has(event.toolName)) workspace.markMutation();
			if (event.toolName !== "bash") return;
			const command = String((event.args as { command?: unknown } | undefined)?.command ?? "");
			if (!isVerificationCommand(command)) return;
			const p: PendingBash = { command, startedAt: Date.now(), recorded: false };
			pending.set(event.toolCallId, p);
			p.before = await workspace.observe(ctx.cwd);
			p.startedAt = Date.now();
		} catch {
			// Observation failure is non-fatal.
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		// Tell the model, once, that earlier passes describe code that no longer exists.
		if ((event.toolName === "edit" || event.toolName === "write") && !event.isError && unannounced > 0) {
			const text = `verification-evidence: the workspace changed after ${unannounced} passing check(s). Those results are stale; re-run what still matters before citing them.`;
			unannounced = 0;
			return { content: [...event.content, { type: "text" as const, text }], structuredContent: event.structuredContent };
		}
		if (!isBashToolResult(event)) return;
		try {
			const p = pending.get(event.toolCallId);
			// The executed command: tool_call handlers may have changed the original.
			const command = String((event.input as { command?: unknown } | undefined)?.command ?? p?.command ?? "");
			if (p) p.recorded = true;
			const analysis = analyzeCommand(command);
			if (analysis.kind === "none") {
				if (p) workspace.markMutation(); // replaced by a command that is not observed
				return;
			}

			const endedAt = Date.now();
			const cwd = ctx.cwd;
			const sessionId = ctx.sessionManager.getSessionId();
			const sc = event.structuredContent as { exit_code?: unknown; truncated?: unknown; output?: unknown } | undefined;
			const exitCode = typeof sc?.exit_code === "number" ? sc.exit_code : null;
			const truncated = sc?.truncated === true;
			const aborted = ctx.signal?.aborted === true;

			// The state the result is bound to: observed after the command ended.
			// An aborted run proves nothing, so do not make the abort wait for it.
			if (aborted) workspace.markMutation();
			const after: Fingerprint = aborted
				? { inGit: false, complete: false, incompleteReason: "run aborted" }
				: await workspace.observe(cwd);
			const repo = after.repo ?? p?.before?.repo;
			const comparison = compareFingerprints(p?.before, after);
			const changedDuring = comparison === "unknown" ? null : comparison === "changed";
			const { scope, outside } = scopeOfCommand(command, cwd, repo);
			const classified = classifyBashResult({
				command,
				exitCode,
				output: typeof sc?.output === "string" ? sc.output : undefined,
				truncated,
				aborted,
				changedDuring,
				outsideWorkspace: outside,
			});
			record(ctx, {
				v: SCHEMA_V,
				id: newId(),
				ts: new Date(endedAt).toISOString(),
				sessionId,
				repo,
				cwd,
				category: analysis.category,
				command: analysis.identity,
				scope,
				startedAt: p?.startedAt,
				endedAt,
				durationMs: p ? endedAt - p.startedAt : undefined,
				exitCode,
				processOutcome: aborted ? "aborted" : exitCode === null ? "missing" : exitCode === 0 ? "zero" : "nonzero",
				checkSemantics: enforcementOf(command),
				interrupted: aborted,
				truncated,
				changedDuring,
				fingerprint: after,
				status: classified.status,
				source: "tool_result",
				uncertainty: classified.uncertainty,
			});
		} catch {
			// Observation failure is non-fatal.
		}
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		try {
			const p = pending.get(event.toolCallId);
			pending.delete(event.toolCallId);
			// A verification command was observed after it ended; anything else
			// invalidates the last observation.
			if (!p && !READ_ONLY_TOOLS.has(event.toolName)) workspace.markMutation();
			if (p && !p.recorded) {
				const aborted = ctx.signal?.aborted === true;
				recordUnfinished(ctx, p, aborted, aborted ? "aborted before completion" : "the command did not run (blocked or rejected)");
			}
		} catch {
			// Observation failure is non-fatal.
		}
	});

	pi.on("turn_end", async (_event, ctx) => {
		try {
			// One observation per turn at most, and only when there is something to keep current.
			if (ctx.hasUI && session.length > 0 && !workspace.live(ctx.cwd)) await workspace.observe(ctx.cwd);
			setStatus(ctx);
		} catch {
			// Non-fatal.
		}
	});

	pi.on("agent_before_settle", async (event) => {
		// Future enforcement point. Observational mode: remember the outcome only.
		lastSettle = { outcome: event.outcome, at: Date.now() };
	});

	pi.on("agent_settled", async (event, ctx) => {
		try {
			if (event.aborted || !lastSettle) lastSettle = { outcome: event.aborted ? "aborted" : "settled", at: Date.now() };
			for (const p of pending.values()) {
				if (!p.recorded) recordUnfinished(ctx, p, event.aborted, "run ended with the command in flight");
			}
			pending.clear();
			setStatus(ctx);
		} catch {
			// Non-fatal.
		}
	});

	/** Stored records plus those this session could not store, newest first. */
	const allRecords = (cwd: string, limit: number) => {
		const stored = readRecent(stateDir(cwd), limit);
		const unsaved = session.filter((s) => !s.persisted && s.rec.cwd === cwd).map((s) => s.rec);
		const records = [...unsaved.reverse(), ...stored.records].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
		return { ...stored, records: records.slice(0, limit), unsaved: new Set(unsaved.map((r) => r.id)) };
	};

	const storageNotes = (s: { malformed: number; unreadable: number; unsaved: Set<string> }): string[] => {
		const notes: string[] = [];
		if (s.unsaved.size > 0) notes.push(`not saved, in memory only: ${s.unsaved.size} (${storageError ?? "earlier error"})`);
		if (s.malformed > 0) notes.push(`damaged records skipped: ${s.malformed}`);
		if (s.unreadable > 0) notes.push(`unreadable evidence files: ${s.unreadable}`);
		return notes;
	};

	// ---- User-facing commands (read-only) ----

	pi.registerCommand("verification-status", {
		description: "Recorded verification operations: counts, freshness, storage state, last settle",
		handler: async (_args, ctx) => {
			try {
				const fp = await workspace.observe(ctx.cwd);
				const all = allRecords(ctx.cwd, MAX_RECORDS);
				const stale = all.records.filter((r) => freshnessOf(r, fp) === "stale");
				const unverifiable = all.records.filter((r) => freshnessOf(r, fp) === "unverifiable").length;
				const lines = [
					`verification-evidence — ${all.records.length} record(s) for ${workspaceKey(ctx.cwd)}`,
					countStatuses(all.records) || "no records yet",
				];
				const examples = stale.slice(0, 5).map((r) => `${r.id} ${r.category}: ${r.command ?? "(no command)"}`);
				lines.push(`stale (workspace changed since): ${stale.length}${examples.length > 0 ? ` — e.g. ${examples.join("; ")}` : ""}`);
				if (unverifiable > 0) lines.push(`freshness cannot be verified: ${unverifiable}`);
				if (fp.complete !== true) lines.push(`workspace not fully observed: ${fp.incompleteReason ?? "unknown reason"}`);
				lines.push(...storageNotes(all));
				lines.push(
					lastSettle
						? `last settle: ${lastSettle.outcome} at ${new Date(lastSettle.at).toLocaleTimeString()}`
						: "last settle: (none this session)",
				);
				if (pending.size > 0) lines.push(`in flight: ${pending.size} verification command(s)`);
				show(ctx, lines.join("\n"));
				setStatus(ctx);
			} catch (err) {
				show(ctx, `verification-status failed (${errorCode(err)})`, "warning");
			}
		},
	});

	pi.registerCommand("verification-report", {
		description: "Show the most recent verification records [/verification-report N]",
		handler: async (args, ctx) => {
			try {
				const parsed = parseInt((args ?? "").trim(), 10);
				const n = parsed > 0 ? Math.min(parsed, 50) : 10;
				const fp = await workspace.observe(ctx.cwd);
				const recent = allRecords(ctx.cwd, n);
				const lines = recent.records.map((r) => {
					const freshness = freshnessOf(r, fp);
					const tags = [
						freshness === "stale" ? " [stale]" : freshness === "unverifiable" ? " [freshness unverifiable]" : "",
						r.source === "tool" ? " [reported by the model]" : "",
						recent.unsaved.has(r.id) ? " [not saved]" : "",
					].join("");
					const exit = r.exitCode === undefined || r.exitCode === null ? "" : ` (exit ${r.exitCode})`;
					const unc = r.uncertainty ? ` — ${r.uncertainty}` : "";
					return `- ${r.ts} ${r.status}${tags} ${r.category}: ${r.command ?? "(no command)"}${exit}${unc}`;
				});
				if (lines.length === 0) lines.push("No verification records yet for this workspace.");
				show(ctx, [...lines, ...storageNotes(recent)].join("\n"));
			} catch (err) {
				show(ctx, `verification-report failed (${errorCode(err)})`, "warning");
			}
		},
	});

	// ---- LLM-callable recorder for states tools cannot observe ----

	const manualStatuses = [...MANUAL_STATUSES].join(", ");

	pi.registerTool({
		name: "verification_record",
		label: "Record verification",
		description:
			"Record a verification outcome that tool observation cannot capture: a check that was skipped, blocked, not run, failed externally, or whose result is ambiguous. 'passed' cannot be recorded here; it comes only from observed bash results.",
		promptSnippet: "Record a skipped/blocked/not-run/ambiguous verification outcome with its reason.",
		promptGuidelines: [
			"Use verification_record when a required check was skipped, blocked, not run, or its result is ambiguous, so the evidence trail stays complete.",
		],
		parameters: Type.Object({
			status: Type.String({ description: `One of: ${manualStatuses}.` }),
			category: Type.Optional(Type.String({ description: "Quality-gate category, e.g. unit_testing, linting, type_checking." })),
			command: Type.Optional(
				Type.String({ description: "The command this refers to. Only the program and subcommand are stored." }),
			),
			scope: Type.Optional(
				Type.Array(Type.String(), { description: "Existing repository paths this refers to; omit for the whole workspace." }),
			),
			uncertainty: Type.Optional(
				Type.String({ description: "Short reason: what remains unverified and why. No secrets, URLs or command output." }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// A model must not create a machine-observed or derived status.
			if (!MANUAL_STATUSES.has(params.status)) {
				return {
					content: [
						{
							type: "text",
							text: `Nothing was recorded. status must be one of: ${manualStatuses}. 'passed' comes only from running the check with bash.`,
						},
					],
					details: { id: "", status: "rejected", persisted: false },
					isError: true,
				};
			}
			const status = params.status as VerificationStatus;
			const category = params.category && CATEGORY_SET.has(params.category) ? params.category : "other";
			const cwd = ctx.cwd;
			const fp = await workspace.observe(cwd);
			const { scope, rejected } = validateScope(params.scope, cwd, fp.repo);
			const now = Date.now();
			const rec: EvidenceRecord = {
				v: SCHEMA_V,
				id: newId(),
				ts: new Date(now).toISOString(),
				sessionId: ctx.sessionManager.getSessionId(),
				repo: fp.repo,
				cwd,
				category,
				command: params.command ? commandIdentity(params.command) : undefined,
				scope,
				endedAt: now,
				exitCode: null,
				interrupted: false,
				truncated: false,
				changedDuring: null,
				fingerprint: fp,
				status,
				source: "tool",
				uncertainty: sanitizeNote(params.uncertainty),
			};
			const persisted = record(ctx, rec);
			const notes = rejected > 0 ? ` ${rejected} scope path(s) were not stored: not an existing path inside the repository.` : "";
			return {
				content: [
					{
						type: "text",
						text: persisted
							? `Recorded ${status} (${category}).${notes}`
							: `NOT saved: storage failed (${storageError ?? "error"}). ${status} (${category}) is held in memory for this session only.${notes}`,
					},
				],
				details: { id: rec.id, status, persisted },
				isError: !persisted,
			};
		},
	});
}
