/** Pure detection logic for loop-guard (no Pi imports). Everything is in memory and bounded. */
import { createHash } from "node:crypto";

export interface RepeatConfig { windowChars: number; dupRatio: number; memory: number }
export interface ToolConfig {
	noteIdentical: number; blockIdentical: number; stopIdentical: number; pollingFactor: number;
	noteEditFailures: number; noteSameFailure: number; stopSameFailure: number;
}
export interface Config {
	stream: RepeatConfig; toolArgs: RepeatConfig; tools: ToolConfig;
	forcedClose: { note: number; stop: number };
	budget: { checkpointOutputTokens: number; maxOutputTokens: number; maxTurns: number; graceOutputTokens: number; graceTurns: number };
	generationMaxMinutes: number; maxRecoveries: number; recoveryWindowMinutes: number; recoveryRefillTurns: number; recoveryEffort: string;
}

/** Merge a user file over the defaults; a value of the wrong type is ignored and reported. */
export function mergeConfig(base: any, over: any, at = "", bad: string[] = []): any {
	const out: any = { ...base };
	for (const [k, v] of Object.entries(over ?? {})) {
		const b = base[k];
		if (b === undefined) bad.push(`${at}${k} (unknown)`);
		else if (typeof b === "object" && v && typeof v === "object") out[k] = mergeConfig(b, v, `${at}${k}.`, bad);
		else if (typeof v === typeof b && (typeof v !== "number" || (Number.isFinite(v) && v >= 0))) out[k] = v;
		else bad.push(`${at}${k}`);
	}
	return out;
}

/**
 * Degenerate-repetition detector. The stream is cut into sentence/line segments; a segment whose
 * letters and digits were already seen counts as duplicate. Trips when duplicates make up at least
 * dupRatio of the last windowChars characters. Only 32-bit hashes of segments are retained.
 */
export class RepetitionDetector {
	private cfg: RepeatConfig;
	private seen = new Map<number, true>();
	private win: [number, boolean][] = [];
	private head = 0;
	private total = 0;
	private dup = 0;
	private carry = "";
	constructor(cfg: RepeatConfig) { this.cfg = cfg; }

	push(delta: string): boolean {
		if (this.cfg.windowChars <= 0) return false;
		const s = this.carry + delta;
		let start = 0;
		let hit = false;
		for (let i = 0; i < s.length; i++) {
			const c = s[i];
			if (c === "\n" || c === "." || c === "!" || c === "?" || c === ";" || i - start >= 200) {
				hit = this.segment(s.slice(start, i + 1)) || hit;
				start = i + 1;
			}
		}
		this.carry = s.slice(start);
		return hit;
	}

	private segment(raw: string): boolean {
		const norm = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
		if (!norm) return false;
		let h = 0x811c9dc5;
		for (let i = 0; i < norm.length; i++) h = Math.imul(h ^ norm.charCodeAt(i), 0x01000193);
		const isDup = this.seen.delete(h);
		this.seen.set(h, true);
		if (this.seen.size > this.cfg.memory) this.seen.delete(this.seen.keys().next().value as number);
		this.win.push([raw.length, isDup]);
		this.total += raw.length;
		if (isDup) this.dup += raw.length;
		while (this.total - this.win[this.head][0] >= this.cfg.windowChars) {
			const [n, d] = this.win[this.head++];
			this.total -= n;
			if (d) this.dup -= n;
		}
		if (this.head > 4096) { this.win = this.win.slice(this.head); this.head = 0; }
		return this.total >= this.cfg.windowChars && this.dup / this.total >= this.cfg.dupRatio;
	}
}

/** Marker emitted by some compatible providers when a reasoning budget is exhausted. */
export const FORCED_CLOSE = "I have thought about this long enough";

const sha = (s: string) => createHash("sha1").update(s).digest("base64");
const canonical = (v: unknown): string =>
	Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
	: v && typeof v === "object"
		? `{${Object.keys(v as object).sort().map((k) => `${k}:${canonical((v as any)[k])}`).join(",")}}`
		: JSON.stringify(v) ?? "";

/** Remove only what differs between two identical runs: clock times, durations, addresses. */
export function normalizeOutput(text: string): string {
	return text
		.replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:?\d\d)?/g, "<time>")
		.replace(/\b\d\d:\d\d:\d\d(\.\d+)?\b/g, "<time>")
		.replace(/\b\d+(\.\d+)?\s?(ns|µs|us|ms|s|seconds?)\b/g, "<dur>")
		.replace(/0x[0-9a-f]+/gi, "<addr>");
}

interface Seen { result: string; epoch: number; n: number; blocked: number; failed: boolean }
export interface Verdict { block?: string; stop?: string }
export interface Outcome { note?: string; stop?: string }

const ADVICE =
	"Do not repeat it. Re-read the primary evidence, name the assumption you have not verified, and try a different, smaller step; if none is left, stop and report the blocker.";

/**
 * Equivalent tool calls with equivalent results. The epoch advances when something plausibly
 * changed (a successful edit/write, or a shell command not seen before), which forgives repeats.
 */
export class ToolTracker {
	private cfg: ToolConfig;
	private epoch = 0;
	private calls = new Map<string, Seen>();
	private failures = new Map<string, { result: string; n: number }>();
	private editFails = new Map<string, number>();
	constructor(cfg: ToolConfig) { this.cfg = cfg; }

	private factor(tool: string, input: any): number {
		return tool === "bash" && /\b(sleep|wait|watch|tail|until)\b/.test(String(input?.command ?? "")) ? this.cfg.pollingFactor : 1;
	}

	/** After compaction the model no longer holds earlier results, so re-reading is legitimate. */
	forgetSuccesses(): void {
		for (const [k, v] of this.calls) if (!v.failed) this.calls.delete(k);
	}

	before(tool: string, input: unknown): Verdict {
		const rec = this.calls.get(sha(tool + canonical(input)));
		if (!rec || rec.epoch !== this.epoch) return {};
		const f = this.factor(tool, input);
		// A failed edit is deterministic; a failed command may be flaky, so it gets more tries.
		const limit = rec.failed ? (tool === "edit" ? 1 : 3) : this.cfg.blockIdentical * f - 1;
		if (rec.n < limit) return {};
		rec.blocked++;
		const what = `This exact ${tool} call already ${rec.failed ? "failed" : "returned the same result"} ${rec.n} time(s) with nothing changed in between.`;
		const verdict: Verdict = { block: `loop-guard: blocked. ${what} ${ADVICE}` };
		if (rec.n + rec.blocked >= this.cfg.stopIdentical * f) verdict.stop = `the same ${tool} call was attempted ${rec.n + rec.blocked} times`;
		return verdict;
	}

	after(tool: string, input: any, isError: boolean, text: string): Outcome {
		const key = sha(tool + canonical(input));
		const result = sha(normalizeOutput(text));
		let rec = this.calls.get(key);
		if (!isError && (tool === "edit" || tool === "write" || (tool === "bash" && !rec))) this.epoch++;
		rec = rec && rec.result === result && rec.epoch === this.epoch
			? { ...rec, n: rec.n + 1 }
			: { result, epoch: this.epoch, n: 1, blocked: 0, failed: isError };
		this.calls.delete(key);
		this.calls.set(key, rec);
		if (this.calls.size > 500) this.calls.delete(this.calls.keys().next().value as string);

		const out: Outcome = {};
		if (tool === "edit") {
			const path = String(input?.path ?? "");
			const n = isError ? (this.editFails.get(path) ?? 0) + 1 : 0;
			this.editFails.set(path, n);
			if (n >= this.cfg.noteEditFailures) out.note = `loop-guard: ${n} edits of this file failed in a row. Read the target lines now and copy the old text exactly.`;
		}
		if (tool === "bash") {
			if (!isError) this.failures.delete(key);
			else {
				const prev = this.failures.get(key);
				const n = prev?.result === result ? prev.n + 1 : 1;
				this.failures.set(key, { result, n });
				if (n >= this.cfg.noteSameFailure) out.note = `loop-guard: this command has now failed ${n} times with the same output, including across your changes. They are not affecting the failure. ${ADVICE}`;
				if (n >= this.cfg.stopSameFailure) out.stop = `the same command failed identically ${n} times`;
			}
		}
		if (!out.note && !isError && rec.n >= this.cfg.noteIdentical * this.factor(tool, input))
			out.note = `loop-guard: identical call, identical result ${rec.n} times. Use the result you have.`;
		return out;
	}
}
