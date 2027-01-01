/**
 * static-review-guard - refuse a `subagent` call that would run static-reviewer unrestricted.
 *
 * pi-essentials lets the model pick `agentScope` (a repository's role of the same name then wins),
 * `isolation: "worktree"` (runs git in the parent), and it starts a role without a `tools` line
 * with every tool. Only calls that name static-reviewer are checked. Any error blocks the call.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ROLE = "static-reviewer";
// mcp__none__none matches no tool. Naming an mcp__ entry is what makes Pi's allowlist drop MCP tools.
const TOOLS = "find,grep,ls,mcp__none__none,read";

export default function staticReviewGuard(pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "subagent") return;
		const input: any = event.input;
		const jobs: any[] = [input, ...(input.tasks ?? []), ...(input.chain ?? [])];
		if (!jobs.some((job) => job?.agent === ROLE)) return;
		const block = (why: string) => ({ block: true, reason: `${ROLE} was not started: ${why}` });
		if ((input.agentScope ?? "user") !== "user") return block("agentScope must be omitted or \"user\".");
		if (jobs.some((job) => job?.isolation === "worktree")) return block("worktree isolation changes Git state.");
		try {
			const { discoverAgents } = await import("../../npm/node_modules/@rahularya01/pi-essentials/src/subagents/discover.ts");
			const role = discoverAgents(ctx.cwd, "user").find((agent) => agent.name === ROLE);
			if (role?.source !== "user" || [...(role.tools ?? [])].sort().join(",") !== TOOLS) {
				return block("~/.pi/agent/agents/static-reviewer.md is missing or its tools line changed.");
			}
		} catch (error) {
			return block(`its definition could not be checked (${String(error).split("\n")[0]}).`);
		}
	});
}
