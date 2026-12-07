# pi-lean-rewind

File rewind for [Pi](https://pi.dev)'s own `/tree`. Press Escape twice, pick an earlier message, and get the files back as they were at that point, next to the conversation rewind Pi already does.

```
Files changed since then
→ Restore files to that point (4 changed: b.ts, d.txt, c.ts, +1 more)
  Keep current files
```

```bash
pi install npm:pi-lean-rewind
```

- **Undoes only the agent.** Your own uncommitted edits made before that point stay. Files the agent created are removed, files it deleted come back, including changes made through `bash`.
- **Redo is the same move.** Before restoring, the current files are saved for the point you left, so going back there in `/tree` offers them again.
- **Never touches your git state.** Snapshots are written with a temporary index into hidden refs (`refs/pi-lean-rewind/<session>`): no commits on your branches, no stash entries, nothing staged. Refs older than 30 days are pruned.
- **Survives restarts.** Snapshots live in the repository, so `pi -c` and `/resume` can still rewind.
- **No tools, no prompt cost.** The model never sees it. One snapshot per agent run: about 50 ms in a normal repository, about 150 ms in a 12,000-file one.
- About 220 lines, zero dependencies.

## Details

- A snapshot is taken when the agent starts working, so rewind points are the moments before each of your messages (and the end of each reply). A point in the middle of a reply has no snapshot; Pi rewinds the conversation only.
- Ignored files (`node_modules`, `.env`, build output) are never snapshotted or restored. Untracked files over 10 MB are skipped, and a work tree with more than 5,000 untracked files turns snapshots off (add a `.gitignore`).
- Git repositories only. Elsewhere `/tree` works as usual, without file restore. Submodule contents are not restored.
- `doubleEscapeAction` must be `"tree"` (Pi's default) for Escape twice to open `/tree`; `/tree` itself always works.

## License

MIT
