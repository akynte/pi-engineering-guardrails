/**
 * decision-latch - while a question to the user has no confirmed answer, Pi may only read.
 *
 * State is calculated from the session's own entries at every check (see logic.ts). Nothing is cached, so a
 * crash, compaction, /tree or resume cannot lose it. Written: a `decisions` field in the result of
 * ask_user_question, and small session entries for the start of a session, fork carry-over and /decisions.
 *
 * - Only a chosen option, or typed text the user marks as the decision, confirms. Closing a dialog never does.
 * - Only the local terminal confirms. The phone (remote-pi) sends messages, which never count as an answer.
 * - A new question is a separate decision. It settles an earlier one only when the user links them.
 * - An option or typed text that may mean "not decided" ("Later", "Skip") or "you choose" is asked back. The user says
 *   what was meant. Permission to choose is never assumed: Pi has to propose one choice, which the user confirms.
 * - Each earlier question is settled alone, with its own options shown.
 * - Runs outside the terminal (pi -p, or a program that drives Pi) may change things only when started as
 *   `pi --allow-changes -p "..."` or with PI_ALLOW_CHANGES=1. Pi takes a word right after the flag as its value,
 *   so -p must come between them. Subagents follow the request of the session that started them; a held session
 *   cannot start one. A subagent is recognized by its parent process, not only by its environment.
 * - /stop, or stop, halt, abort or cancel (also with "please", "now", "everything", "all work"), typed here or sent
 *   from the phone, ends the run and blocks every tool until the user writes "continue" or an ordinary request in the
 *   terminal. A message that sounds like a stop, or says nothing clear, does not resume. It outlasts /new, /resume and /reload.
 * - When a question opens and after a stop, commands of this Pi that still run are named. None of them is ended.
 * - While a question is open or work is stopped, a new session needs a confirmation in the terminal. The phone
 *   cannot give it.
 * - After /tree went back to before an answer, the answer stays valid and the model is told about it.
 *
 * It does not end background processes, cover other sessions, or notice a decision that was never asked about.
 * Other extensions ask through pi.events: "decision-latch:check" with { ctx }, which sets alive and held. They are
 * told "decision-latch:held" when a hold or a stop begins, so that they can pause what they do on their own.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { changesSince, type Decision, decisions, describe, describeChanges, hasStart, isStop, lastBranch, list, type Op, openOnes, outcomes, parseSession, READ_ONLY, type Outcome, replyOf, type Recorded, resumes, sameWording, short, soundsLikeStop, TYPE, unclear, UNATTENDED } from "./logic.ts";
import { describeRunning, running } from "./running.ts";

const MAX_REFUSALS = 3;
const MAX_SESSION_BYTES = 200 << 20;
// Only the compatibility suite and the trials create this file, in their disposable homes.
const RPC_ANSWERS = path.join(path.dirname(fileURLToPath(import.meta.url)), "allow-rpc-answers");
const MINE = "This is my decision", INFO = "I need more information first", NOT_YET = "Not decided yet";
const PROPOSE = "Pi proposes one choice, and I confirm it", WORDS = "This is my decision: these words are the answer, not permission to choose";
const PROPOSE_TEXT = "The user did not decide and gave no permission to choose. Name exactly one choice for this question, with the reason, and ask the question again with that choice as the first option. Only the user's answer counts";
const RUNNING_MS = 1500; // a stopped command needs a moment to end

const NEW_SESSION_MS = 30_000;
// Survives a new session and /reload, which load this file again in the same process.
const G: { stopped: boolean; parent?: string } = ((globalThis as any)[Symbol.for("decision-latch")] ??= { stopped: false, parent: process.env.PI_LATCH_PARENT });

export default function decisionLatch(pi: ExtensionAPI) {
	// Set by hand, PI_ESSENTIALS_SUBAGENT=1 is not enough: the Pi that started this process must have named itself.
	const nested = process.env.PI_ESSENTIALS_SUBAGENT === "1" && G.parent === String(process.ppid);
	process.env.PI_LATCH_PARENT = String(process.pid);
	if (!nested) process.env.PI_LATCH_ROOT = String(process.pid);
	pi.registerFlag("allow-changes", { description: "Let a run outside the terminal (-p, --mode rpc) change files and run commands", type: "boolean", default: false });

	let refusals = 0;
	let asking = 0;
	const notes = new Map<string, string>(); // one per compaction, so that the model's cache stays valid

	const write = (op: Op) => pi.appendEntry(TYPE, op);
	const readSession = (file: string) => {
		if (fs.statSync(file).size > MAX_SESSION_BYTES) throw new Error("the file is too large");
		return parseSession(fs.readFileSync(file, "utf8"));
	};
	/** Once per session: mark its start and take over what a forked session left open. */
	const prepare = (ctx: ExtensionContext) => {
		const sm = ctx.sessionManager, id = sm.getSessionId(), own = sm.getEntries();
		if (nested || hasStart(own, id)) return;
		const parent = sm.getHeader()?.parentSession;
		if (parent && parent !== sm.getSessionFile()) {
			try {
				const old = readSession(parent);
				if (hasStart(old)) {
					const have = new Set(decisions(own, sm.getBranch()).filter((d) => d.open).map((d) => d.key));
					for (const d of openOnes(old, lastBranch(old))) if (!have.has(d.key)) write({ op: "carry", key: d.key, question: d.question, options: d.options });
				}
			} catch (err) {
				if (hasStart(own)) write({ op: "carry", key: `unreadable/${id}`, question: `The earlier session could not be read (${short(String(err), 80)}). Were any questions still open in it?` });
			}
		}
		write({ op: "start", session: id });
	};
	const state = (ctx: ExtensionContext) => { prepare(ctx); return decisions(ctx.sessionManager.getEntries(), ctx.sessionManager.getBranch()); };
	const open = (ctx: ExtensionContext) => state(ctx).filter((d) => d.open);
	const show = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const n = open(ctx).length;
		ctx.ui.setStatus(TYPE, `${G.stopped ? "STOPPED, write \"continue\" to go on. " : ""}${n ? `HOLD: ${n} unanswered question${n > 1 ? "s" : ""} (/decisions)` : "no unanswered questions"}`);
	};
	const canConfirm = (ctx: ExtensionContext) => ctx.mode === "tui" || (ctx.mode === "rpc" && fs.existsSync(RPC_ANSWERS));
	const tell = (ctx: ExtensionContext, content: string, details?: unknown) => pi.sendMessage({ customType: TYPE, content, display: true, details }, { deliverAs: ctx.isIdle() ? "nextTurn" : "steer" });

	pi.events.on("decision-latch:check", (q: any) => {
		q.alive = true;
		if (q.ctx) q.held = G.stopped || (!nested && open(q.ctx).length > 0);
	});

	const holds = () => pi.events.emit("decision-latch:held", {});

	/** Name what this Pi started and what still runs. The same list is not repeated, except after a stop. */
	let shown = "";
	const nameRunning = (ctx: ExtensionContext, why: string, again = false) => {
		if (nested || !ctx.hasUI) return;
		try {
			const rs = running(process.pid).filter((r) => r.kind !== "command" || again), key = rs.map((r) => r.pid).join();
			if (rs.length && (again || key !== shown)) ctx.ui.notify(`${why} These commands of this Pi still run:\n${describeRunning(rs)}\nNone of them was ended. If one should end, use "kill" and its number in another terminal.`, "warning");
			shown = key;
		} catch (err) {
			ctx.ui.notify(`Commands that Pi started may still run; they could not be listed (${short(String(err), 80)}).`, "warning");
		}
	};

	/** The user chose or typed something that is not plainly a decision. Closing the dialog leaves the question open. */
	const review = async (ctx: ExtensionContext, text: string, typed: boolean, kind = unclear(text)): Promise<Outcome> => {
		const hint = kind === "delegates" ? "\nThis can mean that Pi should choose. Pi never chooses for you without your yes." : typed ? "" : "\nThis can also mean that you have not decided.";
		const mine = kind === "delegates" ? WORDS : MINE, rows = kind === "delegates" ? [PROPOSE, NOT_YET, INFO, mine] : typed && !kind ? [mine, INFO, NOT_YET, PROPOSE] : [NOT_YET, INFO, mine, PROPOSE];
		const pick = await ctx.ui.select(`${typed ? "You wrote" : "You chose"}: "${short(text, 300)}"${hint}`, rows, { signal: ctx.signal });
		return pick === mine ? "confirmed" : pick === INFO ? "needs information" : pick === PROPOSE ? "delegated" : "undecided";
	};

	const stopWork = (ctx: ExtensionContext) => {
		G.stopped = true;
		ctx.abort(); holds(); show(ctx);
		if (!ctx.hasUI) return;
		ctx.ui.notify("Stopped. No tool runs until you write \"continue\" or a new request in the terminal.", "info");
		setTimeout(() => { try { if (G.stopped) nameRunning(ctx, "Work is stopped.", true); } catch { /* the session was replaced */ } }, RUNNING_MS).unref();
	};

	/** Answers given on another path of this session: still valid, but no longer in the model's view. */
	const remind = (ctx: ExtensionContext) => {
		if (nested) return;
		const told = new Set(ctx.sessionManager.getBranch().flatMap((e: any) => (e.type === "custom_message" && e.customType === TYPE ? (e.details?.answers ?? []) : [])));
		const lost = state(ctx).filter((d) => !d.open && d.answer !== undefined && !d.visible && !told.has(`${d.key}=${d.answer}`));
		if (lost.length) tell(ctx, `The user went back to an earlier point of this session. These answers were given later and still apply:\n${lost.map((d) => `- "${short(d.question)}": ${d.answer}`).join("\n")}\nDo not ask them again or decide otherwise. Only the user changes them, with /decisions.`, { answers: lost.map((d) => `${d.key}=${d.answer}`) });
	};

	// The phone's "/new" arrives here like one typed in the terminal, so the terminal has to confirm it.
	pi.on("session_before_switch", async (event, ctx) => {
		if (event.reason !== "new" || nested) return;
		try {
			const n = open(ctx).length;
			if (!n && !G.stopped) return;
			const why = n ? `${n} question${n > 1 ? "s are" : " is"} still open` : "you stopped all work";
			if (!asking && canConfirm(ctx) && (await ctx.ui.confirm("Start a new session?", `In this session ${why}. A new session is not on hold${G.stopped ? ", but work stays stopped until you write a message" : ""}.`, { timeout: NEW_SESSION_MS }))) return;
			if (ctx.hasUI) ctx.ui.notify(`No new session was started, because ${why}. Confirm it in the terminal, or use /decisions.`, "warning");
		} catch (err) {
			if (ctx.hasUI) ctx.ui.notify(`No new session was started: the decision check failed (${short(String(err))}).`, "warning");
		}
		return { cancel: true };
	});

	pi.on("session_start", (event, ctx) => {
		refusals = 0; asking = 0; notes.clear();
		show(ctx);
		if (!ctx.hasUI || nested) return;
		if (G.stopped) ctx.ui.notify("Work is still stopped. Write a message in the terminal to continue.", "warning");
		remind(ctx);
		const now = open(ctx);
		if (now.length) ctx.ui.notify(`Changes are on hold. Unanswered:\n${list(now)}\nUse /decisions to answer or withdraw.`, "warning");
		if (event.reason !== "new" && (event.reason !== "startup" || ctx.sessionManager.getEntries().some((e) => e.type === "message"))) return;
		// A new session is not held, but what the previous one left open is shown.
		let file: string | undefined;
		try {
			const dir = ctx.sessionManager.getSessionDir(), self = ctx.sessionManager.getSessionFile();
			const newest = () => fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f)).filter((f) => f !== self).map((f) => ({ f, t: fs.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]?.f;
			file = event.previousSessionFile ?? newest();
			const old = file ? readSession(file) : [];
			const left = hasStart(old) ? openOnes(old, lastBranch(old)) : [];
			if (left.length) ctx.ui.notify(`Left open in the previous session (this session is not on hold):\n${list(left)}`, "warning");
		} catch (err) {
			if (file && fs.existsSync(file)) ctx.ui.notify(`The previous session could not be read (${short(String(err), 80)}). Questions may have been left open in it.`, "warning");
		}
	});
	pi.on("session_tree", (_e, ctx) => { remind(ctx); show(ctx); });
	pi.on("tool_execution_start", (event) => { if (event.toolName === "ask_user_question") asking++; });

	pi.on("tool_call", (event, ctx) => {
		let why: string | undefined;
		try {
			if (event.toolName === "ask_user_question") { holds(); nameRunning(ctx, "A question is open and changes are on hold."); }
			if (G.stopped) why = "The user stopped all work. Use no tools. Work goes on only when the user writes \"continue\" or a new request in the terminal.";
			else if (ctx.mode !== "tui" && !nested && !UNATTENDED.has(event.toolName) && !pi.getFlag("allow-changes") && process.env.PI_ALLOW_CHANGES !== "1")
				why = "This run was not started in the terminal's interface, and changes were not enabled when it was started (pi --allow-changes, or PI_ALLOW_CHANGES=1). Report what you found and what you would change.";
			else if (!READ_ONLY.has(event.toolName)) {
				const o = open(ctx);
				if (o.length) why = `Changes are on hold until the user has decided:\n${list(o)}\nYou may read, search and ask. Do not choose a default. If the user answered in the chat, ask again with ask_user_question so that they can confirm it. Otherwise report what is open and stop.`;
			}
		} catch (err) {
			why = `The decision check failed, so nothing may run: ${short(String(err))}`;
		}
		if (!why) return;
		if (++refusals >= MAX_REFUSALS) {
			ctx.abort(); // `terminate` alone does not end a run when an allowed call shares the reply
			if (ctx.hasUI) ctx.ui.notify("Run ended: Pi kept trying to make changes that are on hold. Use /decisions.", "warning");
		}
		return { block: true, reason: why };
	});

	/** After a revoked decision was answered again, the user decides about the code written under the old answer. */
	const rework = async (ctx: ExtensionContext, before: Decision[]) => {
		const hit = before.filter((d) => d.revokedAnswer !== undefined && d.revokedAt !== undefined);
		if (!hit.length) return "";
		const found = describeChanges(changesSince(ctx.sessionManager.getEntries(), Math.min(...hit.map((d) => d.revokedAt as number))));
		const pick = await ctx.ui.select(`The answer changed. Since the old answer: ${found}. What should Pi do about them?`, ["Rework what depends on the old answer", "Only make a plan", "Leave it as it is"], { signal: ctx.signal });
		const act = pick?.startsWith("Rework") ? "The user approved reworking what depends on the old answer. Read the diff first and keep the user's own edits." : pick?.startsWith("Only") ? "The user wants only a plan for the rework. Change nothing yet." : "Do not rework existing code for this unless the user asks.";
		return `\n${hit.map((d) => `The earlier answer "${short(d.revokedAnswer ?? "")}" to "${short(d.question)}" no longer applies.`).join("\n")} Since then: ${found}. ${act} Checks that ran before the change prove nothing about the new answer.`;
	};

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "ask_user_question" || nested) return;
		const questions: any[] = Array.isArray((event.input as any)?.questions) ? (event.input as any).questions : [{}];
		const reply = replyOf(ctx.sessionManager.getEntries(), event.toolCallId), earlier = open(ctx).filter((d) => !d.key.startsWith(reply)), found = outcomes(questions, event as any), rec: Recorded = { decisions: [] };
		const lines: string[] = [];
		for (const [i, o] of found.entries()) {
			let outcome = o.outcome;
			if (o.answer !== undefined && !canConfirm(ctx)) outcome = "no local terminal";
			else if (o.typed || o.unclear) outcome = await review(ctx, o.answer ?? "", o.typed === true, o.unclear ?? unclear(o.answer ?? ""));
			rec.decisions.push({ outcome, answer: o.answer });
			if (outcome !== "confirmed") lines.push(`- "${short(String(questions[i]?.question ?? "?"))}": ${outcome}${outcome === "needs information" ? ". Explain what the user asked, then ask the question again" : outcome === "delegated" ? `. ${PROPOSE_TEXT}` : ""}`);
		}
		const answered = rec.decisions.flatMap((d, i) => (d.outcome === "confirmed" ? [{ answer: d.answer ?? "", question: String(questions[i]?.question ?? "") }] : [])), linked: Decision[] = [];
		if (answered.length) {
			const texts = answered.map((a) => a.question), by: Record<string, string> = {};
			/** The user's answer to one earlier question: what was answered now, or one of that question's own options. */
			const settle = async (d: Decision) => {
				const now = [...new Set(answered.map((a) => a.answer))], fits = now.filter((a) => d.options.includes(a)), other = now.filter((a) => !fits.includes(a));
				const choices = [...fits.map((a) => ({ a, label: `${a} (as you answered now)` })), ...d.options.filter((o) => !fits.includes(o)).map((a) => ({ a, label: a })), ...other.map((a) => ({ a, label: `${short(a, 80)} (as you answered now${d.options.length ? "; NOT one of its options" : ""})` }))];
				const rows = choices.map((c, i) => `${i + 1}. ${c.label}`), c = choices[rows.indexOf((await ctx.ui.select(`Your answer to this earlier question?\n${describe(d)}`, [...rows, "Leave it open"], { signal: ctx.signal })) ?? "")];
				if (!c) return undefined;
				return now.includes(c.a) || !unclear(c.a) || (await review(ctx, c.a, false)) === "confirmed" ? c.a : undefined;
			};
			let rest = [...earlier.filter((d) => texts.some((t) => sameWording(t, d.question))), ...earlier.filter((d) => !texts.some((t) => sameWording(t, d.question)))];
			while (rest.length) {
				const each = rest.map((d, i) => `${i + 1}. ${describe(d)}`), none = linked.length ? "No others" : "None, they stay open";
				const d = rest[each.indexOf((await ctx.ui.select(`You answered: ${short(answered.map((a) => a.answer).join("; "), 200)}\nDoes this also settle a question that is still open? Each one is confirmed alone.`, [...each, none], { signal: ctx.signal })) ?? "")];
				if (!d) break;
				const a = await settle(d);
				if (a !== undefined) { by[d.key] = a; linked.push(d); }
				rest = rest.filter((x) => x !== d);
			}
			rec.settles = linked.map((d) => d.key); rec.settledBy = by;
		}
		const still = earlier.filter((d) => !linked.includes(d));
		if (linked.length) lines.push(`This also settles earlier questions:\n${linked.map((d) => `- "${short(d.question)}": ${rec.settledBy?.[d.key]}`).join("\n")}`);
		if (still.length) lines.push(`Still open from before:\n${list(still)}`);
		if (still.length || rec.decisions.some((d) => d.outcome !== "confirmed")) lines.unshift("NOT EVERYTHING IS DECIDED. Changes are on hold; you may read, search and ask.");
		const extra = answered.length ? await rework(ctx, linked) : "";
		const text = [...lines, extra.trim()].filter(Boolean).join("\n");
		return { details: { ...(event.details as any), ...rec }, ...(text ? { content: [...event.content, { type: "text" as const, text }] } : {}) };
	});
	pi.on("tool_execution_end", (event, ctx) => { if (event.toolName === "ask_user_question") { asking = Math.max(0, asking - 1); show(ctx); } });
	pi.on("agent_end", (_e, ctx) => show(ctx));

	pi.on("input", (event, ctx) => {
		if (isStop(event.text)) { stopWork(ctx); return { action: "handled" }; }
		if (event.source === "extension") return; // the phone, or another extension
		if (G.stopped && !resumes(event.text)) {
			if (ctx.hasUI) ctx.ui.notify("Work is still stopped: this message could mean stop, or it is not clear. Write \"continue\", or say what to do.", "warning");
			return;
		}
		if (!G.stopped && !ctx.isIdle() && soundsLikeStop(event.text) && ctx.hasUI) ctx.ui.notify("Pi got this as a message; work goes on. To stop all work, write \"stop\" or /stop, or press Esc.", "warning");
		G.stopped = false; refusals = 0; show(ctx);
	});
	pi.on("agent_start", () => { refusals = 0; });

	// After compaction the summary repeats old answers. Say which no longer hold, and what is open.
	pi.on("context_with_system", (event, ctx) => {
		if (nested) return;
		const messages = event.messages as any[], at = messages.findLastIndex((m) => m.role === "compactionSummary");
		if (at < 0) return;
		const key = `${ctx.sessionManager.getSessionId()}/${messages[at].timestamp}`;
		if (!notes.has(key)) {
			const ds = state(ctx), o = ds.filter((d) => d.open), old = ds.filter((d) => d.revokedAnswer !== undefined);
			notes.set(key, [o.length ? `Not decided by the user; changes are on hold:\n${list(o)}` : "", old.length ? `Answers that no longer apply, even if the summary repeats them:\n${old.map((d) => `- "${short(d.question)}": "${short(d.revokedAnswer ?? "")}"`).join("\n")}` : ""].filter(Boolean).join("\n"));
		}
		const content = notes.get(key);
		if (!content) return;
		const note = { role: "custom" as const, customType: `${TYPE}-recovery`, content, display: false, timestamp: messages[at].timestamp };
		return { messages: [...messages.slice(0, at + 1), note, ...messages.slice(at + 1)] as typeof event.messages };
	});

	pi.registerCommand("stop", { description: "Stop all work until you write \"continue\" or a new request", handler: async (_args, ctx) => stopWork(ctx) });

	pi.registerCommand("decisions", {
		description: "Show questions and answers; answer, withdraw or revoke them",
		handler: async (_args, ctx) => {
			const ds = state(ctx).sort((a, b) => Number(b.open) - Number(a.open));
			if (!ds.length) return ctx.ui.notify("No questions were asked in this session.", "info");
			if (!canConfirm(ctx)) return ctx.ui.notify(`Decisions can be changed only in the local terminal.\n${list(ds)}`, "warning");
			const rows = ds.map((d, i) => `${i + 1}. [${d.open ? "OPEN" : "done"}: ${d.state}] ${describe(d)}${d.answer ? ` = ${short(d.answer, 80)}` : ""}`);
			const picked = await ctx.ui.select("Decisions of this session", rows), d = ds[rows.indexOf(picked ?? "")];
			if (!d) return;
			if (!d.open) {
				if ((await ctx.ui.select(`"${short(d.question, 400)}"\n${d.state}${d.answer ? `: ${d.answer}` : ""}`, ["Leave it", "Revoke: hold changes until I decide again"]))?.startsWith("Revoke")) {
					const done = d.confirmedAt === undefined ? "" : ` Since that answer: ${describeChanges(changesSince(ctx.sessionManager.getEntries(), d.confirmedAt))}.`;
					write({ op: "revoke", key: d.key }); holds(); nameRunning(ctx, "Changes are on hold.");
					tell(ctx, `The user revoked the answer to "${short(d.question)}"${d.answer ? ` ("${short(d.answer)}")` : ""}. Changes are on hold.${done} Revert nothing. Explain what depends on it, then ask again.`);
					if (!ctx.isIdle()) ctx.ui.notify("A command or subagent that is already running is not stopped. Press Esc to stop it.", "warning");
				}
				return show(ctx);
			}
			const typed = "Type my decision", none = "Withdraw: this no longer needs an answer", options = d.options.map((o, i) => `${i + 1}. ${o}`);
			const pick = await ctx.ui.select(describe(d), [...options, typed, none]);
			if (pick === none) {
				write({ op: "withdraw", key: d.key });
				tell(ctx, `The user withdrew the question "${short(d.question)}". It needs no answer. Do not assume one.`);
			} else {
				const answer = (pick === typed ? await ctx.ui.input("Your decision", "") : d.options[options.indexOf(pick ?? "")])?.trim();
				if (!answer) return ctx.ui.notify("Nothing changed; the question is still open.", "info");
				const outcome = pick === typed || unclear(answer) ? await review(ctx, answer, pick === typed) : "confirmed";
				if (outcome !== "confirmed") {
					if (outcome === "delegated") { write({ op: "delegate", key: d.key }); tell(ctx, `"${short(d.question)}" is still open, and changes are on hold. ${PROPOSE_TEXT}.`); }
					if (outcome === "needs information") tell(ctx, `"${short(d.question)}" is still open, and changes are on hold. The user needs information first: "${short(answer, 300)}". Explain it, then ask the question again.`);
					ctx.ui.notify(`The question is still open.${outcome === "undecided" ? "" : " Pi is told with your next message."}`, "info");
					return show(ctx);
				}
				write({ op: "answer", key: d.key, answer });
				tell(ctx, `The user decided. "${short(d.question)}": ${answer}${await rework(ctx, [d])}`);
			}
			show(ctx);
		},
	});
}
