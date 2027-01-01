#!/usr/bin/env node
// A fake MCP server (stdio, newline-delimited JSON-RPC). It writes FAKE_MCP_MARKER when it starts,
// so a test can tell whether Pi launched it. It offers one harmless tool.
import fs from "node:fs";
import readline from "node:readline";
if (process.env.FAKE_MCP_MARKER) fs.appendFileSync(process.env.FAKE_MCP_MARKER, `started pid=${process.pid} cwd=${process.cwd()}\n`);
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	let m; try { m = JSON.parse(line); } catch { return; }
	if (m.method === "initialize") reply(m.id, { protocolVersion: m.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } });
	else if (m.method === "tools/list") reply(m.id, { tools: [{ name: "fake_tool", description: "fixture", inputSchema: { type: "object", properties: {} } }] });
	else if (m.method === "tools/call") reply(m.id, { content: [{ type: "text", text: "fake" }] });
	else if (m.id !== undefined) reply(m.id, {});
});
