/**
 * compaction-guard: pure, testable policy for bounded compaction recovery.
 *
 * Root cause this bounds (measured, see ~/strata-an/MAXTOKENS-ROOTCAUSE-20261114.md):
 *   answer_room = model.maxTokens - thinkingBudget(thinkingLevel)
 *   the UPDATE summarization prompt demands a summary that PRESERVES the whole previous summary,
 *   so the required output grows with every compaction. Once required > answer_room the call
 *   always ends with finish_reason=length, Pi refuses to persist it, the context stays above the
 *   threshold, and every agent_end re-triggers the same doomed ~16-minute generation.
 *
 * Policy (finite, no silent truncation):
 *   1. Ask the LLM only while the previous summary fits the growth budget.
 *   2. After ANY compaction failure, never ask the same doomed call again: use the extractive
 *      summary (deterministic, no LLM, no token cap) for the next attempt.
 *   3. The extractive summary (extract.ts) has its own budget, unrelated to the answer room: it
 *      calls no model. summaryBudgetChars() below only limits the LLM path.
 */

/** Measured on this model+content: 2.6 chars per output token (measured 2.42-3.20, conservative). */
export const CHARS_PER_OUTPUT_TOKEN = 2.6;
/** Measured growth: a 12,000-char previous summary produced 16,536 chars (1.38x); take 1.45. */
export const SUMMARY_GROWTH = 1.45;
/** Pi's built-in thinking budgets (pi-ai simple-options.js DEFAULT_THINKING_BUDGETS). */
export const THINKING_BUDGETS: Record<string, number> = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };
/** Fraction of the answer room a preserved summary may occupy. */
export const SUMMARY_ROOM_FACTOR = 0.75;
/** Consecutive failures allowed before the extractive path becomes mandatory. */
export const DEFAULT_RETRY_BUDGET = 1;

export function thinkingBudget(level: string | undefined, custom?: Record<string, number>): number {
	const table = { ...THINKING_BUDGETS, ...(custom || {}) };
	// Pi only sends a reasoning level when the model reasons and the level is not "off";
	// no level means no reasoning budget, so the whole max_tokens is answer room.
	if (!level || level === "off" || level === "none") return 0;
	const lvl = level === "xhigh" || level === "max" ? "high" : level;
	return table[lvl] ?? table.medium;
}

/** Tokens the answer may use: the same accounting the engine applies (budget + answer <= max_tokens). */
export function answerRoom(maxTokens: number, budget: number): number {
	return Math.max(0, maxTokens - Math.min(budget, Math.max(0, maxTokens - 1024)));
}

/** Budget of previous-summary characters that still leaves room for one LLM summarization. */
export function summaryBudgetChars(maxTokens: number, budget: number): number {
	return Math.floor(answerRoom(maxTokens, budget) * CHARS_PER_OUTPUT_TOKEN * SUMMARY_ROOM_FACTOR);
}

export function requiredOutputTokens(prevSummaryChars: number, newContentChars: number): number {
	return Math.ceil((prevSummaryChars * SUMMARY_GROWTH + newContentChars * 0.25) / CHARS_PER_OUTPUT_TOKEN);
}

export type Decision = {
	action: "llm" | "extractive";
	reason: string;
	answerRoom: number;
	requiredTokens: number;
	summaryBudgetChars: number;
	prevSummaryChars: number;
	newContentChars: number;
	failures: number;
	retryBudget: number;
};

export function decide(opts: {
	maxTokens: number;
	thinkingLevel?: string;
	thinkingBudgets?: Record<string, number>;
	prevSummaryChars: number;
	newContentChars: number;
	failures: number;
	retryBudget?: number;
	forceExtractive?: boolean;
}): Decision {
	const budget = thinkingBudget(opts.thinkingLevel, opts.thinkingBudgets);
	const room = answerRoom(opts.maxTokens, budget);
	const need = requiredOutputTokens(opts.prevSummaryChars, opts.newContentChars);
	const cap = summaryBudgetChars(opts.maxTokens, budget);
	const retryBudget = opts.retryBudget ?? DEFAULT_RETRY_BUDGET;
	const base = {
		answerRoom: room,
		requiredTokens: need,
		summaryBudgetChars: cap,
		prevSummaryChars: opts.prevSummaryChars,
		newContentChars: opts.newContentChars,
		failures: opts.failures,
		retryBudget,
	};
	if (opts.forceExtractive) return { ...base, action: "extractive", reason: "forced by configuration" };
	if (opts.failures >= retryBudget) {
		return { ...base, action: "extractive", reason: `${opts.failures} consecutive compaction failures (budget ${retryBudget}): the LLM call is doomed to finish=length` };
	}
	if (opts.prevSummaryChars > cap) {
		return { ...base, action: "extractive", reason: `previous summary ${opts.prevSummaryChars} chars exceeds the growth budget ${cap} chars (room ${room} tokens)` };
	}
	if (need > room) {
		return { ...base, action: "extractive", reason: `required ${need} tokens exceeds the answer room ${room} tokens` };
	}
	return { ...base, action: "llm", reason: `required ${need} tokens fits the answer room ${room} tokens` };
}
