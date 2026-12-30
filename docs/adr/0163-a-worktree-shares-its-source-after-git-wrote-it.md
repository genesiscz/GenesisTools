---
status: Accepted
date: 2026-12-30 01:05
---

# A worktree shares its source files after git wrote them

Git writes every source file of a new linked worktree in full. A worktree of a 790 MB repository takes 790 MB, and most of it is byte for
byte what the main checkout holds. APFS can share those blocks, and an edit on either side stays there.

## Decision

1. **Git writes the files, then `shareTrackedFiles` replaces them with clones of the main checkout's files.** Each clone is compared with the
   file git wrote and dropped when they differ, because the main checkout can hold uncommitted work.
2. **One hook in the user's global git config** (`hook.gt-share-source.*`) does it for every repository, off until the user turns it on. It adds
   no file to a repository and replaces none of its hooks. It leaves everything but a new linked worktree of 20 MB or more alone, and a
   repository that sets `git.worktrees.shareSource` keeps its own choice.
3. **A failure never fails the checkout.** A worktree with its own copy of every file is a good worktree.
4. **Content, mode and modification time stay.** Only the inode is new. A file that changes during the comparison, or that has a second name,
   is left alone, so an older idle worktree can be shared by hand.
5. **Every run leaves a line** in `~/.genesis-tools/git/worktree-share.jsonl`, and `--check` compares each tracked file with git's own hash. It
   fails only for a difference that `git status` does not show.

The cost: `git worktree add` waits for it (0.1 s for 26 MB, 6 s for 718 MB in 14,860 files), and every other branch checkout starts one small
shell script (24 ms).

## Considered

- **A global `core.hooksPath`.** Rejected: it switches off the hooks each repository has.
- **The setting in each repository only.** Kept for a repository that wants its own rule. Rejected as the only way: it needs a file and a hook
  in every repository.
- **Hard links or symbolic links.** Rejected: an edit in the worktree would change the main checkout.
- **Clone `node_modules` for each new worktree too.** Rejected: cloning took 8 to 9 s and `bun install` 6 to 7 s, and Bun already clones from
  its cache. `--dependencies` shares equal files of an existing worktree by hand, for package managers that copy.
