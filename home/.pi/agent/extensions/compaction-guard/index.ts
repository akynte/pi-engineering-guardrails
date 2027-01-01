/**
 * compaction-guard - bounded recovery for compaction that cannot finish inside the answer room.
 *
 * Why (measured on this machine, 2026-11-14): with max_tokens 32768 and a medium thinking budget
 * (8192) the answer room is 24576 tokens. Pi's UPDATE summarization prompt demands a summary that
 * preserves the whole previous summary, so the required output grows every compaction
 * (13,769 -> 31,366 -> 40,054 -> 51,480 -> 69,555 -> 75,510 chars in one session). Once the
 * required output exceeds the room the call always ends finish_reason=length; Pi refuses to persist
 * it, the context stays above the threshold (196,608), and every agent_end re-triggers the same
 * ~16-minute doomed generation - 8 such calls in one 3-hour window, ~2 hours of pure decode.
 *
 * Behaviour:
 *   session_before_compact -> decide with logic.ts: LLM only while the previous summary fits the
 *   growth budget and no compaction has failed; otherwise return an extractive compaction
 *   (extract.ts: rebuilt from the session branch, no LLM, own size budget, omissions announced).

 *   session_compact_failed -> count the failure (this is the finite retry budget Pi itself lacks).
 *   session_compact -> reset the counter.
 *   message_end -> record every stopReason=length turn in the audit file.
 *
 * Audit: ~/strata-an/maxtokens-events.jsonl
 * Knobs: PI_COMPACTION_SUMMARY_CHARS (override the extractive size), PI_COMPACTION_RETRY_BUDGET, PI_COMPACTION_THINKING_TOKENS (override the level budget),
 *        PI_COMPACTION_GUARD=0 disables the policy (recording keeps running).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decide, thinkingBudget } from "./logic.ts";
import { blockText, extractiveSummary, oneLine, summaryCharsFor } from "./extract.ts";

const AUDIT = process.env.PI_COMPACTION_AUDIT || path.join(os.homedir(), "strata-an", "maxtokens-events.jsonl");
const GUARD_ON = process.env.PI_COMPACTION_GUARD !== "0";
const RETRY_BUDGET = Number(process.env.PI_COMPACTION_RETRY_BUDGET ?? 1);

type State = { session: string; failures: number; extractive: number; llm: number };
const state = new Map<string, State>();

function log(kind: string, data: Record<string, unknown>): void {
	try {
		fs.mkdirSync(path.dirname(AUDIT), { recursive: true });
		fs.appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), kind, ...data })}\n`);
	} catch {
		/* audit never breaks a session */
	}
}

/** pi's estimate of what stays verbatim after the cut, so the summary is sized around it. */
function retainedTokens(entries: any[], firstKeptEntryId: string): number {
	const at = entries.findIndex((e) => e?.id === firstKeptEntryId);
	return at < 0 ? 0 : Math.ceil(chars(entries.slice(at).map((e) => e?.message).filter(Boolean)) / 4);
}

/** If extraction ever throws, the user's latest words and the way back still get through. */
function lastResort(prep: any, sessionFile: string | undefined, error: unknown): string {
	const users = [...(prep?.messagesToSummarize ?? []), ...(prep?.turnPrefixMessages ?? [])]
		.filter((m: any) => m?.role === "user").slice(-4).map((m: any) => oneLine(blockText(m.content), 3000));
	return [
		"## Read this first",
		`Summary extraction failed (${oneLine(String(error), 200)}). Almost nothing was carried over: do not guess.`,
		sessionFile ? `Recover requirements and progress from the session file ${sessionFile}, or ask.` : "Ask the user for the current requirements.",
		"## Latest user messages being removed",
		...users,
	].join("\n\n");
}

function chars(messages: any[]): number {
	let n = 0;
	for (const m of messages) {
		const c = m?.content;
		// A user `!` command is sent to the model too, unless it was excluded with `!!`.
		if (m?.role === "bashExecution" && !m.excludeFromContext) n += String(m.command ?? "").length + String(m.output ?? "").length;
		if (typeof c === "string") n += c.length;
		else if (Array.isArray(c)) {
			for (const b of c) {
				n += (b?.text || b?.thinking || "").length;
				if (b?.arguments || b?.input) n += JSON.stringify(b.arguments ?? b.input).length;
			}
		}
	}
	return n;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_e, ctx) => {
		const key = ctx.sessionManager.getSessionId();
		if (!state.has(key)) state.set(key, { session: key, failures: 0, extractive: 0, llm: 0 });
	});

	pi.on("session_before_compact", (event, ctx) => {
		const prep: any = (event as any).preparation;
		const st = state.get(ctx.sessionManager.getSessionId());
		const model: any = ctx.model;
		const maxTokens = model?.maxTokens ?? 0;
		const budgetEnv = process.env.PI_COMPACTION_THINKING_TOKENS;
		const budgets = budgetEnv ? { medium: Number(budgetEnv) } : undefined;
		const prevChars = (prep?.previousSummary || "").length;
		const newChars = chars(prep?.messagesToSummarize || []) + chars(prep?.turnPrefixMessages || []);
		const d = decide({
			maxTokens,
			thinkingLevel: (ctx as any).thinkingLevel,
			thinkingBudgets: budgets,
			prevSummaryChars: prevChars,
			newContentChars: newChars,
			failures: st?.failures ?? 0,
			retryBudget: RETRY_BUDGET,
		});
		const common = {
			compact_reason: (event as any).reason,
			maxTokens,
			thinkingBudget: thinkingBudget((ctx as any).thinkingLevel, budgets),
			...d,
		};
		if (d.action === "llm") {
			if (st) st.llm += 1;
			log("compact_llm_allowed", common);
			return undefined; // let Pi run its normal summarization
		}
		if (!GUARD_ON) {
			log("compact_extractive_skipped_guard_off", common);
			return undefined;
		}
		const entries: any[] = (event as any).branchEntries ?? [];
		const sessionFile = ctx.sessionManager.getSessionFile();
		const override = Number(process.env.PI_COMPACTION_SUMMARY_CHARS);
		let built: ReturnType<typeof extractiveSummary> | undefined;
		let summary: string;
		try {
			const capChars = override > 0 ? override : summaryCharsFor({
				contextWindow: model?.contextWindow,
				reserveTokens: prep?.settings?.reserveTokens,
				keepRecentTokens: prep?.settings?.keepRecentTokens,
				retainedTokens: retainedTokens(entries, prep.firstKeptEntryId),
			});
			built = extractiveSummary({
				previousSummary: prep?.previousSummary,
				messagesToSummarize: prep?.messagesToSummarize || [],
				turnPrefixMessages: prep?.turnPrefixMessages,
				branchEntries: entries,
				firstKeptEntryId: prep.firstKeptEntryId,
				fileOps: prep?.fileOps,
				maxChars: capChars,
				sessionFile,
				cwd: ctx.cwd,
			});
			summary = built.summary;
		} catch (error) {
			log("compact_extract_error", { errorMessage: String(error) });
			summary = lastResort(prep, sessionFile, error);
		}
		if (st) st.extractive += 1;
		log("compact_extractive", { ...common, summary_chars: summary.length, dropped_chars: built?.droppedChars, sections: built?.stats });
		if ((ctx as any).hasUI) (ctx as any).ui?.notify?.(`compaction-guard: ${d.reason} - extractive summary used (no LLM call, 0 wasted tokens)`, "info");
		return {
			compaction: {
				summary,
				firstKeptEntryId: prep.firstKeptEntryId,
				tokensBefore: prep.tokensBefore,
				details: built?.details,
			},
		};
	});

	pi.on("session_compact_failed", (event, ctx) => {
		const ev: any = event as any;
		const st = state.get(ctx.sessionManager.getSessionId());
		if (st && !ev.aborted) st.failures += 1;
		log("compact_failed", { reason: ev.reason, aborted: ev.aborted, errorMessage: ev.errorMessage, failures: st?.failures });
	});

	pi.on("session_compact", (_event, ctx) => {
		const st = state.get(ctx.sessionManager.getSessionId());
		if (st) st.failures = 0;
		log("compact_ok", { session: ctx.sessionManager.getSessionId() });
	});

	pi.on("message_end", (event, ctx) => {
		const msg: any = (event as any).message;
		if (msg?.role !== "assistant") return;
		if (msg.stopReason === "length") {
			log("length_stop", {
				session: ctx.sessionManager.getSessionId(),
				output: msg.usage?.output,
				input: msg.usage?.input,
				cacheRead: msg.usage?.cacheRead,
				maxTokens: (ctx as any).model?.maxTokens,
			});
		}
	});

	pi.on("session_shutdown", (_e, ctx) => {
		const st = state.get(ctx.sessionManager.getSessionId());
		if (st) log("session_end", { ...st });
	});
}
