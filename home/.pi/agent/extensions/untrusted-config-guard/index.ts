/**
 * untrusted-config-guard — stop Pi before an untrusted repository's pi-essentials config can act.
 *
 * pi-essentials applies <cwd>/.pi/pi-essentials.json regardless of project trust. That file can
 * enable MCP, and an "eager" server in the repository's .mcp.json then runs at session start.
 *
 * This runs at extension load: user extensions load before package extensions, and no session
 * starts until all have loaded. Throwing would only be logged on reload, so it exits.
 * Not covered: `pi -ne -e <pi-essentials>`, where extensions are loaded by hand.
 *
 * It also refuses changes when decision-latch is not running. A broken extension stops Pi at startup, but after
 * /reload, or when its file is missing or disabled, Pi goes on without it. The missing guard cannot say so itself.
 */
import { type ExtensionAPI, getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { refusal } from "./logic.ts";

export default function untrustedConfigGuard(pi: ExtensionAPI) {
	const cwd = process.cwd(); // the same directory pi-essentials reads
	const reason = refusal(cwd, process.argv, () => new ProjectTrustStore(getAgentDir()).get(cwd));
	if (reason) {
		process.stderr.write(`${reason}\n`);
		process.exit(1);
	}
	pi.on("tool_call", (event) => {
		if (["read", "grep", "find", "ls"].includes(event.toolName)) return;
		const latch = { alive: false };
		pi.events.emit("decision-latch:check", latch); // answered before emit returns
		if (!latch.alive) return { block: true, reason: "The decision hold (extensions/decision-latch) is not running, so only read, grep, find and ls are allowed. Tell the user: repair or restore it, then use /reload." };
	});
}
