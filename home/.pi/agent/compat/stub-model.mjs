// Minimal OpenAI-compatible chat-completions stub for compatibility tests. No real model is involved.
// startStub(respond) -> { url, requests, close }. respond(req, n) returns { text?, tools?: [{name, args}] }.
import http from "node:http";

export function startStub(respond = () => ({ text: "OK" })) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", async () => {
			if (req.method === "GET") {
				res.setHeader("content-type", "application/json");
				return res.end(JSON.stringify({ object: "list", data: [{ id: "stub", object: "model" }] }));
			}
			let json = {};
			try { json = JSON.parse(body); } catch {}
			const sys = JSON.stringify((json.messages ?? []).filter((m) => m.role === "system" || m.role === "developer"));
			const rec = {
				n: requests.length, headers: req.headers, body: json, system: sys,
				isSummary: /context summarization assistant/.test(sys),
				toolNames: (json.tools ?? []).map((t) => t.function?.name ?? t.name),
			};
			requests.push(rec);
			let out;
			try { out = respond(rec, rec.n) ?? { text: "OK" }; } catch (e) { out = { text: `stub error ${e}` }; }
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const chunk = (delta, finish = null, extra = {}) =>
				res.write(`data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", model: json.model ?? "stub", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
			chunk({ role: "assistant", content: "" });
			if (out.text) chunk({ content: out.text });
			if (out.stream) {
				// A long answer sent in pieces; stops when the client hangs up (an interrupted generation).
				rec.streamed = 0; rec.aborted = false;
				res.on("close", () => { if (!res.writableEnded) rec.aborted = true; });
				const { piece, count, delay = 5 } = out.stream;
				for (let i = 0; i < count && !res.destroyed && !rec.aborted; i++) { chunk({ content: piece }); rec.streamed++; await new Promise((r) => setTimeout(r, delay)); }
			}
			(out.tools ?? []).forEach((t, i) =>
				chunk({ tool_calls: [{ index: i, id: `call_${rec.n}_${i}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args ?? {}) } }] }));
			chunk({}, out.tools?.length ? "tool_calls" : "stop");
			res.write(`data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: out.usage ?? 1000, completion_tokens: 20, total_tokens: (out.usage ?? 1000) + 20 } })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () =>
			resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
