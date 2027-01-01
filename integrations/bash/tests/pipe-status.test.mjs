import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("reports a hidden pipeline failure without changing the final status", { skip: process.platform !== "linux" && process.platform !== "darwin" }, () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-eg-pipe-"));
	try {
		const hook = join(dir, "hook.bash");
		writeFileSync(hook, readFileSync(new URL("../pi-pipe-status.bash", import.meta.url)));
		const result = spawnSync("bash", ["-c", "false | cat; printf 'status=%s\\n' $?"], { env: { ...process.env, BASH_ENV: hook }, encoding: "utf8" });
		assert.equal(result.status, 0);
		assert.match(result.stdout, /status=0/);
		assert.match(result.stderr, /HIDDEN FAILURE/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("does not report a normal no-match search result", { skip: process.platform !== "linux" && process.platform !== "darwin" }, () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-eg-pipe-"));
	try {
		const hook = join(dir, "hook.bash");
		writeFileSync(hook, readFileSync(new URL("../pi-pipe-status.bash", import.meta.url)));
		const result = spawnSync("bash", ["-c", "grep absent /dev/null | cat; true"], { env: { ...process.env, BASH_ENV: hook }, encoding: "utf8" });
		assert.doesNotMatch(result.stderr, /HIDDEN FAILURE/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
