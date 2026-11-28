import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createEditToolDefinition, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Workspace } from "@thinkrail/contracts";
import {
	configurePiRuntime,
	createSession,
	getSessionMessages,
	promptSession,
	removeSession,
	toWireModel,
} from "../src/agent";
import { handleRequest } from "../src/host/handlers";
import { saveWorkspaces } from "../src/persistence";
import { addComment } from "../src/reviews";
import { ReviewWriterPrototype } from "./reviewWriterPrototype";

test("B edits a file while A is open, then receives its first review in B's transcript", async () => {
	const root = mkdtempSync(join(tmpdir(), "review-chats-"));
	const cwd = join(root, "project");
	const previous = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		THINKRAIL_DATA_DIR: process.env.THINKRAIL_DATA_DIR,
		PI_OFFLINE: process.env.PI_OFFLINE,
	};
	const slot = "thinkrail.test.review-writer.definition";
	const sessions: string[] = [];
	try {
		process.env.PI_CODING_AGENT_DIR = join(root, "pi");
		process.env.THINKRAIL_DATA_DIR = join(root, "data");
		process.env.PI_OFFLINE = "1";
		execFileSync("git", ["init", "-q", "-b", "main", cwd]);
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=t@example.org",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"initial",
			],
			{ cwd },
		);
		const ws: Workspace = {
			id: "ws-review-chat",
			projectId: "p",
			name: "review",
			worktreePath: cwd,
			branch: "main",
			baseBranch: "main",
		};
		saveWorkspaces([ws]);
		writeFileSync(join(cwd, "example.ts"), "before\n");
		const tracker = new ReviewWriterPrototype(ws);
		const definition = createEditToolDefinition(cwd);
		const instrumented: typeof definition = {
			...definition,
			async execute(_id, input, _signal, _update, ctx) {
				await tracker.edit(ctx.sessionManager.getSessionId(), input);
				return { content: [{ type: "text", text: "Edit completed." }], details: undefined };
			},
		};
		Reflect.set(globalThis, Symbol.for(slot), instrumented);
		const extensions = join(process.env.PI_CODING_AGENT_DIR, "extensions");
		mkdirSync(extensions, { recursive: true });
		writeFileSync(
			join(extensions, "review-writer.ts"),
			`export default pi => pi.registerTool(globalThis[Symbol.for(${JSON.stringify(slot)})]);\n`,
		);

		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const faux = createFauxCore({
			provider: "review-fixture",
			api: "review-fixture",
			models: [{ id: "review-fixture" }],
			tokensPerSecond: 2000,
		});
		const model = faux.getModel();
		runtime.registerProvider(faux.provider, {
			api: faux.api,
			baseUrl: "http://faux.local",
			apiKey: "faux",
			streamSimple: faux.streamSimple,
			models: [model],
		});
		configurePiRuntime(runtime);
		const options = { cwd, workspaceId: ws.id, model: toWireModel(model) };
		const a = (await createSession(options)).sessionId;
		sessions.push(a);
		const b = (await createSession(options)).sessionId;
		sessions.push(b);
		expect(a).not.toBe(b);
		const body = "Please revisit this example line.";
		const reviewed = Promise.withResolvers<void>();
		faux.setResponses([
			fauxAssistantMessage("Chat A is open."),
			fauxAssistantMessage(
				fauxToolCall("edit", {
					path: "example.ts",
					edits: [{ oldText: "before", newText: "after" }],
				}),
			),
			fauxAssistantMessage("Edit complete."),
			() => {
				reviewed.resolve();
				return fauxAssistantMessage("Review received.");
			},
		]);
		await promptSession(a, "Stay in this chat.");
		await promptSession(b, "Edit the example file.");
		expect(readFileSync(join(cwd, "example.ts"), "utf8")).toBe("after\n");
		const comment = await addComment({
			workspaceId: ws.id,
			kind: "inline",
			body,
			anchor: {
				path: "example.ts",
				side: "worktree",
				selectors: [{ kind: "lineRange", startLine: 1, endLine: 1 }],
			},
		});
		const sent = await handleRequest(
			"review.sendComment",
			{ workspaceId: ws.id, id: comment.id },
			{ clientKey: "fixture", reviewFileWriter: tracker.writer.bind(tracker) },
		);
		expect(sent).toMatchObject({ sessionId: b, reused: true });
		await reviewed.promise;
		const messages = async (id: string) =>
			JSON.stringify((await getSessionMessages(id, ws.id, cwd)).messages);
		expect(await messages(b)).toContain(body);
		expect(await messages(a)).not.toContain(body);
	} finally {
		for (const id of sessions) await removeSession(id);
		configurePiRuntime(null);
		Reflect.deleteProperty(globalThis, Symbol.for(slot));
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);
