/** Restrict the configured static-reviewer role when the optional subagent tool is used. */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ROLE = "static-reviewer";
const TOOLS = "find,grep,ls,mcp__none__none,read";

function configuredTools(agentDir: string): string | undefined {
	const file = path.join(agentDir, "agents", `${ROLE}.md`);
	try {
		const text = fs.readFileSync(file, "utf8");
		const frontmatter = text.match(/^---\s*\n([\s\S]*?)\n---/);
		const line = frontmatter?.[1].split("\n").find((entry) => /^tools:\s*/.test(entry));
		return line?.replace(/^tools:\s*/, "").trim().replace(/^['"]|['"]$/g, "");
	} catch {
		return undefined;
	}
}

export default function staticReviewGuard(pi: ExtensionAPI) {
	pi.on("tool_call", (event) => {
		if (event.toolName !== "subagent") return;
		const input: any = event.input;
		const jobs: any[] = [input, ...(input.tasks ?? []), ...(input.chain ?? [])];
		if (!jobs.some((job) => job?.agent === ROLE)) return;
		const block = (why: string) => ({ block: true, reason: `${ROLE} was not started: ${why}` });
		if ((input.agentScope ?? "user") !== "user") return block("agentScope must be omitted or user.");
		if (jobs.some((job) => job?.isolation === "worktree")) return block("worktree isolation changes Git state.");
		if (configuredTools(getAgentDir()) !== TOOLS) return block("the user static-reviewer role is missing or its tools list differs from the required read-only list.");
	});
}
