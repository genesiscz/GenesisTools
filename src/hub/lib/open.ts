import { resolve } from "node:path";
import { ensureFaceReady, openFace } from "@app/macos/lib/permissions/part-readiness";
import { type HubLinkQuery, routerLink, schemeLink } from "@genesiscz/utils/browser-router/router-link";
import { logger } from "@genesiscz/utils/logger";
import { genesisAppBundlePath } from "@genesiscz/utils/macos/genesis-app";
import { expandTilde } from "@genesiscz/utils/paths";
import { hubStatus } from "./proposal";

export const HUB_MODES = [
    "sessions",
    "worktrees",
    "prs",
    "inbox",
    "timeline",
    "agents",
    "usage",
    "work",
    "ask",
] as const;
export type HubMode = (typeof HUB_MODES)[number];
export const HUB_TABS = ["transcript", "changes", "files", "decisions"] as const;
export type HubTab = (typeof HUB_TABS)[number];
/** The Usage mode's sections (`HubUsageSection` in Parts/Hub/Usage/HubUsageModel.swift). */
export const HUB_USAGE_SECTIONS = [
    "limits",
    "calls",
    "spend",
    "waste",
    "attribution",
    "efficiency",
    "plans",
    "agents",
    "session",
] as const;
export type HubUsageSection = (typeof HUB_USAGE_SECTIONS)[number];

export interface OpenHubOptions {
    mode?: HubMode;
    session?: string;
    /**
     * Open this agent in the Agents mode: a Claude agent id (`aE-sharedkit-4743…`) or a codex/grok
     * worker name. With `session` it is looked up under that parent; alone, the hub searches every
     * parent. The hub switches to the Agents mode itself.
     */
    agent?: string;
    /** `42`, `#42`, or with its project: `group/app#42`, `app!12` (numbers repeat across projects), or a PR page URL. */
    pr?: string;
    /** With `pr`: this repo-relative file opens in that PR's review. */
    reveal?: string;
    /**
     * A commit sha (7 to 40 hex characters, a prefix is enough), or `<from>..<to>`: a run of commits with both
     * ends included. With `pr` it is selected in that PR's review; without it, `repo` names its project and it
     * opens in the Worktrees mode's diff.
     */
    commit?: string;
    /** With `commit` and no `pr`: the commit's project, a checkout path or its forge path (`owner/repo`). */
    repo?: string;
    /** Opens the Worktrees mode on this checkout folder. */
    worktree?: string;
    /** Opens a Work item by canonical ref, a handoff slot (`h_<id>:t5`), or a legacy task ledger id. */
    work?: string;
    workProject?: string;
    /** Opens the Inbox at this decision or todo card (`d_3_<session>`). */
    decision?: string;
    /** Opens the Inbox at this pending form (`ask_…`). */
    question?: string;
    tab?: HubTab;
    /** The session list filter, which also searches every project's history. */
    filter?: string;
    /** Opens the command palette with this text ("gt pr 424"). */
    palette?: string;
    /** Opens find in files with this query. */
    find?: string;
    /** Opens the transcript search over every session (⌥⌘F) with this text. */
    sessionSearch?: string;
    /** Opens the Today digest (⌥⌘D). */
    digest?: boolean;
    /** Opens the notification rules panel. */
    rules?: boolean;
    /** Opens the ⌘⇧P prompt picker. */
    prompts?: boolean;
    /** Opens the handoff composer for `session` (or the selected session). */
    handoff?: boolean;
    /** Opens the Usage mode at this section. */
    usageSection?: HubUsageSection;
    /** With the "calls" section: only this tool's calls (its name in the call log, "clips"). */
    usageTool?: string;
    /** Opens the Usage mode at this session's analysis. */
    usageSession?: string;
    /** With `usageSession`: its harness (`claude`, `codex`, `grok`) when known. */
    usageHarness?: string;
    /** Opens the Usage mode with these accounts' lanes selected: an id, `provider/name` or a name. */
    usageAccounts?: string[];
    /** Opens the Usage mode with every account, dropping a selection the running hub had. */
    usageAllAccounts?: boolean;
    /** Who asked for this place, for the hub's history: `user`, `agent` or `link` (the hub's default). */
    actor?: string;
    /** Why the place was opened; the history list shows it under the place. */
    note?: string;
    /** The agent session that asked for it. */
    from?: string;
    /** The history entry `tools hub nav open` already stored, so the hub updates it instead of adding one. */
    nav?: string;
    /** false keeps the window behind whatever is in front (`--no-activate`). */
    activate?: boolean;
    /** false never builds; a missing or stale app is then an error. */
    build?: boolean;
    /** With `build: false`: an app older than its Swift sources still opens (a browser click must not wait on a build). */
    staleOk?: boolean;
    onStep?: (message: string) => void;
    /** Live progress of the app build's `swift build` step (`BuildAppOptions.onProgress`). */
    onProgress?: (message: string) => void;
}

/** The options a hub link carries (`hubUrl`, `--print-url`): every place, never a build or focus choice. */
export type HubLinkOptions = Pick<
    OpenHubOptions,
    | "mode"
    | "session"
    | "agent"
    | "pr"
    | "reveal"
    | "repo"
    | "commit"
    | "tab"
    | "filter"
    | "worktree"
    | "work"
    | "workProject"
    | "decision"
    | "question"
    | "usageSection"
    | "usageTool"
    | "usageSession"
    | "usageHarness"
    | "usageAccounts"
    | "usageAllAccounts"
    | "actor"
    | "note"
    | "from"
    | "nav"
>;

export interface OpenHubResult {
    built: boolean;
    reason?: string;
    args: string[];
}

/** Explicit relative checkouts are relative to the CLI caller, not the app's Launch Services cwd. */
function repoTarget(repo: string): string {
    return /^\.{1,2}(?:[/\\]|$)/.test(repo) ? resolve(repo) : repo;
}

/**
 * A worktree flag as the app compares it: `cleanup` and `cleanup-blocked` stay; a path is made absolute against the
 * caller's folder (the app's own folder is `/`), with `~` expanded and a trailing slash gone. The app resolves symlinks
 * and the checkout's top folder itself (`/tmp` is `/private/tmp` to git).
 */
export function worktreeTarget(worktree: string): string {
    return worktree === "cleanup" || worktree === "cleanup-blocked" ? worktree : resolve(expandTilde(worktree));
}

/** The `GenesisTools --hub` arguments for these options (see Sources/Hub/HubWindow.swift). */
export function hubArgs(options: OpenHubOptions): string[] {
    const args = ["--hub"];

    if (options.mode) {
        args.push("--mode", options.mode);
    }

    if (options.session) {
        args.push("--session", options.session);
    }

    if (options.agent) {
        args.push("--agent", options.agent);
    }

    if (options.pr !== undefined) {
        args.push("--pr", options.pr);

        if (options.reveal) {
            args.push("--reveal", options.reveal);
        }
    }

    if (options.repo) {
        args.push("--repo", repoTarget(options.repo));
    }

    if (options.commit) {
        args.push("--commit", options.commit);
    }

    if (options.worktree) {
        args.push("--worktree", worktreeTarget(options.worktree));
    }

    if (options.tab) {
        args.push("--tab", options.tab);
    }

    for (const [flag, value] of [
        ["--work", options.work],
        ["--work-project", options.workProject],
        ["--decision", options.decision],
        ["--question", options.question],
    ] as const) {
        if (value) {
            args.push(flag, value);
        }
    }

    for (const [flag, value] of [
        ["--filter", options.filter],
        ["--palette", options.palette],
        ["--find", options.find],
        ["--session-search", options.sessionSearch],
    ] as const) {
        if (value !== undefined) {
            args.push(flag, value);
        }
    }

    if (options.usageSection) {
        args.push("--usage-section", options.usageSection);
    }

    if (options.usageTool) {
        args.push("--usage-tool", options.usageTool);
    }

    if (options.usageSession) {
        args.push("--usage-session", options.usageSession);

        if (options.usageHarness) {
            args.push("--usage-harness", options.usageHarness);
        }
    }

    for (const account of options.usageAccounts ?? []) {
        args.push("--usage-account", account);
    }

    if (options.usageAllAccounts) {
        args.push("--usage-all-accounts");
    }

    if (options.digest) {
        args.push("--digest");
    }

    if (options.rules) {
        args.push("--rules");
    }

    if (options.prompts) {
        args.push("--prompts");
    }

    if (options.handoff) {
        args.push("--handoff");
    }

    for (const [flag, value] of [
        ["--actor", options.actor],
        ["--note", options.note],
        ["--from", options.from],
        ["--nav", options.nav],
    ] as const) {
        if (value) {
            args.push(flag, value);
        }
    }

    if (options.activate === false) {
        args.push("--no-activate");
    }

    return args;
}

/**
 * The same target as a link: `genesis-tools://hub?session=<parent>&agent=<child>`, with `mode`,
 * `pr`, `reveal`, `repo`, `commit`, `tab`, `filter` and `worktree` as further query items (keys of
 * `HubRequest.linkKeys` in the app). A link without `worktree` and `reveal` lost them: `--print-url`
 * named neither. A commit link: `?pr=owner%2Frepo%2342&commit=<sha>` (or `<from>..<to>`), or `?repo=<path>&commit=<sha>`.
 */
export function hubUrl(options: HubLinkOptions): string {
    // The link itself is built in the router utils, beside its https twin, so the two cannot drift.
    return schemeLink({ preset: "genesis-hub", action: "open", data: hubLinkData(options) });
}

/**
 * The link to print for a place (`--print-url`): the https link where the router serves `/hub` on this Mac, as the
 * agents' rule writes it, else the app's own `genesis-tools://hub?…` (`hubUrl`).
 */
export function hubPrintUrl(options: HubLinkOptions): string {
    const data = hubLinkData(options);
    return routerLink({
        preset: "genesis-hub",
        action: "open",
        data,
        fallback: () => schemeLink({ preset: "genesis-hub", action: "open", data }),
    }).result;
}

function hubLinkData(options: HubLinkOptions): HubLinkQuery {
    // Every link key is named here, so a key added to HUB_LINK_KEYS does not compile until it is filled.
    const query: { [K in keyof Required<HubLinkQuery>]: HubLinkQuery[K] } = {
        mode: options.mode,
        session: options.session,
        agent: options.agent,
        pr: options.pr,
        reveal: options.reveal,
        repo: options.repo ? repoTarget(options.repo) : undefined,
        commit: options.commit,
        tab: options.tab,
        filter: options.filter,
        worktree: options.worktree ? worktreeTarget(options.worktree) : undefined,
        work: options.work,
        "work-project": options.workProject,
        decision: options.decision,
        question: options.question,
        "usage-section": options.usageSection,
        "usage-tool": options.usageTool,
        "usage-session": options.usageSession,
        "usage-harness": options.usageSession ? options.usageHarness : undefined,
        "usage-account": options.usageAccounts,
        "usage-all-accounts": options.usageAllAccounts ? "1" : undefined,
        actor: options.actor,
        note: options.note,
        from: options.from,
        nav: options.nav,
    };
    return query;
}

/** The hub's own reason beyond its part: an installed build that predates the review window's resources. */
function hubResourcesReason(): string | undefined {
    const hub = hubStatus();
    return hub.available ? undefined : hub.reason;
}

/**
 * Builds GenesisTools.app when it is missing or stale, then starts the hub through Launch Services
 * (`open -n`), so the hub lives in the login session rather than under this terminal. A hub that
 * already runs takes the arguments and comes forward instead of a second window opening.
 */
export async function openHub(options: OpenHubOptions): Promise<OpenHubResult> {
    const readiness = await ensureFaceReady("--hub", {
        build: options.build === false ? "refuse" : "allow",
        stale: options.build === false && options.staleOk === true ? "accept" : "rebuild",
        check: hubResourcesReason,
        onStep: options.onStep,
        onProgress: options.onProgress,
    });

    if (!readiness.ready) {
        throw new Error(`${readiness.sentence} (or run without --no-build)`);
    }

    const args = hubArgs(options);
    const openArgs = ["-n", ...(options.activate === false ? ["-g"] : []), genesisAppBundlePath(), "--args", ...args];
    logger.info({ openArgs }, "hub open: open");
    openFace(openArgs);
    return { built: readiness.built, reason: readiness.reason, args };
}
