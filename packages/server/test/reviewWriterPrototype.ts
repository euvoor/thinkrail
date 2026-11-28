import { type BigIntStats, constants } from "node:fs";
import { access, mkdir, open, readFile } from "node:fs/promises";
import {
	createEditTool,
	createWriteTool,
	type EditToolInput,
	type WriteToolInput,
} from "@earendil-works/pi-coding-agent";
import type { Workspace } from "@thinkrail/contracts";
import { resolveWorktreeFile, workspaceRelativePath } from "../src/fs";
import { hashContent } from "../src/reviews";

function revision(stat: BigIntStats): string {
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

interface LastWrite {
	sessionId: string;
	revision: string;
	hash: string;
}

type FileWrite = (path: string, content: string) => Promise<void>;

export class ReviewWriterPrototype {
	private readonly writers = new Map<string, LastWrite>();

	private readonly workspace: Workspace;

	constructor(workspace: Workspace) {
		this.workspace = workspace;
	}

	private async capture(sessionId: string, execute: (write: FileWrite) => Promise<unknown>) {
		let completed: { path: string; write: LastWrite } | undefined;
		await execute(async (path, content) => {
			const file = await open(path, "w");
			try {
				await file.writeFile(content, "utf8");
				const stat = await file.stat({ bigint: true });
				if (
					workspaceRelativePath(this.workspace.worktreePath, path) &&
					stat.isFile() &&
					stat.size <= 1024n * 1024n
				) {
					completed = {
						path,
						write: { sessionId, revision: revision(stat), hash: hashContent(content) },
					};
				}
			} finally {
				await file.close();
			}
		});
		if (completed) this.writers.set(completed.path, completed.write);
	}

	edit(sessionId: string, args: EditToolInput) {
		return this.capture(sessionId, (writeFile) =>
			createEditTool(this.workspace.worktreePath, {
				operations: {
					readFile,
					writeFile,
					access: (path) => access(path, constants.R_OK | constants.W_OK),
				},
			}).execute("edit", args),
		);
	}

	write(sessionId: string, args: WriteToolInput) {
		return this.capture(sessionId, (writeFile) =>
			createWriteTool(this.workspace.worktreePath, {
				operations: {
					writeFile,
					mkdir: async (path) => {
						await mkdir(path, { recursive: true });
					},
				},
			}).execute("write", args),
		);
	}

	async writer(workspace: Workspace, relativePath: string): Promise<string | undefined> {
		if (
			workspace.id !== this.workspace.id ||
			workspace.worktreePath !== this.workspace.worktreePath
		)
			return;
		try {
			const path = resolveWorktreeFile(workspace.id, relativePath);
			const known = this.writers.get(path);
			if (!known) return undefined;
			const file = await open(
				path,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				const stat = await file.stat({ bigint: true });
				if (!stat.isFile() || revision(stat) !== known.revision) return;
				const hash = hashContent(await file.readFile());
				if (hash === known.hash && revision(await file.stat({ bigint: true })) === known.revision) {
					return known.sessionId;
				}
				return undefined;
			} finally {
				await file.close();
			}
		} catch {
			return;
		}
	}
}
