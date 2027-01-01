import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-"));
process.env.PI_LOOP_GUARD_LOG = path.join(tmp, "events.jsonl");
process.env.PI_LOOP_GUARD = "1";
const { default: loopGuard } = await import("../index.ts");

function harness() {
	const h: Record<string, any> = {};
	let aborts = 0;
	const sent: any[] = [];
	loopGuard({ on: (n: string, f: any) => { h[n] = f; }, sendMessage: (m: any) => sent.push(m) } as any);
	const ctx = { hasUI: true, ui: { notify() {} }, abort: () => { aborts++; }, sessionManager: { getSessionId: () => "t" } };
	const emit = (n: string, e: any = {}) => h[n]?.(e, ctx);
	emit("session_start");
	return {
		emit, sent, aborts: () => aborts,
		turn(output: number, tool = "bash") {
			const message = { role: "assistant", stopReason: "toolUse", usage: { output }, content: [{ type: "toolCall", name: tool }] };
			emit("message_start", { message });
			emit("message_end", { message });
		},
		call: (toolName: string) => emit("tool_call", { toolName, input: { n: Math.random() } }),
		answer: (cancelled: boolean) => emit("tool_result", { toolName: "ask_user_question", input: {}, isError: false, content: [], details: { cancelled } }),
		loop() {
			const message = { role: "assistant", content: [] };
			emit("agent_start");
			emit("message_start", { message });
			for (let i = 0; i < 2000; i++) emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "Let me run it.\n" } });
			emit("agent_settled");
		},
	};
}

test("over budget: tools are blocked, nothing is aborted", () => {
	const g = harness();
	g.turn(400_000);
	assert.equal(g.aborts(), 0);
	assert.equal(g.call("bash").block, true);
});
test("a question to the user is never cut off or blocked", () => {
	const g = harness();
	g.turn(400_000, "ask_user_question");
	assert.equal(g.aborts(), 0);
	assert.equal(g.call("ask_user_question"), undefined);
});
test("an answer starts a new budget; a cancelled question does not", () => {
	const g = harness();
	g.turn(399_000);
	g.answer(false);
	g.turn(5_000);
	assert.equal(g.call("bash"), undefined);
	g.turn(396_000);
	g.answer(true);
	assert.equal(g.call("bash").block, true);
});
test("a model that ignores the wind-down is stopped (tokens, then turns)", () => {
	const g = harness();
	g.turn(400_000);
	g.turn(49_000);
	assert.equal(g.aborts(), 0);
	g.turn(1_000);
	assert.equal(g.aborts(), 1);
	const t = harness();
	t.turn(400_000);
	for (let i = 0; i < 10; i++) t.turn(1);
	assert.equal(t.aborts(), 1);
});
test("a second loop within 10 minutes stops instead of recovering", (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	const g = harness();
	g.loop();
	t.mock.timers.tick(10 * 60_000 - 1);
	g.loop();
	assert.equal(g.sent.length, 1);
	assert.equal(g.aborts(), 2);
});
test("loops spread out still stop after two recoveries", (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	const g = harness();
	for (let i = 0; i < 3; i++) { g.loop(); t.mock.timers.tick(10 * 60_000); }
	assert.equal(g.sent.length, 2);
	assert.equal(g.aborts(), 3);
});
test("a message from the user clears the window", () => {
	const g = harness();
	g.loop();
	g.emit("input", { source: "interactive" });
	g.loop();
	assert.equal(g.sent.length, 2);
});
test("clean work earns the recoveries back", (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	const g = harness();
	const later = () => t.mock.timers.tick(10 * 60_000);
	g.loop(); later(); g.loop(); later();
	for (let i = 0; i < 25; i++) g.turn(100);
	g.loop();
	assert.equal(g.sent.length, 3);
});

test("the model is told the budget left at a checkpoint, and warned once before tools are blocked", () => {
	const g = harness();
	const note = () => (g.emit("tool_result", { toolName: "read", input: { n: Math.random() }, isError: false, content: [{ type: "text", text: "x" }] })?.content ?? []).map((c: any) => c.text).join("\n");
	g.turn(150_000);
	assert.match(note(), /150k of 400k output tokens used/);
	g.turn(150_000);
	note();
	g.turn(45_000); // 345k: above 85 %
	const warn = note();
	assert.match(warn, /budget is nearly used up/);
	assert.match(warn, /only if the user authorized it/);
	assert.equal(g.call("bash"), undefined, "tools must still work after the warning");
	g.turn(1_000);
	assert.doesNotMatch(note(), /nearly used up/);
	g.emit("input", { source: "user" });
	g.turn(345_000);
	assert.match(note(), /nearly used up/, "a new user message starts a new warning");
});
