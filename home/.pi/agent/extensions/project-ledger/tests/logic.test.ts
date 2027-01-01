// Run: node --test tests/logic.test.ts  (not yet executed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildInjection, selectBody, TEMPLATE } from "../logic.ts";

const day = 86_400_000;
const filler = "- note\n".repeat(3000);

test("template and archived ledgers are not shown", () => {
	assert.equal(buildInjection(TEMPLATE, 0, 0, "TASK.md"), undefined);
});

test("an old ledger is announced but not shown", () => {
	const out = buildInjection("## Current objective\nsecret old task", 0, 30 * day, "TASK.md");
	assert.ok(out && /30 days ago/.test(out) && !out.includes("secret old task"));
});

test("legacy ledgers show the newest end and say so", () => {
	const { body, note } = selectBody(`OLDEST\n${filler}NEWEST`);
	assert.ok(body.endsWith("NEWEST") && !body.includes("OLDEST"));
	assert.match(note ?? "", /INCOMPLETE/);
});

test("current-state ledgers show the current objective first", () => {
	const { body } = selectBody(`## Current objective\nfix totals\n${filler}`);
	assert.ok(body.startsWith("## Current objective\nfix totals") && body.length <= 12000);
});

// private-project ledgers have no "## Current objective": a header with the restrictions, then subtasks.
const RULE = '- "Never read or print .env."';
const header = `Task: W6-02 Jobs\nRepository: backend\nStatus: in-progress\n\nRestrictions from Ali for this task:\n${RULE}\n`;

test("a long ledger with a task header keeps its restrictions and its newest end", () => {
	for (const max of [12000, 6000]) {
		const { body, note } = selectBody(`${header}\nSubtasks:\n${filler}Next action: NEWEST`, max);
		assert.ok(body.startsWith("Task: W6-02"), "header missing");
		assert.ok(body.includes(RULE), "restrictions missing");
		assert.ok(body.endsWith("NEWEST"), "newest end missing");
		assert.ok(body.length <= max, `too long: ${body.length}`);
		assert.match(note ?? "", /INCOMPLETE/);
	}
});

test("one very long line does not break the size limit", () => {
	const { body } = selectBody(`${header}${"x".repeat(40_000)}`);
	assert.ok(body.length <= 12000 && body.includes(RULE));
});

test("a ledger whose header says Status: none is not shown", () => {
	assert.equal(buildInjection("# Task: none\n\nStatus: none\n\n(Archived: a.md)\n", 0, 0, "TASK.md"), undefined);
	assert.ok(buildInjection(`${header}\nStatus: none of the checks ran\n`, 0, 0, "TASK.md"));
	assert.ok(buildInjection(`${header}${"- a\n".repeat(20)}Status: none\n`, 0, 0, "TASK.md"));
});

const OPEN = "## Unresolved decisions\n- OPEN-1: who may cancel a booking?";
const DECIDED = "## Decisions\n- 2026-12-31 DECIDED-1: one booking per slot";

test("an oversized /ledger-template ledger keeps the unresolved decisions at its end", () => {
	for (const max of [12000, 6000]) {
		const { body, note } = selectBody(`# Task ledger\n\n## Current objective\nfix totals\n\n## Confirmed findings\n${filler}\n${OPEN}\n`, max);
		assert.ok(body.startsWith("## Current objective\nfix totals") && body.includes(OPEN) && body.length <= max, `${max}: ${body.length}`);
		assert.match(note ?? "", /INCOMPLETE.*decision sections follow at the end, complete/);
	}
});

test("an oversized pi-onboard ledger keeps the decisions near its top, and its newest end", () => {
	for (const max of [12000, 6000]) {
		const { body } = selectBody(`# Task ledger\n\n## Objective\nbooking\n\n${DECIDED}\n\n## Done\n${filler}\n## Next steps\n- NEWEST`, max);
		assert.ok(body.includes(DECIDED) && body.includes("- NEWEST") && body.length <= max, `${max}: ${body.length}`);
	}
});

test("a ledger with a task header keeps restrictions, decisions and its newest end", () => {
	const { body } = selectBody(`${header}\nSubtasks:\n${filler}\n### Decisions\n- DECIDED-2\n### More\n${filler}Next action: NEWEST`, 6000);
	assert.ok(body.includes(RULE) && body.includes("### Decisions\n- DECIDED-2") && body.includes("Next action: NEWEST") && body.length <= 6000);
});

test("decision sections that are too long are cut visibly, unresolved ones first", () => {
	const { body, note } = selectBody(`## Current objective\nx\n${filler}\n## Decisions\n${"- old decision\n".repeat(2000)}\n${OPEN}\n`, 6000);
	assert.ok(body.includes(OPEN) && body.includes("[... this section is cut here ...]") && body.length <= 6000);
	assert.match(note ?? "", /NOT all of them fit/);
});

test("decisions of an earlier task in the same file are not brought back; empty sections and fenced text do not count", () => {
	const { body } = selectBody(`## Current objective\nold\n## Decisions\n- EARLIER-TASK\n## Current objective\nnew\n${filler}\n${OPEN}\n`, 6000);
	assert.ok(body.includes(OPEN) && !body.includes("EARLIER-TASK"));
	const plain = `## Current objective\nnew\n${filler}\n## Unresolved decisions\n\n## Notes\n\`\`\`\n# Decisions\n- in a sample\n\`\`\`\n`;
	assert.ok(!selectBody(plain, 6000).body.includes("decision sections of this ledger"));
});
