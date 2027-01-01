// Run: node --test tests/logic.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { changesSince, decisions, describe, isStop, lastBranch, openOnes, outcomes, READ_ONLY, replyOf, resumes, sameWording, soundsLikeStop, TYPE, unclear } from "../logic.ts";
import { clean, describeRunning, running } from "../running.ts";

let n = 0;
const id = () => `e${++n}`;
const q = (question = "How many rooms?") => ({ id: "same", question, options: [{ label: "One" }, { label: "Two" }] });
const ask = (call: string, ...questions: any[]) => ({ id: id(), type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "x" }, { type: "toolCall", id: call, name: "ask_user_question", arguments: { questions } }] } });
const tool = (name: string, args: any = {}) => ({ id: id(), type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: id(), name, arguments: args }] } });
const result = (call: string, details: any, isError = false) => ({ id: id(), type: "message", message: { role: "toolResult", toolName: "ask_user_question", toolCallId: call, isError, details } });
const op = (data: any) => ({ id: id(), type: "custom", customType: TYPE, data });
const start = () => op({ op: "start", session: "s" });
const yes = (answer = "One", settles?: string[]) => ({ answers: [{}], cancelled: false, decisions: [{ outcome: "confirmed", answer }], settles, settlesWith: answer });
const open = (all: any[], branch = all) => openOnes(all, branch).map((d) => d.question);

test("a question holds from the moment the reply is saved until it is confirmed", () => {
	const a = ask("c1", q());
	assert.deepEqual(open([start(), a]), ["How many rooms?"]);
	assert.deepEqual(open([start(), a, result("c1", yes())]), []);
	assert.equal(decisions([start(), a, result("c1", yes())], [a])[0].answer, "One");
});
test("everything short of a confirmation stays open", () => {
	for (const outcome of ["cancelled", "never shown", "needs information", "undecided", "no local terminal", "approved", undefined]) assert.equal(open([start(), ask("c", q()), result("c", { decisions: [{ outcome }] })]).length, 1, String(outcome));
	assert.equal(open([start(), ask("c", q()), result("c", undefined, true)]).length, 1);
	assert.equal(open([start(), ask("c", q()), result("c", { answers: [{ selected: ["One"] }], cancelled: false })]).length, 1, "the hook did not record an outcome");
	assert.equal(open([start(), { id: id(), type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "ask_user_question", arguments: { questions: "bad" } }] } }]).length, 1);
});
test("a reply that failed is ignored, a cut or aborted one counts", () => {
	for (const [stopReason, want] of [["error", 0], ["length", 1], ["aborted", 1]] as const) { const a = ask("c", q()); (a.message as any).stopReason = stopReason; assert.equal(open([start(), a]).length, want); }
});
test("the same wording or the same id does not release another question", () => {
	const a = ask("c1", q()), b = ask("c2", q());
	assert.equal(open([start(), a, result("c1", { decisions: [{ outcome: "cancelled" }] }), b, result("c2", yes())]).length, 1);
});
test("an answer releases earlier questions only when linked", () => {
	const a = ask("c1", q("first?"), q("second?")), b = ask("c2", q());
	const all = [start(), a, result("c1", { decisions: [{ outcome: "cancelled" }, { outcome: "never shown" }] }), b];
	assert.deepEqual(open([...all, result("c2", yes("Two", [`${a.id}/0/0`]))]), ["second?"]);
	assert.equal(decisions([...all, result("c2", yes("Two", [`${a.id}/0/0`]))], all)[0].answer, "Two");
	assert.deepEqual(open([...all, result("c2", yes("Two", ["unknown/0/0"]))]), ["first?", "second?"]);
});
test("a reused tool call id belongs to the latest reply", () => {
	const a = ask("c", q("old?")), b = ask("c", q("new?"));
	assert.deepEqual(open([start(), a, result("c", yes()), b]), ["new?"]);
	assert.equal(replyOf([a, b], "c"), `${b.id}/`);
});
test("moving to another branch neither releases nor revives", () => {
	const s = start(), a = ask("c1", q()), r = result("c1", yes());
	assert.deepEqual(open([s, a, result("c1", { decisions: [{ outcome: "cancelled" }] })], [s]), ["How many rooms?"], "a cancelled question on the other path still holds");
	assert.deepEqual(open([s, a, r], [s]), [], "a confirmed question of the other path does not hold");
	assert.deepEqual(open([s, a, r], [s, a]), ["How many rooms?"], "moved back to before the answer");
	assert.deepEqual(open([s, a, r, op({ op: "revoke", key: `${a.id}/0/0` })], [s, a, r]), ["How many rooms?"], "a revocation counts from every path");
});
test("revoke, answer again, withdraw", () => {
	const a = ask("c1", q()), key = `${a.id}/0/0`, all = [start(), a, result("c1", yes()), tool("write", { path: "a.go" }), op({ op: "revoke", key })];
	const [d] = decisions(all, all);
	assert.ok(d.open && d.revokedAnswer === "One" && d.answer === undefined && d.revokedAt === 2);
	assert.deepEqual(changesSince(all, d.revokedAt as number).files, ["a.go"]);
	assert.deepEqual(open([...all, op({ op: "answer", key, answer: "Two" })]), []);
	assert.deepEqual(open([...all, op({ op: "withdraw", key })]), []);
	assert.deepEqual(open([...all, op({ op: "answer", key, answer: "Two" }), op({ op: "revoke", key })]).length, 1);
	const b = ask("c2", q()), linked = [...all, b, result("c2", yes("Two", [key]))];
	assert.deepEqual(open(linked), []);
});
test("a carried question holds until it is settled", () => {
	const all = [start(), op({ op: "carry", key: "old/0/0", question: "Refunds?", options: ["Yes"] })];
	assert.deepEqual(open(all, []), ["Refunds?"]);
	assert.deepEqual(open([...all, op({ op: "answer", key: "old/0/0", answer: "Yes" })], []), []);
});
test("sessions from before the extension: a complete answer counts, a closed question holds", () => {
	const a = { answers: [{ selected: ["One"] }], cancelled: false };
	assert.equal(open([ask("c", q()), result("c", a), start()]).length, 0);
	assert.equal(open([ask("c", q()), result("c", { answers: [{ selected: [], custom: "three" }], cancelled: false }), start()]).length, 0);
	assert.equal(open([ask("c", q()), result("c", { answers: [], cancelled: true }), start()]).length, 1);
});
test("outcomes of a set", () => {
	const four = [q(), q(), q(), q()];
	assert.deepEqual(outcomes(four, { details: { answers: [{ selected: ["One"] }], cancelled: true } }).map((o) => o.outcome), ["confirmed", "cancelled", "never shown", "never shown"]);
	assert.deepEqual(outcomes([q()], { details: { answers: [{ selected: ["One"], custom: " and? " }], cancelled: false } }), [{ outcome: "undecided", answer: "One; and?", typed: true }]);
	assert.deepEqual(outcomes([q()], { details: { answers: [{ selected: [] }], cancelled: false } })[0].outcome, "never shown");
	for (const r of [{}, { isError: true, details: { answers: [{ selected: ["One"] }], cancelled: false } }, { details: { answers: [], cancelled: false } }, { details: { answers: [{ selected: ["a"] }, { selected: ["b"] }], cancelled: false } }]) assert.equal(outcomes([q()], r)[0].outcome, "never shown");
});
test("helpers", () => {
	assert.ok(sameWording(" How  many?", "how many?") && !sameWording("a", "b"));
	for (const t of ["bash", "write", "edit", "subagent", "todo", "web_search", "codemode", "mcp__serena__write_memory", "mcp__other__find_symbol", "agent_send"]) assert.ok(!READ_ONLY.has(t), t);
	const a = { id: "1", parentId: null }, b = { id: "2", parentId: "1" }, c = { id: "3", parentId: "1" };
	assert.deepEqual(lastBranch([a, b, c]).map((e) => e.id), ["1", "3"]);
});
test("an option or text that may not be a decision is asked back", () => {
	const open = ["Explain first", "Explain the trade-offs first", "Let me think about it", "Discuss first", "I need to ask my team", "Not now", "Later", "Come back to this", "Maybe", "It depends", "Unclear", "Need more context", "Show me examples first", "Compare both first", "None of these", "Other", "Defer this decision", "Open question", "TBD", "N/A", "I don\u2019t know yet", "ask me later", "Not sure (keep as a status)", "Skip", "Undecided", "Decide later", "More details", "What would that cost?", "?"];
	const you = ["You decide", "Whatever you recommend", "No preference", "Up to you", "your choice", "Pi should decide", "Let Pi choose", "Do what you think is best", "I trust you", "any of them", "Use a sensible default"];
	const clear = ["5 %", "Overwrite", "None", "Keep", "Yes", "No", "Use the default", "Refund to the card (recommended)", "Three rooms", "Customer can choose", "30 days", "Delete after a year", "Both", "Ja"];
	for (const l of open) assert.equal(unclear(l), "open", l);
	for (const l of you) assert.equal(unclear(l), "delegates", l);
	for (const l of clear) assert.equal(unclear(l), undefined, l);
	const one = (l: string) => outcomes([q()], { details: { answers: [{ selected: [l] }], cancelled: false } })[0];
	assert.deepEqual([one("Skip"), one("You decide"), one("5 %")], [{ outcome: "undecided", answer: "Skip", unclear: "open" }, { outcome: "undecided", answer: "You decide", unclear: "delegates" }, { outcome: "confirmed", answer: "5 %" }]);
});
test("permission to propose keeps the question open, and is still visible after the answer", () => {
	const a = ask("c1", q()), key = `${a.id}/0/0`, all = [start(), a, result("c1", { decisions: [{ outcome: "delegated", answer: "You decide" }] })];
	const [d] = decisions(all, all);
	assert.ok(d.open && d.answer === undefined && /propose/.test(d.state));
	const b = ask("c2", q()), done = [...all, b, result("c2", { ...yes("Two", [key]), settledBy: { [key]: "Two" } })];
	assert.deepEqual([open(done), decisions(done, done)[0].state], [[], "confirmed, after you asked Pi to propose"]);
	assert.equal(decisions(done, done)[1].state, "confirmed");
	const c = [start(), a, result("c1", { decisions: [{ outcome: "cancelled" }] }), op({ op: "delegate", key })];
	assert.deepEqual([open(c).length, open([...c, op({ op: "answer", key, answer: "One" })]).length], [1, 0]);
});
test("questions with the same wording can be told apart", () => {
	const two = ["Uploads", "Exports"].map((header, i) => ({ ...ask(`c${i}`, { ...q("Which limit?"), header }), timestamp: `2000-01-01T0${i}:05:00Z` }));
	const [a, b] = decisions([start(), ...two], two).map(describe);
	assert.match(a, /^\[Uploads\] Which limit\? \(asked \d\d:05; options: One \/ Two\)$/); assert.notEqual(a, b);
});
test("stop: clear words stop, unclear ones do not start the work again", () => {
	for (const t of ["stop", "Stop all work", " STOP! ", "stop now", "stop please", "please stop", "stop everything", "stop all work now", "halt", "abort", "cancel", "/stop"]) assert.ok(isStop(t), t);
	for (const t of ["stop the server", "don't stop", "", "stop all work on the parser", "stop using tabs", "cancel the order after 14 days"]) assert.ok(!isStop(t), t);
	for (const t of ["stop, that is wrong", "stopp", "stop?", "wait", "hold on", "pause", "don't continue", "Stop using tabs", "I said stop!", "ok", "no", "hm", "why?", "...", "what", "not yet", "yes", "please don't go on", "never mind"]) assert.ok(!resumes(t), t);
	for (const t of ["continue", "Go on.", "please continue", "write it", "Use spaces and finish the file", "What did you change?", "continue with the parser", "add a test for the cancel button of the order page please"]) assert.ok(resumes(t), t);
	assert.ok(soundsLikeStop("stop it") && !soundsLikeStop("add a test"));
});
test("running commands: found by origin, told apart, secrets hidden, nothing ended", { skip: process.platform !== "linux" }, async () => {
	const root = 900000 + process.pid, env = { ...process.env, PI_LATCH_ROOT: String(root), PI_TOOL_SHELL: "1" };
	const left = spawn("setsid", ["sh", "-c", "sleep 31 & exit 0"], { env, stdio: "ignore" }), alone = spawn("sleep", ["32"], { env, stdio: "ignore", detached: true }), other = spawn("sleep", ["33"], { env: { ...env, PI_LATCH_ROOT: "1" }, stdio: "ignore", detached: true });
	try {
		let rs = running(root); for (let i = 0; i < 40 && !(rs.length === 2 && rs.some((r) => r.kind === "background")); i++) { await new Promise((r) => setTimeout(r, 50)); rs = running(root); }
		assert.deepEqual(rs.map((r) => [r.text, r.kind]).sort(), [["sleep 31", "background"], ["sleep 32", "separate"]]);
		assert.match(describeRunning(rs), /sleep 32 \(separate service\)/); assert.equal(running(root).length, 2, "still running");
	} finally { for (const r of running(root)) process.kill(r.pid); alone.kill(); other.kill(); left.kill(); }
	assert.equal(clean(["/bin/bash", "-c", "curl -H 'Authorization: Bearer example-token' --token=example-token https://user:example-password@example.invalid/x"]).match(/example-token|xyz|pw@/), null);
	assert.equal(clean(["bash", "-c", "npm run dev"]), "npm run dev");
});
test("one of two answers settles a linked question; the older form still counts", () => {
	const a = ask("c1", q("first?")), b = ask("c2", q("fee?"), q("rooms?")), all = [start(), a, result("c1", { decisions: [{ outcome: "cancelled" }] }), b], key = `${a.id}/0/0`;
	const two = { decisions: [{ outcome: "confirmed", answer: "5 %" }, { outcome: "confirmed", answer: "Three" }], settles: [key] };
	const found = (rec: any) => { const x = [...all, result("c2", rec)]; return decisions(x, x)[0]; };
	assert.equal(found({ ...two, settledBy: { [key]: "Three" } }).answer, "Three");
	assert.equal(found({ ...two, settlesWith: "5 %; Three" }).answer, "5 %; Three");
});
test("an answer that is not on the current path stays valid but is not visible", () => {
	const s0 = start(), a = ask("c1", q()), r = result("c1", yes());
	assert.deepEqual([decisions([s0, a, r], [s0, a, r])[0].visible, decisions([s0, a, r], [s0])[0].visible, decisions([s0, a, r], [s0])[0].open], [true, false, false]);
});
