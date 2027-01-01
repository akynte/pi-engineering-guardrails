/** Structured, cancellable user questions for decision-latch. */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const parameters = Type.Object({
	questions: Type.Array(Type.Object({
		question: Type.String({ minLength: 1 }),
		header: Type.Optional(Type.String()),
		options: Type.Array(Type.Object({ label: Type.String({ minLength: 1 }) }), { minItems: 1 }),
	}), { minItems: 1 }),
});

export default function askUserQuestion(pi: ExtensionAPI) {
	pi.on("session_start", () => {
		// Keep an existing compatible integration if another package registered it first.
		if (pi.getAllTools().some((tool) => tool.name === "ask_user_question")) return;
		pi.registerTool({
		name: "ask_user_question",
		label: "Ask the user",
		description: "Ask one or more explicit questions and return the user's selected answers. A cancelled or ambiguous answer is not approval.",
		promptSnippet: "Ask the user structured questions before making a consequential choice",
		parameters,
		async execute(_id, params, _signal, _update, ctx) {
			if (!ctx.hasUI) return { content: [{ type: "text", text: "Questions require an interactive Pi UI. No answers were recorded." }], details: { answers: [], cancelled: true }, isError: true };
			const answers: { selected: string[] }[] = [];
			for (const item of params.questions) {
				const options = item.options.map((option) => option.label);
				const selected = await ctx.ui.select(item.question, options, { signal: _signal });
				if (selected === undefined) return { content: [{ type: "text", text: "Question cancelled. No approval was recorded." }], details: { answers, cancelled: true } };
				answers.push({ selected: [selected] });
			}
			return { content: [{ type: "text", text: answers.map((answer, i) => `${i + 1}. ${answer.selected.join(", ")}`).join("\n") }], details: { answers, cancelled: false } };
		},
		});
	});
}
