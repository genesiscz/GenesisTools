/** The files folded or opened against their default: `<row>|<call>|<path>`, the newest 500. */
export type FlippedFiles = string[];

/**
 * The session's answer to `files only (everywhere)`: true folds every diff block to its file names, false opens
 * them, null leaves it to `mods.diff.filesOnly`.
 */
export type FoldAll = boolean | null;

/** The git-sync calls whose hidden diff the person opened: `<row>|<call>`, the newest 500. */
export type ShownCalls = string[];

/**
 * The diffs the person opened past `mods.diff.foldAfterLines`: a Write or Edit row's `tool_use_id`, or a shell
 * block's file as `<row>|<call>|<path>`; the newest 500.
 */
export type WholeDiffs = string[];

/** One option of a decision: its letter and its text. */
export interface DecisionOption {
    letter: string;
    text: string;
}

/** A `❓ DECISION N` the assistant asked and nobody answered or replaced yet. */
export interface OpenDecision {
    n: number;
    title: string;
    options: DecisionOption[];
    /** The ask takes any set of its options (set only when true). */
    multiple?: boolean;
}

/** The open decisions `/decisions` lists, as last read from the session's messages. */
export type OpenDecisions = OpenDecision[];

/** What the person staged per decision number: `a)` for an option, or their own words. */
export type StagedDecisions = Record<string, string>;

/** One CI check of a pull request. */
export interface BandCheck {
    name: string;
    verdict: "pass" | "fail" | "pending";
    /** What the check said about itself (`Deployment was blocked`); empty when it said nothing. */
    description: string;
    /** Its page: the run, or the status's target. */
    link: string;
}

/** One pull request the git band shows. */
export interface BandPr {
    number: number;
    title: string;
    url: string;
    state: string;
    draft: boolean;
    passed: number;
    failed: number;
    pending: number;
    checks: BandCheck[];
    /** `/mod-git pr add` keeps it in the checkout's row whatever branch is checked out. */
    tracked: boolean;
    /** The PR of the branch the checkout has checked out. */
    own: boolean;
    /** Taken out of the band by the sidebar's `hide`; the sidebar still lists it. */
    hidden: boolean;
    /** The branch of an earlier PR: one this session made or worked on in the checkout, now not checked out there. */
    from?: string;
}

/** One checkout's row of the git band, as the last refresh found it. */
export interface GitBand {
    /** The checkout's git root. */
    root: string;
    /** Why the band shows it: added by hand, worked in by the session, or the session's own folder. */
    why: "added" | "worked" | "folder";
    at: number;
    branch: string;
    ahead: number;
    behind: number;
    dirty: number;
    /** Lines added and removed in tracked files against HEAD, staged and unstaged together. */
    added: number;
    removed: number;
    prs: BandPr[];
    /** The main checkout it belongs to: the root itself, or for a linked worktree the folder that holds its `.git`. */
    repo?: string;
    /** The worktree folder is gone; the branch and its PRs are read from the main checkout (`mods.git.earlier`). */
    gone?: boolean;
}

/** The git band of this session, one row per checkout it shows; empty until the first refresh. */
export type GitBandRows = GitBand[];

/** `/mod-git on|off` for this session; `null` follows `mods.git.enabled`. */
export type GitBandSwitch = boolean | null;

/** One session whose prompt cache runs out soon, as the cache band shows it. */
export interface CacheRow {
    sessionId: string;
    label: string;
    expiresAt: number;
    own: boolean;
    /** The session compacted after its last turn: its next prompt starts a new, small context, so no countdown. */
    compacted: boolean;
    /** When it compacted, while `compacted`. */
    compactedAt?: number;
}

/** The rows of the cache band: this session's, then other sessions under the warning threshold. */
export type CacheRows = CacheRow[];

/** The last /tmp reading: KB of this session's scratch folder and free KB on the system disk. */
/** A git worktree this session made or holds: where it is, where it came from, its branch, changes, lock and size. */
export interface SessionWorktree {
    path: string;
    /** `subagent: <description>`, `made in its scratch folder` or `locked to this session`. */
    source: string;
    branch: string;
    changes: number;
    isLocked: boolean;
    kb: number | null;
}

/** A folder and its size in KB (`null` when `du` failed). */
export interface SizedFolder {
    path: string;
    kb: number | null;
}

export interface TmpReading {
    at: number;
    scratch: SizedFolder;
    /** Claude Code's task output for the session; an empty path when it could not be named. */
    tasks: SizedFolder;
    worktrees: SessionWorktree[];
    freeKb: number | null;
}

export type TmpUsage = TmpReading | null;

/** A subagent this session spawned, as `agent.spawn` answered: its model, what it was for, when it started. */
export interface SpawnedAgent {
    model: string;
    description: string;
    at: number;
}

export type SpawnedAgents = Record<string, SpawnedAgent>;

/** What the hooks handed the model, per loop (`main` or a subagent id summed as `agents`). */
export interface HookCount {
    fires: number;
    chars: number;
}

/** The hook ledger: what settings hooks injected this session, and what the dedupe dropped as a repeat. */
export interface HookLedger {
    main: HookCount;
    agents: HookCount;
    byEvent: Record<string, HookCount>;
    dropped: HookCount;
}

/** When each tool call started (epoch ms), by its `tool_use_id`: one member per drawn row. */
export type CallStartedAt = number;

/** One tool call a code-mode script made, as the code-mode mod keeps it (`codemode.tsx`). */
export interface ScriptCall {
    id: string;
    tool: string;
    /** The n-th call of the script with this tool and input: 1 for the first, 4 for the fourth `date`. */
    nth: number;
    /** A Read of 1 or 2 lines: a "does this file exist" check. */
    probe: boolean;
    failed: boolean;
    /** A one-line probe whose Read said the file does not exist; a denied or otherwise failed probe is only `failed`. */
    missing?: boolean;
    done: boolean;
    /** The part of the script it belongs to; a call that breaks the fold ends its part. Missing before 2026-12-07: 0. */
    segment?: number;
    /** What it did, whole: the command, the path, the pattern. */
    label?: string;
    /** The file it read or wrote, whole. */
    path?: string;
    /** It always draws as a row of its own and ends a part of the fold (`mods.codemode.breaks`). */
    breaks?: boolean;
    /** The first edit of the run this edit joined: the same file, one edit after another. It draws no row. */
    runOf?: string;
}

/** The counts of one part of a script: the calls between two calls that break the fold, those calls not counted. */
export interface ScriptPart {
    total: number;
    failed: number;
    probes: number;
    missing: number;
    /** Paths of failed probes, the first three. */
    missingNames: string[];
    byTool: Record<string, number>;
    topRepeat?: { label: string; count: number };
}

/** What the mod knows of one code-mode script: the script the loop sent last, and the calls made since. */
export interface ScriptFacts {
    id: string;
    /** `main` or the subagent's id. */
    loop: string;
    /** When its first call started (epoch ms). */
    at: number;
    description: string;
    total: number;
    failed: number;
    probes: number;
    missing: number;
    /** Paths of failed probes, the first three. */
    missingNames: string[];
    byTool: Record<string, number>;
    /** The calls in start order, the first 400. */
    calls: ScriptCall[];
    /** The call repeated most, with its count, once it ran twice. */
    topRepeat?: { label: string; count: number };
    /** How many calls broke the fold so far: the part the next call belongs to. */
    breaks?: number;
    /** The counts of each part, in order. Missing before 2026-12-07: the whole script is one part. */
    segments?: ScriptPart[];
    /**
     * The script's code, its first 500 lines and 64 KB, kept with the facts so the header shows it after a reload of
     * the mods. Missing before 2026-12-09: the code lived only in memory, and every reload lost it.
     */
    code?: string;
    /** The line count of the whole code, when `code` holds only its start. */
    codeLineCount?: number;
}

/** The script ids whose folded rows the person opened with `show`; the newest 200. */
export type OpenScripts = string[];

declare module "claude-code" {
    interface PluginState {
        "genesis-tools-mods": {
            flipped: FlippedFiles;
            foldAll: FoldAll;
            shown: ShownCalls;
            whole: WholeDiffs;
            callAt: import("claude-code").StateFamily<CallStartedAt>;
            codeScript: import("claude-code").StateFamily<ScriptFacts>;
            codeCall: import("claude-code").StateFamily<string>;
            /** A script's revision: each write of its facts sets a new one, so a row that reads it draws again. */
            codeRev: import("claude-code").StateFamily<number>;
            /** Counts the redraws that leave the transcript's rows alone: the band, the panes and the spinner read it. */
            bandTick: number;
            openScripts: OpenScripts;
            /** The script ids whose code the person opened with the `code` button; the newest 200. */
            codeOpen: OpenScripts;
            codeMore: OpenScripts;
            /** The script calls whose result the person opened with a click on the row; the newest 200. */
            resultOpen: OpenScripts;
            /** The opened results the person asked to see whole (`more lines`, `whole output`); the newest 200. */
            resultWhole: OpenScripts;
            /** The thinking rows and messages the person opened past their head lines; the newest 300. */
            openRows: string[];
            /** Each script's lead row: the call id that carries its summary (the first row Claude Code drew on its own). */
            leadRows: Record<string, string>;
        };
    }
}
