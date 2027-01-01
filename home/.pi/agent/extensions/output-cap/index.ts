/**
 * output-cap - clamp the max output tokens of ordinary coding-agent requests, with the
 * compaction/branch-summary calls and non-Pi traffic exempt by construction.
 *
 * Measured reason for 8192 (not 4096): across 3,162 real assistant turns on this machine the
 * output-token distribution is median 516, p95 2,996, p98 5,120, p99 6,970, max 25,122.
 *   cap 8192 affects 0.7% of turns;  cap 4096 affects 3.0% (it would cut real file writes).
 *
 * Why the cap is recoverable (verified, not assumed):
 *   - Strata never emits an unclosed tool call: at a length stop the answer carries text and
 *     tool_calls=null (probe: max_tokens 48 -> finish=length, tool_calls null). So a cap cannot
 *     produce a malformed tool call; the truncation is visible as stopReason=length.
 *   - Pi's recovery path is `isRecoverableLength(message, model.maxTokens)`: a length stop is
 *     recoverable only when output < model.maxTokens. Filling 32768 is NOT recoverable (the loop
 *     we measured); stopping under a clamped 8192 IS recoverable - one bounded compact-and-retry.
 *
 * Exemptions: Pi's summarization system prompt ("context summarization assistant") - compaction
 * and branch summaries need the full room. Benchmarks (agent_turn_bench.py, coding_suite.py,
 * speedtest*.py) talk to the server directly and never pass through Pi, so they are exempt here.
 *
 * Knobs: PI_AGENT_MAX_OUTPUT_TOKENS (default 8192, 0 disables), audit file below.
 *
 * Thinking-level floors (2026-12-12): max_tokens counts thinking too, and Strata closes thinking at
 * 3/4 of max_tokens ("answer_room"). Under a flat 8192 cap every level thought at most 6144 tokens,
 * so /thinking high and xhigh behaved the same (server log: "thinking limited to 6144 of max_tokens
 * 8192"). The cap is now raised by the request's own effort word:
 *   off / low -> CAP (8192);  high -> 16384 (thinking <= 12288);  xhigh/max -> 32768 (thinking <= 24576)
 * never above the model's maxTokens. Knobs: PI_AGENT_MAX_OUTPUT_TOKENS_HIGH, PI_AGENT_MAX_OUTPUT_TOKENS_XHIGH.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AUDIT = process.env.PI_COMPACTION_AUDIT || path.join(os.homedir(), "strata-an", "maxtokens-events.jsonl");
const CAP = Number(process.env.PI_AGENT_MAX_OUTPUT_TOKENS ?? 8192);
const KEYS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

/** Per-session escalation: a turn that fills the cap gets a bigger room on the next request,
 *  up to the model's own maxTokens. Bounded ladder, never a loop: 8192 -> 16384 -> 32768. */
const live = new Map<string, { cap: number }>();
function capFor(session: string, maxTokens: number): number {
	const s = live.get(session);
	return Math.min(maxTokens > 0 ? maxTokens : CAP, s?.cap ?? CAP);
}

const LEVEL_FLOOR: Record<string, number> = {
	high: Number(process.env.PI_AGENT_MAX_OUTPUT_TOKENS_HIGH ?? 16384),
	xhigh: Number(process.env.PI_AGENT_MAX_OUTPUT_TOKENS_XHIGH ?? 32768),
	max: Number(process.env.PI_AGENT_MAX_OUTPUT_TOKENS_XHIGH ?? 32768),
};

/** The effort word the request itself carries (chat_template_kwargs, OpenAI or Responses style). */
function effortOf(payload: any): string {
	const e = payload?.chat_template_kwargs?.reasoning_effort ?? payload?.reasoning_effort ?? payload?.reasoning?.effort;
	return typeof e === "string" ? e.trim().toLowerCase() : "";
}

/** The session cap, raised to the floor of the request's thinking level, never above maxTokens. */
function capForRequest(session: string, maxTokens: number, payload: any): number {
	const base = capFor(session, maxTokens);
	const floor = LEVEL_FLOOR[effortOf(payload)] ?? 0;
	const top = maxTokens > 0 ? maxTokens : Math.max(base, floor);
	return Math.min(top, Math.max(base, floor));
}

function log(kind: string, data: Record<string, unknown>): void {
	try {
		fs.mkdirSync(path.dirname(AUDIT), { recursive: true });
		fs.appendFileSync(AUDIT, `${JSON.stringify({ ts: new Date().toISOString(), kind, ...data })}\n`);
	} catch {
		/* auditing must never break a request */
	}
}

function systemText(payload: any): string {
	const msgs = Array.isArray(payload?.messages) ? payload.messages : [];
	return msgs.filter((m: any) => m?.role === "system")
		.map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		if (CAP <= 0) return undefined;
		const payload: any = (event as any).payload;
		if (!payload || typeof payload !== "object") return undefined;
		const summarization = /context summarization assistant/i.test(systemText(payload));
		const session = ctx.sessionManager?.getSessionId?.() ?? "";
		const cap = capForRequest(session, (ctx as any).model?.maxTokens ?? CAP, payload);
		const current = KEYS.map((k) => [k, payload[k]] as const).filter(([, v]) => typeof v === "number" && v > cap);
		if (summarization || current.length === 0) return undefined;
		const next: any = { ...payload };
		for (const [k, v] of current) {
			next[k] = cap;
			log("output_cap", {
				session,
				key: k,
				from: v,
				to: cap,
				model: payload.model,
				effort: effortOf(payload) || undefined,
				maxTokens: (ctx as any).model?.maxTokens,
			});
		}
		return next;
	});

	// Safety valve: a turn that filled the cap (a truncated file write) gets more room on the next
	// request, and the event is recorded so the owner can see it happen instead of inferring it.
	pi.on("message_end", (event, ctx) => {
		if (CAP <= 0) return;
		const msg: any = (event as any).message;
		if (msg?.role !== "assistant") return;
		const session = ctx.sessionManager?.getSessionId?.() ?? "";
		const out = msg?.usage?.output ?? 0;
		const cap = capFor(session, (ctx as any).model?.maxTokens ?? CAP);
		if (msg.stopReason === "length" && out >= cap * 0.92) {
			const raised = Math.min((ctx as any).model?.maxTokens ?? CAP, cap * 2);
			live.set(session, { cap: raised });
			log("cap_pressure_raised", { session, output: out, from: cap, to: raised });
			if ((ctx as any).hasUI) (ctx as any).ui?.notify?.(`output-cap: a turn filled the ${cap}-token cap; next request allows ${raised}`, "info");
		} else if (out < cap * 0.5 && live.has(session) && cap !== CAP) {
			live.set(session, { cap: CAP });
			log("cap_pressure_relaxed", { session, output: out, from: cap, to: CAP });
		}
	});
}
