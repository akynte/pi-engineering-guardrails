// Run: node --test tests/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { clipMessage, extractiveSummary, restrictionBlocks, splitInstructions } from "../extract.ts";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const prohibitions = "Forbidden:\n- Running tests.\n- Installing anything.";

test("restriction lists under a header are kept whole", () => {
	assert.deepEqual(restrictionBlocks(`intro\n\n${prohibitions}\n\nplain text`), ["Forbidden:", "- Running tests.", "- Installing anything."]);
});

test("a long message keeps prohibitions from its middle and says it was cut", () => {
	const text = `objective\n${"filler line\n".repeat(2000)}${prohibitions}\n${"more filler\n".repeat(2000)}end`;
	const clipped = clipMessage(text, 8000, "see the session file");
	assert.match(clipped, /TRUNCATED/);
	assert.match(clipped, /Running tests/);
	assert.match(clipped, /objective/);
	assert.ok(clipped.endsWith("end") && clipped.length <= 8000);
});

test("user instructions survive a second extractive compaction once", () => {
	const first = extractiveSummary({ messagesToSummarize: [user("Do not commit.")], maxChars: 40_000 });
	const second = extractiveSummary({ previousSummary: first.summary, messagesToSummarize: [user("Now add the endpoint.")], maxChars: 40_000 });
	assert.deepEqual(splitInstructions(second.summary).entries, ["Do not commit.", "Now add the endpoint."]);
	assert.equal(second.summary.split("## Read this first").length, 2);
	assert.equal(second.summary.split("## User instructions").length, 2);
});

test("a model-written previous summary is preserved", () => {
	const previous = "## Goal\nship it\n\n## Current state\nhalf done";
	const out = extractiveSummary({ previousSummary: previous, messagesToSummarize: [], maxChars: 40_000 });
	assert.match(out.summary, /half done/);
});

test("command results keep the exit status at the end of long output", () => {
	const messages = [
		{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "go test ./..." } }] },
		{ role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: `${"x ".repeat(1000)}Command exited with code 1` }] },
	];
	assert.match(extractiveSummary({ messagesToSummarize: messages, maxChars: 40_000 }).summary, /FAILED \(exit 1\).*exited with code 1/);
});
