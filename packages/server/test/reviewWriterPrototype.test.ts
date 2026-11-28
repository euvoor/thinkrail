import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewComment, Workspace } from "@thinkrail/contracts";
import * as agent from "../src/agent";
import * as chat from "../src/host/chatSession";
import { handleRequest } from "../src/host/handlers";
import { saveWorkspaces } from "../src/persistence";
import { addComment, fileReviewSession, getReviewSnapshot } from "../src/reviews";
import { ReviewWriterPrototype } from "./reviewWriterPrototype";

const previousData = process.env.THINKRAIL_DATA_DIR;
let root: string;
let ws: Workspace;
let tracker: ReviewWriterPrototype;
let chats: Set<string>;
let deliveries: string[];
let next: number;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "thinkrail-review-writer-"));
	process.env.THINKRAIL_DATA_DIR = join(root, "data");
	const worktreePath = join(root, "project");
	execFileSync("git", ["init", "-q", "-b", "main", worktreePath]);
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
		{ cwd: worktreePath },
	);
	ws = {
		id: "ws-test",
		projectId: "p1",
		name: "test",
		branch: "main",
		baseBranch: "main",
		worktreePath,
	};
	saveWorkspaces([ws]);
	tracker = new ReviewWriterPrototype(ws);
	chats = new Set(["A", "B"]);
	deliveries = [];
	next = 0;
	spyOn(agent, "ensureSessionAttached").mockImplementation(async (id) => chats.has(id));
	spyOn(chat, "startChatSession").mockImplementation(async () => {
		const sessionId = `new-${++next}`;
		chats.add(sessionId);
		return { sessionId, model: null, thinkingLevel: "medium" };
	});
	const deliver = async (id: string) => {
		deliveries.push(id);
	};
	spyOn(agent, "followUpSession").mockImplementation(deliver);
	spyOn(agent, "promptSession").mockImplementation(deliver);
});

afterEach(() => {
	mock.restore();
	if (previousData === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = previousData;
	rmSync(root, { recursive: true, force: true });
});

function remark(path: string) {
	return addComment({
		workspaceId: ws.id,
		kind: "inline",
		body: "Please check this line.",
		anchor: {
			path,
			side: "worktree",
			selectors: [{ kind: "lineRange", startLine: 1, endLine: 1 }],
		},
	});
}

function send(comment: ReviewComment, sessionId?: string) {
	return handleRequest(
		"review.sendComment",
		{ workspaceId: ws.id, id: comment.id, sessionId },
		{ clientKey: "fixture", reviewFileWriter: tracker.writer.bind(tracker) },
	);
}

test("the first comment reaches B after its edit; a later edit by A keeps the discussion in B", async () => {
	writeFileSync(join(ws.worktreePath, "a.ts"), "one\n");
	await tracker.edit("B", { path: "a.ts", edits: [{ oldText: "one", newText: "two" }] });
	const first = await remark("a.ts");
	expect(await send(first)).toMatchObject({ sessionId: "B", reused: true });
	expect(await fileReviewSession(ws.id, "a.ts")).toBe("B");
	await tracker.edit("A", { path: "a.ts", edits: [{ oldText: "two", newText: "three" }] });
	expect(await send(await remark("a.ts"))).toMatchObject({ sessionId: "B", reused: true });
	expect((await getReviewSnapshot(ws.id)).comments.map((c) => c.sessionId)).toEqual(["B", "B"]);
	expect(deliveries).toEqual(["B", "B"]);
});

test("an explicit destination overrides the writer", async () => {
	await tracker.write("B", { path: "a.ts", content: "hello\n" });
	expect(await send(await remark("a.ts"), "A")).toMatchObject({ sessionId: "A" });
});

test("editing a file outside either chat before sending invalidates the writer", async () => {
	await tracker.write("B", { path: "a.ts", content: "one\n" });
	const draft = await remark("a.ts");
	writeFileSync(join(ws.worktreePath, "a.ts"), "two\n");
	expect(await send(draft)).toMatchObject({ sessionId: "new-1", reused: false });
});

test("a failed edit leaves the file without a new writer", async () => {
	writeFileSync(join(ws.worktreePath, "a.ts"), "original\n");
	await expect(
		tracker.edit("B", { path: "a.ts", edits: [{ oldText: "absent", newText: "changed" }] }),
	).rejects.toThrow();
	expect(await send(await remark("a.ts"))).toMatchObject({ sessionId: "new-1", reused: false });
});

test("a removed chat falls back to a new discussion", async () => {
	await tracker.write("B", { path: "a.ts", content: "one\n" });
	chats.delete("B");
	expect(await send(await remark("a.ts"))).toMatchObject({ sessionId: "new-1", reused: false });
});

test("a batch keeps independent destinations for two files", async () => {
	await tracker.write("B", { path: "b.ts", content: "b\n" });
	await tracker.write("A", { path: "a.ts", content: "a\n" });
	const ids = [(await remark("b.ts")).id, (await remark("a.ts")).id];
	await handleRequest(
		"review.sendBatch",
		{ workspaceId: ws.id, commentIds: ids },
		{ clientKey: "fixture", reviewFileWriter: tracker.writer.bind(tracker) },
	);
	expect(await fileReviewSession(ws.id, "a.ts")).toBe("A");
	expect(await fileReviewSession(ws.id, "b.ts")).toBe("B");
	expect(deliveries.sort()).toEqual(["A", "B"]);
});

test("a send without the prototype keeps its default destination", async () => {
	await tracker.write("B", { path: "a.ts", content: "one\n" });
	const draft = await remark("a.ts");
	expect(
		await handleRequest(
			"review.sendComment",
			{ workspaceId: ws.id, id: draft.id },
			{ clientKey: "fixture" },
		),
	).toMatchObject({ sessionId: "new-1", reused: false });
});

test("a later confirmed edit before the first send selects the second writer", async () => {
	await tracker.write("A", { path: "a.ts", content: "one\n" });
	await tracker.edit("B", { path: "a.ts", edits: [{ oldText: "one", newText: "two" }] });
	expect(await send(await remark("a.ts"))).toMatchObject({ sessionId: "B", reused: true });
});

test("an anchorless review stays independent of file edits", async () => {
	await tracker.write("B", { path: "a.ts", content: "one\n" });
	const draft = await addComment({
		workspaceId: ws.id,
		kind: "review",
		anchor: null,
		body: "Consider the whole change.",
	});
	expect(await send(draft)).toMatchObject({ sessionId: "new-1", reused: false });
});
