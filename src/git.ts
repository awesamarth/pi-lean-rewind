// Git plumbing for snapshots: a throwaway index seeded from the real one, so the user's index, branches and stash
// are never touched, and unchanged files are not re-hashed.
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdtemp, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Untracked (not ignored) files larger than this are left out of snapshots. */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** More untracked files than this usually means a missing .gitignore; snapshots are skipped. */
const MAX_UNTRACKED = 5000;
const IDENTITY = {
	GIT_AUTHOR_NAME: "pi-lean-rewind",
	GIT_AUTHOR_EMAIL: "pi-lean-rewind@localhost",
	GIT_COMMITTER_NAME: "pi-lean-rewind",
	GIT_COMMITTER_EMAIL: "pi-lean-rewind@localhost",
};

export class GitError extends Error {}

export function git(cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
	return new Promise((done, fail) => {
		const child = execFile(
			"git",
			args,
			{ cwd, env: { ...process.env, ...opts.env }, maxBuffer: 64 << 20 },
			(error, stdout, stderr) => (error ? fail(new GitError(String(stderr || error.message).trim())) : done(stdout)),
		);
		if (opts.input !== undefined) child.stdin?.end(opts.input);
	});
}

/** Top of the work tree containing `cwd`, or undefined outside a (non-bare) git work tree. */
export async function workTree(cwd: string): Promise<string | undefined> {
	try {
		if ((await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") return undefined;
		return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
	} catch {
		return undefined;
	}
}

/** Tree object of the current work tree: tracked and untracked files, without ignored ones. */
export async function snapshotTree(root: string): Promise<string> {
	const untracked = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
	if (untracked.length > MAX_UNTRACKED) {
		throw new GitError(`${untracked.length} untracked files; add a .gitignore to enable rewind snapshots`);
	}
	const big: string[] = [];
	for (const path of untracked) {
		const stat = await lstat(join(root, path)).catch(() => undefined);
		if (stat?.isFile() && stat.size > MAX_FILE_BYTES) big.push(path);
	}
	const dir = await mkdtemp(join(tmpdir(), "pi-lean-rewind-"));
	const index = join(dir, "index");
	try {
		const real = resolve(root, (await git(root, ["rev-parse", "--git-path", "index"])).trim());
		await copyFile(real, index).catch(() => {}); // no index yet in a fresh repo
		const env = { GIT_INDEX_FILE: index };
		const pathspecs = ["--", ".", ...big.map((p) => `:(exclude,literal)${p}`)];
		await git(root, ["add", "-A", ...pathspecs], { env });
		return (await git(root, ["write-tree"], { env })).trim();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Record `tree` under `ref` as a commit whose message is `key`, chained to the ref's previous commit. */
export async function record(root: string, ref: string, tree: string, key: string): Promise<void> {
	const parent = await git(root, ["rev-parse", "--verify", "--quiet", ref]).then((s) => s.trim(), () => "");
	const commit = (
		await git(root, ["commit-tree", "--no-gpg-sign", tree, ...(parent ? ["-p", parent] : []), "-m", key], { env: IDENTITY })
	).trim();
	await git(root, ["update-ref", ref, commit]);
}

/** key -> tree for every snapshot under `ref`; the latest snapshot for a key wins. */
export async function load(root: string, ref: string): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	const log = await git(root, ["log", "--format=%T %s", ref]).catch(() => "");
	for (const line of log.split("\n")) {
		const [tree, key] = [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)];
		if (tree && key && !map.has(key)) map.set(key, tree);
	}
	return map;
}

/** Paths that differ between two trees: files to write from `target`, and files to delete. */
export async function changes(root: string, target: string, current: string): Promise<{ write: string[]; remove: string[] }> {
	const out = await git(root, ["diff", "--no-renames", "--raw", "-z", target, current]);
	const parts = out.split("\0").filter(Boolean);
	const write: string[] = [];
	const remove: string[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		// ":oldmode newmode oldsha newsha status", relative to target -> current.
		const [oldMode, newMode, , , status] = parts[i]!.slice(1).split(" ");
		if (oldMode === "160000" || newMode === "160000") continue; // submodules are left alone
		// A = only in current: delete it. Anything else exists in target: write it back.
		(status === "A" ? remove : write).push(parts[i + 1]!);
	}
	return { write, remove };
}

/** Make the work tree match `target` for the given paths. The real index is not touched. */
export async function apply(root: string, target: string, change: { write: string[]; remove: string[] }): Promise<void> {
	for (const path of change.remove) {
		const full = join(root, path);
		await unlink(full).catch(() => {});
		// Remove directories the deletion left empty.
		for (let dir = dirname(full); dir.startsWith(root) && dir !== root; dir = dirname(dir)) {
			if ((await readdir(dir).catch(() => ["?"])).length) break;
			await rmdir(dir).catch(() => {});
		}
	}
	if (change.write.length) {
		await git(root, ["restore", `--source=${target}`, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], {
			input: `${change.write.join("\0")}\0`,
		});
	}
}

/** Delete snapshot refs under `namespace` last written before `days` ago. */
export async function prune(root: string, namespace: string, days: number): Promise<void> {
	const cutoff = Date.now() / 1000 - days * 86400;
	const refs = await git(root, ["for-each-ref", namespace, "--format=%(refname) %(committerdate:unix)"]).catch(() => "");
	for (const line of refs.split("\n").filter(Boolean)) {
		const [ref, date] = line.split(" ");
		if (Number(date) < cutoff) await git(root, ["update-ref", "-d", ref!]).catch(() => {});
	}
}
