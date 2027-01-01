// Installs into a temporary home and runs the tests that need no Pi, model or network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.dirname(new URL(import.meta.url).pathname);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guardrails-"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
try {
	run(process.execPath, ["install.mjs", "--target", home], root);
	const agent = path.join(home, ".pi/agent");
	run(process.execPath, ["--experimental-strip-types", "--test", "extensions/*/tests/*.test.ts"], agent);
	const skills = path.join(agent, "skills");
	// The security-audit suite reads its file list from git.
	run("git", ["init", "--quiet"], path.join(skills, "security-audit"));
	run(process.execPath, ["--test", "**/*.test.cjs"], path.join(skills, "security-audit"));
	run("python3", ["-B", "-m", "unittest", "discover", "-s", "project-onboarding/tests"], skills);
} finally {
	fs.rmSync(home, { recursive: true, force: true });
}
