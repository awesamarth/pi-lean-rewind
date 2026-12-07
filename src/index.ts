// File rewind for Pi's own /tree (double Escape). Before each agent run the work tree is snapshotted into a hidden
// git ref, keyed by the conversation point the run starts from. When /tree moves the conversation to a point that
// has a snapshot, one question offers to put the files back as they were there. No tools, no prompt cost.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { apply, changes, GitError, load, prune, record, snapshotTree, workTree } from "./git.ts";

const NAMESPACE = "refs/pi-lean-rewind";
const KEEP_DAYS = 30;
const ROOT_KEY = "root";

export default function (pi: ExtensionAPI) {
	let root: string | undefined;
	let ref = "";
	let snapshots = new Map<string, string>(); // conversation point -> tree
	let warned = false;

	const warn = (ctx: ExtensionContext, error: unknown) => {
		if (warned || !ctx.hasUI) return;
		warned = true;
		ctx.ui.notify(`Rewind snapshots off: ${error instanceof GitError ? error.message : String(error)}`, "warning");
	};

	/** The conversation point a run starts from: the entry before the user message that starts it. */
	const startKey = (ctx: ExtensionContext): string => {
		const leaf = ctx.sessionManager.getLeafId();
		const entry = leaf ? ctx.sessionManager.getEntry(leaf) : undefined;
		const isUser = entry?.type === "message" && (entry as { message?: { role?: string } }).message?.role === "user";
		return (isUser ? entry!.parentId : leaf) ?? ROOT_KEY;
	};

	/**
	 * Snapshot for a conversation point. Files only change while the agent works, so entries that are not agent steps
	 * (user and system messages, model changes, branch summaries, labels) share the snapshot of the point before them.
	 * A point in the middle of a run has none: files there were never captured.
	 */
	const snapshotFor = (ctx: ExtensionContext, leaf: string | null): string | undefined => {
		let id: string | null | undefined = leaf;
		for (let hops = 0; hops < 50; hops++) {
			const key = id ?? ROOT_KEY;
			if (snapshots.has(key)) return snapshots.get(key);
			if (!id) return undefined;
			const entry = ctx.sessionManager.getEntry(id) as { type?: string; parentId: string | null; message?: { role?: string } } | undefined;
			const role = entry?.type === "message" ? entry.message?.role : undefined;
			if (!entry || role === "assistant" || role === "toolResult") return undefined;
			id = entry.parentId;
		}
		return undefined;
	};

	const save = async (key: string): Promise<string> => {
		const tree = await snapshotTree(root!);
		if (snapshots.get(key) !== tree) await record(root!, ref, tree, key);
		snapshots.set(key, tree);
		return tree;
	};

	pi.on("session_start", async (_event, ctx) => {
		root = await workTree(ctx.cwd);
		snapshots = new Map();
		if (!root) return;
		ref = `${NAMESPACE}/${ctx.sessionManager.getSessionId()}`;
		await prune(root, NAMESPACE, KEEP_DAYS);
		snapshots = await load(root, ref);
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (!root) return;
		try {
			await save(startKey(ctx));
		} catch (error) {
			warn(ctx, error);
		}
	});

	pi.on("session_tree", async (event, ctx) => {
		if (!root || event.fromExtension || !ctx.hasUI) return;
		const target = snapshotFor(ctx, event.newLeafId);
		if (!target) return;
		try {
			// The current files become the snapshot for where we came from, so going back there offers them again.
			const current = await save(event.oldLeafId ?? ROOT_KEY);
			const change = await changes(root, target, current);
			const paths = [...change.write, ...change.remove];
			if (!paths.length) return;
			const shown = paths.slice(0, 3).join(", ") + (paths.length > 3 ? `, +${paths.length - 3} more` : "");
			const restore = `Restore files to that point (${paths.length} changed: ${shown})`;
			const choice = await ctx.ui.select("Files changed since then", [restore, "Keep current files"]);
			if (choice !== restore) return;
			await apply(root, target, change);
			ctx.ui.notify(`Restored ${paths.length} file${paths.length === 1 ? "" : "s"}. Rewind again to the later point to get them back.`, "info");
		} catch (error) {
			ctx.ui.notify(`Rewind failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	});
}
