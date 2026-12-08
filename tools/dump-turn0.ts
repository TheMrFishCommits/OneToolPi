/**
 * Measurement helper: dump what pi would send before the first user prompt
 * (system prompt + declared tool definitions), then exit before any model call.
 *
 * Usage: PI_DUMP_FILE=out.json pi -p "x" --no-session -e dump-turn0.ts [other flags]
 */
import { writeFileSync } from "node:fs";

export default function (pi: any) {
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		const active: string[] = pi.getActiveTools();
		const all: any[] = pi.getAllTools();
		const byName = new Map(all.map((t) => [t.name, t]));
		const hidden = new Set<string>(event.systemPromptOptions?.hiddenTools ?? []);
		const declared = active
			.filter((n) => !hidden.has(n))
			.map((n) => byName.get(n))
			.filter(Boolean)
			.map((t) => ({
				name: t.name,
				description: t.description,
				parameters: t.parameters,
				source: t.sourceInfo?.source,
				path: t.sourceInfo?.path,
				exposure: t.exposure,
			}));
		const out = {
			systemPrompt: event.systemPrompt ?? ctx.getSystemPrompt(),
			activeTools: active,
			hiddenTools: [...hidden],
			declaredTools: declared,
			allToolNames: all.map((t) => `${t.name} [${t.sourceInfo?.source ?? "?"}]${t.exposure ? " exposure=" + t.exposure : ""}`),
			contextFiles: (event.systemPromptOptions?.contextFiles ?? []).map((f: any) => f.path),
			skills: (event.systemPromptOptions?.skills ?? []).map((s: any) => s.name ?? s.path),
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
		};
		writeFileSync(process.env.PI_DUMP_FILE ?? "pi-turn0.json", JSON.stringify(out, null, 2), "utf8");
		process.exit(0);
	});
}
