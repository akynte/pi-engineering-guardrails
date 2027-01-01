// Run: node --test tests/logic.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { refusal } from "../logic.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
const withConfig = () => {
	const d = tmp();
	fs.mkdirSync(path.join(d, ".pi"));
	fs.writeFileSync(path.join(d, ".pi", "pi-essentials.json"), "{}");
	return d;
};
const never = () => {
	throw new Error("trust must not be read");
};

test("no project config: start, without reading trust", () => {
	assert.equal(refusal(tmp(), [], never), undefined);
});

test("config without saved trust is refused", () => {
	const d = withConfig();
	assert.ok(refusal(d, [], () => null));
	assert.ok(refusal(d, [], () => false));
	assert.ok(refusal(d, ["--approve"], () => null), "a one-off approval is not saved trust");
});

test("unreadable trust refuses", () => {
	assert.ok(refusal(withConfig(), [], never));
});

test("saved trust allows, unless this run declines it", () => {
	const d = withConfig();
	assert.equal(refusal(d, [], () => true), undefined);
	assert.ok(refusal(d, ["--no-approve"], () => true));
	assert.ok(refusal(d, ["-na"], () => true));
});

test("a dangling config link counts as present", () => {
	const d = tmp();
	fs.mkdirSync(path.join(d, ".pi"));
	fs.symlinkSync("/nonexistent/x", path.join(d, ".pi", "pi-essentials.json"));
	assert.ok(refusal(d, [], () => null));
});
