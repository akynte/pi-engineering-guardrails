/** Pure refusal rule for the untrusted-config guard (no Pi imports). */
import * as fs from "node:fs";
import * as path from "node:path";

export const PROJECT_CONFIG = path.join(".pi", "pi-essentials.json");

/** Anything at that path counts, including a dangling link; only a clear "not there" means absent. */
export function hasProjectConfig(cwd: string): boolean {
	try {
		fs.lstatSync(path.join(cwd, PROJECT_CONFIG));
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code !== "ENOENT" && code !== "ENOTDIR";
	}
}

/** Why Pi must not start here, or undefined. Only a saved "yes" counts; errors refuse. */
export function refusal(cwd: string, argv: readonly string[], savedDecision: () => boolean | null): string | undefined {
	if (!hasProjectConfig(cwd)) return undefined;
	let trusted = false;
	try {
		trusted = savedDecision() === true && !argv.includes("--no-approve") && !argv.includes("-na");
	} catch {
		trusted = false;
	}
	if (trusted) return undefined;
	return [
		`Pi did not start: ${path.join(cwd, PROJECT_CONFIG)} exists and this folder is not trusted.`,
		"pi-essentials would apply that file anyway, and it can make Pi run the repository's commands.",
		"Read it and .mcp.json first. To trust the folder: run `pi -ne -nt` here (no extensions, no tools), use /trust, quit and start pi again.",
		"To work here without trusting it, remove or rename the file.",
	].join("\n");
}
