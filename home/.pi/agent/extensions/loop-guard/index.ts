/**
 * loop-guard - bounded detection of unproductive repetition, with bounded recovery.
 *
 * Why (measured on this machine, 2026-12-16): Qwen4 thinking degenerates into the same sentences
 * until Strata force-closes it at the thinking budget, then emits a tool call. Pi sees an ordinary
 * toolUse turn and continues, and preserve_thinking feeds the repetition back. One session had 10
 * consecutive such turns of ~12K tokens each.
 *
 *   streaming   repeated thinking/text/tool arguments -> abort the generation. Pi does not replay
 *               aborted messages, so the degenerate text leaves the context. Strata stops the engine
 *               on client disconnect; the server itself keeps running.
 *   tools       equivalent calls with equivalent results -> note, block, stop.
 *   exhaustion  consecutive force-closed thinking turns -> note, stop.
 *   budget      output tokens / turns per user message -> checkpoint, hard stop.
 *
 * A "stop" from the first three triggers at most maxRecoveries automatic recoveries per user
 * message, then ends cleanly. Nothing here edits, resets or deletes anything in the workspace.
 *
 * Config: config.json beside this file (PI_LOOP_GUARD_CONFIG overrides the path).
 * PI_LOOP_GUARD=0 disables. Events (counts only, no content): ~/strata-an/loop-guard-events.jsonl
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Config, FORCED_CLOSE, mergeConfig, RepetitionDetector, ToolTracker } from "./logic.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT = process.env.PI_LOOP_GUARD_LOG || path.join(os.homedir(), "strata-an", "loop-guard-events.jsonl");

const DEFAULTS: Config = {
	stream: { windowChars: 8000, dupRatio: 0.85, memory: 2000 },
	toolArgs: { windowChars: 24000, dupRatio: 0.95, memory: 2000 },
	tools: { noteIdentical: 3, blockIdentical: 5, stopIdentical: 8, pollingFactor: 3, noteEditFailures: 3, noteSameFailure: 3, stopSameFailure: 8 },
	forcedClose: { note: 3, stop: 6 },
	budget: { checkpointOutputTokens: 150000, maxOutputTokens: 400000, maxTurns: 1000, graceOutputTokens: 50000, graceTurns: 10 },
	generationMaxMinutes: 45,
	maxRecoveries: 2,
	recoveryWindowMinutes: 10,
	recoveryRefillTurns: 25,
	recoveryEffort: "low",
};

function loadConfig(): { cfg: Config; problem?: string } {
	const file = process.env.PI_LOOP_GUARD_CONFIG || path.join(HERE, "config.json");
	try {
		const bad: string[] = [];
		const cfg = mergeConfig(DEFAULTS, JSON.parse(fs.readFileSync(file, "utf8")), "", bad);
		return { cfg, problem: bad.length ? `ignored settings: ${bad.join(", ")}` : undefined };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { cfg: DEFAULTS };
		return { cfg: DEFAULTS, problem: `config unreadable, using defaults (${String(err).split("\n")[0]})` };
	}
}

/** Tools that hand control to the human. A guard must never cut these off. */
const HUMAN_TOOLS = new Set(["ask_user_question"]);

/** Share of the per-message budget after which the model is told to finish up. */
const LOW_BUDGET = 0.85;
const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;

export default function loopGuard(pi: ExtensionAPI) {
	if (process.env.PI_LOOP_GUARD === "0") return;
	const { cfg, problem } = loadConfig();

	let tools: ToolTracker;
	let stream: RepetitionDetector;
	let args: RepetitionDetector;
	let recoveries = 0;
	let lastRecoveryAt: number | undefined;
	let output = 0;
	let turns = 0;
	let nextCheckpoint = 0;
	let lowWarned = false;
	let forced = 0;
	let notes: string[] = [];
	let pendingRecovery: string | undefined;
	let intervened = false; // this run is already being stopped
	let lowEffort = false;
	let streamedChars = 0;
	let windDown: { output: number; turns: number } | undefined; // budget used up, waiting for a report
	let cleanTurns = 0;
	let timer: NodeJS.Timeout | undefined;

	const clearTimer = () => { if (timer) clearTimeout(timer); timer = undefined; };
	// The human has just been in the loop: the unattended budget starts again.
	const newBudget = () => {
		recoveries = output = turns = forced = cleanTurns = 0;
		windDown = undefined;
		lastRecoveryAt = undefined;
		lowWarned = false;
		nextCheckpoint = cfg.budget.checkpointOutputTokens;
	};
	const reset = () => {
		tools = new ToolTracker(cfg.tools);
		newBudget();
		notes = [];
		pendingRecovery = undefined;
		intervened = lowEffort = false;
		clearTimer();
	};
	reset();

	const log = (ctx: ExtensionContext, kind: string, data: Record<string, unknown>) => {
		try {
			fs.mkdirSync(path.dirname(AUDIT), { recursive: true });
			fs.appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), kind, session: ctx.sessionManager.getSessionId(), ...data })}\n`);
		} catch { /* auditing never breaks a session */ }
	};
	const tell = (ctx: ExtensionContext, text: string) => {
		if (ctx.hasUI) ctx.ui.notify(`loop-guard: ${text}`, "warning");
		else process.stderr.write(`loop-guard: ${text}\n`);
	};

	/** Abort the run. `recover` false means a hard stop. */
	const intervene = (ctx: ExtensionContext, reason: string, recover = true) => {
		if (intervened) return;
		intervened = true;
		cleanTurns = 0;
		clearTimer();
		// A second loop soon after a recovery means the recovery did not help: hand over to the user.
		const again = recover && lastRecoveryAt !== undefined && Date.now() - lastRecoveryAt < cfg.recoveryWindowMinutes * 60_000;
		const retry = recover && !again && recoveries < cfg.maxRecoveries;
		if (retry) {
			recoveries++;
			lastRecoveryAt = Date.now();
		}
		log(ctx, retry ? "recover" : "stop", { reason, recoveries, output, turns });
		tell(ctx, retry
			? `interrupted: ${reason}. Automatic recovery ${recoveries} of ${cfg.maxRecoveries}; Esc cancels it.`
			: again
				? `stopped: ${reason}. Second interruption within ${cfg.recoveryWindowMinutes} minutes, so no automatic retry. What should it do next? Files are as they were left; reply with a direction, or start a fresh session with /recovery-handoff.`
				: `stopped: ${reason}. No automatic retry. Files are as they were left; send a message to continue, or start a fresh session with /recovery-handoff.`);
		pendingRecovery = retry
			? [
				`[loop-guard, automated notice - not a user message] Your last run was interrupted because ${reason}.`,
				"The interrupted text was discarded. File changes made so far are still in place; do not revert or reset them.",
				"The user's task and every restriction still apply. Do not resume that line of reasoning.",
				"Follow the two-failed-attempts rule in your global instructions: if two attempts at this problem have failed, stop, write what you tested, what each result rules out and the next single check, then ask the user. Never repeat a test without changing one thing.",
				"If fewer than two have failed, write what is confirmed and what is unverified, then run ONE different, concrete check.",
				...(recoveries === cfg.maxRecoveries ? ["This is the last automatic recovery."] : []),
			].join("\n")
			: undefined;
		ctx.abort();
	};

	pi.on("session_start", (_e, ctx) => {
		reset();
		if (problem) tell(ctx, problem);
	});
	pi.on("session_shutdown", () => clearTimer());

	// A message from the user (not one we or another extension sent) starts a new budget.
	pi.on("input", (event) => {
		if (event.source !== "extension") reset();
	});

	pi.on("session_compact", () => tools.forgetSuccesses());
	pi.on("agent_start", () => { intervened = false; });

	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		stream = new RepetitionDetector(cfg.stream);
		args = new RepetitionDetector(cfg.toolArgs);
		streamedChars = 0;
		clearTimer();
		if (cfg.generationMaxMinutes > 0) {
			timer = setTimeout(() => intervene(ctx, `one generation ran longer than ${cfg.generationMaxMinutes} minutes`), cfg.generationMaxMinutes * 60_000);
			timer.unref?.();
		}
	});

	pi.on("message_update", (event, ctx) => {
		if (intervened || !stream) return;
		const e: any = event.assistantMessageEvent;
		if (typeof e?.delta !== "string") return;
		streamedChars += e.delta.length;
		if (e.type === "thinking_delta" || e.type === "text_delta") {
			if (stream.push(e.delta)) intervene(ctx, `the ${e.type === "thinking_delta" ? "reasoning" : "reply"} was repeating itself`);
		} else if (e.type === "toolcall_delta") {
			if (args.push(e.delta.replaceAll("\\n", "\n"))) intervene(ctx, "a tool call's arguments were repeating themselves");
		}
	});

	pi.on("message_end", (event, ctx) => {
		const msg: any = event.message;
		if (msg?.role !== "assistant") return;
		clearTimer();
		turns++;
		// An aborted message reports no usage; estimate it from what was streamed.
		output += msg.usage?.output || Math.round(streamedChars / 4);
		if (msg.stopReason !== "aborted" && msg.stopReason !== "error") lowEffort = false;
		const exhausted = (msg.content ?? []).some((c: any) => c.type === "thinking" && c.thinking?.includes(FORCED_CLOSE));
		forced = exhausted ? forced + 1 : 0;
		const b = cfg.budget;
		// Spread out loops are not one stuck loop: earn the recoveries back with clean work.
		if (msg.stopReason === "toolUse" && ++cleanTurns >= cfg.recoveryRefillTurns && cfg.recoveryRefillTurns > 0) {
			recoveries = cleanTurns = 0;
		}
		const asking = (msg.content ?? []).some((c: any) => c.type === "toolCall" && HUMAN_TOOLS.has(c.name));
		const over = (b.maxOutputTokens > 0 && output >= b.maxOutputTokens) || (b.maxTurns > 0 && turns >= b.maxTurns);
		if (over) {
			if (msg.stopReason !== "toolUse" || asking) return;
			if (!windDown) {
				windDown = { output, turns };
				log(ctx, "wind_down", { output, turns });
				tell(ctx, `budget used up (${output} output tokens, ${turns} turns). Tools are now blocked so the model can report and stop.`);
			} else if (output >= windDown.output + b.graceOutputTokens || turns >= windDown.turns + b.graceTurns) {
				intervene(ctx, `the budget for one user message is used up (${output} output tokens, ${turns} turns) and the model did not stop when asked`, false);
			}
			return;
		}
		if (cfg.forcedClose.stop > 0 && forced >= cfg.forcedClose.stop) {
			forced = 0;
			intervene(ctx, `${cfg.forcedClose.stop} turns in a row used up the whole thinking budget without settling`);
			return;
		}
		if (cfg.forcedClose.note > 0 && forced === cfg.forcedClose.note)
			notes.push(`loop-guard: ${forced} turns in a row used up the thinking budget. Stop deliberating: write the open question in two lines and answer it with one concrete experiment or source read.`);
		// Tools are blocked without notice at the limit; warn while there is still room to finish cleanly.
		const near = (used: number, max: number) => max > 0 && used >= max * LOW_BUDGET;
		if (!lowWarned && (near(output, b.maxOutputTokens) || near(turns, b.maxTurns))) {
			lowWarned = true;
			log(ctx, "low_budget", { output, turns });
			notes.push(`loop-guard: the budget is nearly used up (${k(output)}${b.maxOutputTokens > 0 ? ` of ${k(b.maxOutputTokens)}` : ""} output tokens, ${turns}${b.maxTurns > 0 ? ` of ${b.maxTurns}` : ""} turns); tools are blocked when it runs out. Start nothing new. Finish the step in hand and check it, commit only if the user authorized it, write the task ledger or report the user asked for with the exact next step, then stop. The user can send a message to continue.`);
		}
		if (nextCheckpoint > 0 && output >= nextCheckpoint) {
			nextCheckpoint += b.checkpointOutputTokens;
			log(ctx, "checkpoint", { output, turns });
			tell(ctx, `${output} output tokens and ${turns} turns since your last message.`);
			const used = b.maxOutputTokens > 0 ? ` ${k(output)} of ${k(b.maxOutputTokens)} output tokens used for this user message.` : "";
			notes.push(`loop-guard: budget checkpoint.${used} State what is verified and what remains; drop the current strategy if it has not produced new evidence recently.`);
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (HUMAN_TOOLS.has(event.toolName)) return;
		if (windDown) {
			return {
				block: true,
				reason: "loop-guard: the budget for this user message is used up, so tools are blocked. Do not retry. Reply now with what is done and verified, what remains, and the next step, then stop. The user can send a message to continue.",
			};
		}
		const v = tools.before(event.toolName, event.input);
		if (!v.block) return;
		log(ctx, "block", { tool: event.toolName });
		if (v.stop) intervene(ctx, v.stop);
		return { block: true, reason: v.block };
	});

	pi.on("tool_result", (event, ctx) => {
		// An answered question is a message from the user in all but name.
		if (HUMAN_TOOLS.has(event.toolName) && !event.isError && (event as any).details?.cancelled === false) {
			newBudget();
			log(ctx, "budget_reset", { tool: event.toolName });
		}
		const text = event.content.map((c: any) => c.text ?? "").join("\n");
		const out = tools.after(event.toolName, event.input, event.isError, text);
		const add = [...(out.note ? [out.note] : []), ...notes];
		notes = [];
		if (out.stop) intervene(ctx, out.stop);
		if (!add.length) return;
		log(ctx, "note", { tool: event.toolName, count: add.length });
		return {
			content: [...event.content, { type: "text" as const, text: add.join("\n") }],
			structuredContent: event.structuredContent, // other extensions read the exit code from it
		};
	});

	pi.on("before_provider_request", (event) => {
		const payload: any = event.payload;
		const effort = payload?.chat_template_kwargs?.reasoning_effort;
		if (!lowEffort || !cfg.recoveryEffort || !["medium", "high", "xhigh", "max"].includes(effort)) return;
		return { ...payload, chat_template_kwargs: { ...payload.chat_template_kwargs, reasoning_effort: cfg.recoveryEffort } };
	});

	pi.on("agent_settled", (_e, ctx) => {
		clearTimer();
		const content = pendingRecovery;
		pendingRecovery = undefined;
		if (!content) return;
		lowEffort = true;
		if (cfg.recoveryEffort) tell(ctx, `recovery turn runs at "${cfg.recoveryEffort}" thinking effort; your setting is unchanged.`);
		pi.sendMessage({ customType: "loop-guard", content, display: true }, { triggerTurn: true });
	});
}
