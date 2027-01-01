// decision-latch: the state of every question, calculated from the session's saved entries. No I/O.

export const TYPE = "decision-latch";

/** Tools that cannot change anything. Everything else, also tools unknown here, is held. */
const SERENA = ["find_symbol", "find_referencing_symbols", "find_implementations", "get_symbols_overview", "get_diagnostics_for_file", "search_for_pattern", "read_memory", "list_memories"];
export const READ_ONLY = new Set(["read", "grep", "find", "ls", "tool_search", "ask_user_question", ...SERENA.map((t) => `mcp__serena__${t}`)]);
/** A run without the user may also look things up. */
export const UNATTENDED = new Set([...READ_ONLY, "web_search", "web_fetch"]);

/** What became of one question. Only "confirmed" releases it. */
export type Outcome = "confirmed" | "cancelled" | "never shown" | "needs information" | "delegated" | "undecided" | "no local terminal";
/** Added to the result of ask_user_question. `settles` holds the keys of earlier questions the user linked to this answer,
 *  `settledBy` the answer for each of them; `settlesWith` is the older form, one text for all. */
export type Recorded = { decisions: { outcome: Outcome; answer?: string }[]; settles?: string[]; settlesWith?: string; settledBy?: Record<string, string> };
/** A session entry written by this extension. */
export type Op =
	| { op: "start"; session: string }
	| { op: "carry"; key: string; question: string; options?: string[] }
	| { op: "answer" | "revoke" | "withdraw" | "delegate"; key: string; answer?: string };

export type Decision = {
	key: string;
	question: string;
	options: string[];
	/** Shown to the user, because different questions can have the same wording. */
	header?: string;
	asked?: string;
	state: string;
	open: boolean;
	answer?: string;
	/** Position of the entry that confirmed it; the same for an answer that was revoked. */
	confirmedAt?: number;
	revokedAnswer?: string;
	revokedAt?: number;
	/** The answer was given on the current path, so the model can see it. False after /tree went back before it. */
	visible: boolean;
	/** The user asked Pi to propose a choice before confirming one. */
	delegated?: boolean;
};
type Work = Decision & { onBranch: boolean; here: boolean; any: boolean; closed: boolean };

/** A key names one question in one tool call. It never depends on the wording or on an id the model chose. */
export const keyOf = (entryId: string, call: number, question: number) => `${entryId}/${call}/${question}`;
export const sameWording = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, " ") === b.trim().toLowerCase().replace(/\s+/g, " ");
/** Words that can mean "not decided" or "you choose". They never decide anything: the user is asked what was meant.
 *  So a word too many costs one key press, and a word missing here lets an unclear option pass as an answer. */
const OPEN = /\b(not sure|unsure|uncertain|unclear|undecided|unknown|don'?t (know|mind)|do not know|no idea|no opinion|maybe|perhaps|possibly|depends|tbd|n\/a|to be (decided|determined|discussed|defined)|think (about|it)|discuss|talk (to|about|with|it)|speak (to|with)|check (with|first)|(need to|must|have to|let me|i'?ll|i will) (ask|check|look|think|see)|ask (me|my|the|us|again|someone|pi)|explain|clarify|elaborate|more (info|information|details?|context|time|research)|tell me|show me|examples?|compare|trade-?offs?|pros and cons|not (yet|now|decided|relevant)|later|defer|postpone|skip|come back|open question|none of (these|them|the above)|something else)\b|^(others?|neither|wait|pending)[.!]*$|\bfirst[.!]*$|\?$/i;
const DELEGATES = /\b(you|pi|the (agent|assistant|model|ai)|claude)\b.{0,24}\b(decides?|chooses?|picks?|recommends?|thinks?|suggests?|prefers?|judges?|likes?|wants?|says?|knows?)\b|\b(let|leave|trust)\b.{0,12}\b(you|pi|it to you)\b|\byour (choice|call|decision|recommendation|judge?ment|pick|preference|default)\b|\bup to you\b|\b(whatever|whichever|any of them|either (one|way|is fine)|no preference|surprise me|best judge?ment|recommended (one|option|choice)|(your|a sensible) default)\b|\bdon'?t care\b/i;
const LONG = 9; // words; a longer option describes a choice
/** What an option or a typed text may mean besides a decision. */
export function unclear(text: string): "open" | "delegates" | undefined {
	const t = text.replace(/\([^)]*\)/g, " ").replace(/[\u2018\u2019]/g, "'").trim(), words = t.split(/\s+/).length;
	if (words > LONG) return undefined;
	return DELEGATES.test(t) ? "delegates" : OPEN.test(t) || !/[\p{L}\p{N}]/u.test(t) ? "open" : undefined;
}
const names = (options: any): string[] => (Array.isArray(options) ? options.map((o) => String(o?.label ?? "")).filter(Boolean) : []);

/** Outcome per question of a finished call. Whatever is unclear counts as not shown. */
export function outcomes(questions: any[], result: { isError?: boolean; details?: any }): { outcome: Outcome; answer?: string; typed?: boolean; unclear?: "open" | "delegates" }[] {
	const a = result.details?.answers, cancelled = result.details?.cancelled;
	const readable = !result.isError && Array.isArray(a) && typeof cancelled === "boolean" && a.length <= questions.length;
	return questions.map((_, i) => {
		if (!readable || i > a.length || (i === a.length && !cancelled)) return { outcome: "never shown" };
		if (i === a.length) return { outcome: "cancelled" };
		const custom = typeof a[i]?.custom === "string" ? a[i].custom.trim() : "";
		const picked = Array.isArray(a[i]?.selected) ? a[i].selected.map(String) : [];
		if (custom) return { outcome: "undecided", answer: [...picked, custom].join("; "), typed: true };
		const odd = picked.map(unclear).filter(Boolean);
		if (odd.length) return { outcome: "undecided", answer: picked.join(", "), unclear: odd.includes("delegates") ? "delegates" : "open" };
		return picked.length ? { outcome: "confirmed", answer: picked.join(", ") } : { outcome: "never shown" };
	});
}

/** all: every entry of the session file, in order. branch: the entries on the current path. */
export function decisions(all: any[], branch: any[]): Decision[] {
	const on = new Set(branch.map((e) => e.id)), byKey = new Map<string, Work>(), calls = new Map<string, { keys: string[]; questions: any[] }>();
	const started = all.findIndex((e) => e.type === "custom" && e.customType === TYPE && e.data?.op === "start");
	const get = (key: string, question = "(unreadable question)", options: string[] = []): Work => {
		let d = byKey.get(key);
		if (!d) byKey.set(key, (d = { key, question, options, state: "asked, no answer recorded", open: true, visible: false, onBranch: false, here: false, any: false, closed: false }));
		return d;
	};
	const confirm = (d: Work, at: number, here: boolean, answer?: string) => { d.any = true; d.here ||= here; d.visible = here; d.state = d.delegated ? "confirmed, after you asked Pi to propose" : "confirmed"; d.answer = answer; d.confirmedAt = at; };
	all.forEach((e, at) => {
		if (e.type === "custom" && e.customType === TYPE) {
			const op = e.data as Op;
			if (op.op === "start") return;
			const d = get(op.key, (op as any).question, (op as any).options);
			if (op.op === "carry") { d.onBranch = true; d.state = "carried over from the earlier session"; }
			if (op.op === "withdraw") { d.closed = true; d.state = "withdrawn"; }
			if (op.op === "delegate") { d.delegated = true; d.state = "you asked Pi to propose a choice"; }
			if (op.op === "answer") { d.closed = true; confirm(d, at, true, op.answer); d.visible = on.has(e.id); }
			if (op.op === "revoke") { d.revokedAnswer = d.answer ?? d.revokedAnswer; d.revokedAt = d.confirmedAt ?? d.revokedAt; Object.assign(d, { closed: false, onBranch: true, here: false, any: false, answer: undefined, confirmedAt: undefined, delegated: undefined, state: "answer revoked" }); }
			return;
		}
		if (e.type !== "message") return;
		const m = e.message, here = on.has(e.id);
		// A reply that failed runs no tools, and the retry asks again.
		if (m.role === "assistant" && m.stopReason !== "error" && Array.isArray(m.content)) {
			m.content.filter((c: any) => c.type === "toolCall").forEach((c: any, n: number) => {
				if (c.name !== "ask_user_question") return;
				const listed = c.arguments?.questions, questions = Array.isArray(listed) && listed.length ? listed : [{}];
				const keys = questions.map((q: any, i: number) => {
					const d = get(keyOf(e.id, n, i), typeof q?.question === "string" ? q.question : undefined, names(q?.options));
					d.onBranch ||= here;
					if (typeof q?.header === "string") d.header = q.header;
					d.asked = e.timestamp;
					return d.key;
				});
				calls.set(c.id, { keys, questions });
			});
		}
		if (m.role === "toolResult" && m.toolName === "ask_user_question") {
			const call = calls.get(m.toolCallId);
			if (!call) return;
			const rec = m.details as Partial<Recorded> | undefined;
			// Questions from before this extension was first loaded carry no record of it: a complete answer counts.
			const list = Array.isArray(rec?.decisions) ? rec.decisions : at < started ? outcomes(call.questions, m).map((o) => (o.typed ? { ...o, outcome: "confirmed" as const } : o)) : [];
			call.keys.forEach((k, i) => {
				const d = get(k), o = list[i];
				if (o?.outcome === "confirmed") confirm(d, at, here, o.answer);
				else if (!d.any) { d.delegated = o?.outcome === "delegated" || undefined; d.state = d.delegated ? "you asked Pi to propose a choice" : (o?.outcome ?? "asked, no answer recorded"); d.answer = undefined; }
			});
			for (const k of Array.isArray(rec?.settles) ? rec.settles : []) if (byKey.has(k)) confirm(get(k), at, here, rec?.settledBy?.[k] ?? rec?.settlesWith);
		}
	});
	return [...byKey.values()].map(({ onBranch, here, any, closed, ...d }) => ({ ...d, open: !closed && (onBranch ? !here : !any) }));
}

export const openOnes = (all: any[], branch: any[]) => decisions(all, branch).filter((d) => d.open);

/** Every key of the reply that contains this tool call starts with this. */
export const replyOf = (all: any[], toolCallId: string) => `${all.findLast((e) => e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content) && e.message.content.some((c: any) => c.type === "toolCall" && c.id === toolCallId))?.id}/`;

/** The path from the first entry to the last one written, for a session file that is not loaded. */
export function lastBranch(all: any[]): any[] {
	const byId = new Map(all.map((e) => [e.id, e])), out: any[] = [], seen = new Set();
	for (let e = all.at(-1); e && !seen.has(e.id); e = byId.get(e.parentId)) { seen.add(e.id); out.unshift(e); }
	return out;
}
export const parseSession = (text: string) => text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((e) => e.type !== "session");
export const hasStart = (all: any[], session?: string) => all.some((e) => e.type === "custom" && e.customType === TYPE && e.data?.op === "start" && (session === undefined || e.data.session === session));

/** What was done since an answer was given. Deliberately broad: shell commands and subagents are only counted. */
export function changesSince(all: any[], at: number): { files: string[]; commands: number; subagents: number } {
	const files = new Set<string>(); let commands = 0, subagents = 0;
	for (const e of all.slice(at + 1)) if (e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content)) for (const c of e.message.content) {
		if (c.type !== "toolCall") continue;
		if ((c.name === "edit" || c.name === "write") && typeof c.arguments?.path === "string") files.add(c.arguments.path);
		if (c.name === "bash") commands++;
		if (c.name === "subagent") subagents++;
	}
	return { files: [...files], commands, subagents };
}
export const describeChanges = (c: ReturnType<typeof changesSince>) => `${c.files.length ? `files edited: ${c.files.join(", ")}` : "no files edited with the edit tools"}; ${c.commands} shell commands and ${c.subagents} subagent runs, whose changes are not known`;

export const short = (s: string, n = 160) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
export const list = (ds: Decision[]) => ds.map((d) => `- "${short(d.question)}" (${d.state})`).join("\n");
/** One line that tells questions with the same wording apart. */
export const describe = (d: Decision) => {
	const t = d.asked ? new Date(d.asked) : undefined, time = t && !Number.isNaN(t.getTime()) ? `asked ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}` : "";
	const about = [d.header ? `[${short(d.header, 30)}]` : "", short(d.question)].filter(Boolean).join(" ");
	const more = [time, d.options.length ? `options: ${short(d.options.join(" / "), 80)}` : ""].filter(Boolean).join("; ");
	return more ? `${about} (${more})` : about;
};
/** A clear stop: stop, halt, abort or cancel, alone or with "please", "now", "everything", "all work". */
export const isStop = (text: string) => /^\s*\/?(please,? )?(stop|halt|abort|cancel)(,? (please|now|everything|all( the)? work))*[.!]*\s*$/i.test(text);
const STOPPISH = /^\W*(please,? )?(sto+p+|halt|abort|cancel|pause|wait|hold (on|off|it)|(don'?t|do not) (continue|go|start|run|do|change|resume|proceed))\b/i;
/** Sounds like a stop, but is not one of the clear words. */
export const soundsLikeStop = (text: string) => STOPPISH.test(text.replace(/[\u2018\u2019]/g, "'")) || (text.trim().split(/\s+/).length <= 8 && /\b(stop\w*|halt|abort|cancel|pause|wait|hold (on|off))\b/i.test(text));
/** After a stop: may this message start the work again? Only "continue" or an ordinary request does. */
export function resumes(text: string): boolean {
	const t = text.trim();
	if (/^(please,? )?(continue|go on|go ahead|carry on|resume|proceed)\b/i.test(t) && !/\b(stop|halt|abort|not|don'?t)\b/i.test(t)) return true;
	if (soundsLikeStop(t)) return false;
	return t.split(/\s+/).length > 3 || !(/^\W*$/.test(t) || /^\W*(ok(ay)?|k|no+|nope|yes|yeah|yep|h+m+|huh|what|why|how|well|thanks?( you)?|sorry|oh|u+h+|fine|good|enough|never ?mind|not (yet|now)|later)\b[\w\s]{0,12}\W*$/i.test(t));
}
