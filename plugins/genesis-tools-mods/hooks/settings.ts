// The `mods` section of the hooks file as this plugin reads it. No engine types here: the CLI's own tests import
// this file outside the plugin's type world. The defaults are generated from `src/agents/lib/hooks/config.ts` into
// `mods-defaults.ts` by scripts/gen-harness-plugin.ts.

import { MODS_DEFAULTS } from "./mods-defaults";

export { MODS_DEFAULTS };

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The `mods` section of the hooks file, one object per feature (`tools agents hooks config set mods.<feature>.<field>`).
 * The CLI keeps the same shape in `src/agents/lib/hooks/config.ts` (`ModsConfig`); this plugin runs outside the
 * repository and cannot import it, so `scripts/gen-harness-plugin.ts` writes the CLI's defaults into `mods-defaults.ts`.
 */
export interface ModsSettings {
    /** `foldAfterLines`: a diff past this many lines draws its first lines and `show all`; 0 never folds. */
    diff: {
        fullDiff: boolean;
        collapseGitSync: boolean;
        bottomRow: boolean;
        filesOnly: boolean;
        foldAfterLines: number;
    };
    idleCompact: { enabled: boolean; minutes: number; minTokens: number };
    agentModel: { enabled: boolean; format: "label" | "short" | "version" };
    /** Read by the CLI's agents panel command (`hooks/agent-row.ts`), not by a hook of this plugin. */
    agentRow: { enabled: boolean; format: "label" | "short" | "version"; effort: boolean };
    decisions: {
        enabled: boolean;
        chip: "any" | "waiting" | "off";
        expand: "waiting" | "all" | "none";
        history: "collapsed" | "shown";
        enter: "stage-then-send" | "stage";
    };
    inbox: { enabled: boolean; chip: "any" | "unread" | "off"; expand: "unread" | "all" | "none" };
    links: { enabled: boolean };
    git: {
        enabled: boolean;
        labels: "full" | "minimal";
        checkouts: number;
        cwd: "touched" | "always";
        expand: "first" | "all" | "none";
        name: "repo-folder" | "repo" | "folder";
        earlier: "show" | "hide";
    };
    askRow: { enabled: boolean };
    /** The local start time of each tool call under `[ask]` (or in its place); `ago` adds `(5m ago)`. */
    toolTime: { enabled: boolean; ago: boolean };
    /** `seconds`: a live time counts in seconds always, or only under a minute (`live.ts`). */
    live: { seconds: "always" | "last-minute" };
    spinner: { enabled: boolean };
    /**
     * Code-mode (REPL) scripts (`codemode.tsx`): `side` where `[ask]` and the time go, `probes` how a one-line Read
     * draws, `paths` relative or absolute, `fold` and `foldAt` when a script folds to one summary row, `repeatAt`
     * the n-th identical call that gets `×n` (0 off), `spinner` the script on the spinner line, `hint` one note to
     * a loop whose probes keep missing, `errors` a thrown script as one red line, `writes` a script's Write as one
     * line (`mods.diff.scriptWrites` until 2026-12-07; works with `enabled` off), `breaks` which calls always draw
     * as a row and split the fold in two (`shown`: writes, edits, agents and questions; `writes`; `none`), `results` a shown row of a call that did not
     * fail as one line (`line`) or with its result under it (`full`), `openResult` a click on a call's own row opens its
     * result under it (`click`) or does nothing (`off`), `resultLines` how many lines it shows before `more lines`,
     * `codeColors` who colours a script's code: the mod (`mod`, a token keeps its colour on each of its lines) or
     * Claude Code's highlighter (`engine`).
     */
    codemode: {
        enabled: boolean;
        side: "first" | "all" | "none";
        probes: "line" | "full";
        paths: "relative" | "absolute";
        fold: "auto" | "always" | "never";
        foldAt: number;
        repeatAt: number;
        spinner: boolean;
        hint: "once" | "off";
        errors: "line" | "full";
        writes: "full" | "line";
        breaks: "shown" | "writes" | "none";
        results: "line" | "full";
        openResult: "click" | "off";
        resultLines: number;
        rows: "label" | "engine";
        code: "open" | "button" | "summary";
        codeLines: number;
        codeWrap: "cut" | "wrap";
        codeColors: "mod" | "engine";
        mark: "dot" | "none";
    };
    cacheBand: { enabled: boolean; warnMinutes: number; cautionMinutes: number; others: boolean };
    tmpUsage: { enabled: boolean; minutes: number };
    /**
     * `idleMinutes`: once the session did nothing for so long, the timers of the git band and the disk row run every
     * 30 minutes (`pace.ts`), and at once when it works again. 0 never slows them down.
     */
    polls: { idleMinutes: number };
    agentsBand: { enabled: boolean; warnMinutes: number };
    /** `metrics`: each injection also goes to the `tools metrics` spool as `agent-context / hook.injection`. */
    hooks: { tokens: boolean; dedupe: boolean; metrics: boolean };
    /**
     * `readings`: every refresh and reading goes to `mods-log/<feature>.jsonl` too (the git rows of each pass, the
     * session files reading, the answers scans). Commands, failures, the hook ledger and what the links mod changed
     * in a reply are always logged. Each append is a process, and the readings were 90% of them (2026-10-30).
     */
    log: { readings: boolean };
    sidebar: { hints: boolean; feedback: "line" | "toast" | "both"; focus: "command" | "always" | "never" };
    stall: { enabled: boolean; action: "button" | "auto"; minutes: number };
    /**
     * Refuses once a SendMessage to an agent of the session idle for `idleSeconds` (60 to 3600) or more with a context
     * of `minTokens` (20,000 to 2,000,000) or more; `teammates` covers teammates too.
     */
    resumeGuard: { enabled: boolean; idleSeconds: number; minTokens: number; teammates: boolean };
    /**
     * The 🔧 view control (`view.tsx`): `enabled` the band chip that opens the View sidebar, `groups` a group line
     * ("Read 3 files") unfolded into its calls' rows, `messages` a message another agent, teammate or session sent
     * drawn as one line (Claude Code), its first lines (`head`) or whole (`full`).
     */
    view: {
        enabled: boolean;
        groups: "fold" | "unfold";
        messages: "line" | "head" | "full";
        /** The +ctx chip and the Context sidebar of what the engine injected (`context-ledger.tsx`). */
        injected: boolean;
        thinking: "hidden" | "head" | "full";
        /** A SendMessage the model calls itself as the mod's row (`label`) or Claude Code's (`engine`). */
        sendRow: "label" | "engine";
    };
}

function whole(value: unknown, min: number, max: number, fallback: number): number {
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

/**
 * The part of `value` that differs from `shipped`: how the CLI's `storedOverrides` (`src/agents/lib/hooks/config.ts`)
 * reads a hooks file. Its writer stores every setting plus the defaults of that day (`_shippedDefaults`), and only a
 * value that differs from that copy is the user's own; the rest follows today's default.
 */
function changedOnly(value: unknown, shipped: unknown): unknown {
    if (Array.isArray(value) || Array.isArray(shipped)) {
        return JSON.stringify(value) === JSON.stringify(shipped) ? undefined : value;
    }

    if (isRecord(value) && isRecord(shipped)) {
        const out: Record<string, unknown> = {};

        for (const [key, held] of Object.entries(value)) {
            const own = changedOnly(held, shipped[key]);

            if (own !== undefined) {
                out[key] = own;
            }
        }

        return Object.keys(out).length > 0 ? out : undefined;
    }

    return value === shipped ? undefined : value;
}

/**
 * The `mods` section of a hooks file, read as the CLI reads it (`changedOnly`), so the two never disagree: on
 * 2026-10-23 a file written while the new mods shipped on kept them on here, while the CLI read them as the new
 * default (off) and its next write turned them off. A missing or broken file, and a value of the wrong kind, keep the
 * default.
 * The flat keys of before 2026-10-23 (`mods.fullDiff`, `mods.collapseGitSync`, `mods.idleCompact` as a boolean,
 * `mods.idleCompactMinutes`, `mods.idleCompactMinTokens`) still count where the object leaves a field out.
 */
export function modsSettings(hooksFile: string | undefined): ModsSettings {
    let held: Record<string, unknown> = {};

    try {
        const stored: unknown = hooksFile === undefined ? undefined : JSON.parse(hooksFile);
        const mods = isRecord(stored) ? stored.mods : undefined;
        const shipped =
            isRecord(stored) && isRecord(stored._shippedDefaults) ? stored._shippedDefaults.mods : undefined;
        const own = shipped === undefined ? mods : changedOnly(mods, shipped);
        held = isRecord(own) ? own : {};
    } catch {
        held = {};
    }

    const part = (key: string): Record<string, unknown> => {
        const value = held[key];

        return isRecord(value) ? value : {};
    };
    const d = MODS_DEFAULTS;
    const diff = part("diff");
    const idle = part("idleCompact");
    const legacyIdle = typeof held.idleCompact === "boolean" ? held.idleCompact : undefined;
    const model = part("agentModel");
    const row = part("agentRow");
    const cache = part("cacheBand");
    const tmp = part("tmpUsage");
    const agents = part("agentsBand");
    const hooks = part("hooks");
    const log = part("log");
    const sidebar = part("sidebar");
    const stall = part("stall");
    const resume = part("resumeGuard");
    const enabled = (key: string, fallback: boolean) => bool(part(key).enabled, fallback);
    const git = part("git");
    const decisions = part("decisions");
    const inbox = part("inbox");
    const code = part("codemode");
    const view = part("view");
    const pick = <T extends string>(value: unknown, choices: readonly T[], fallback: T): T =>
        choices.find((choice) => choice === value) ?? fallback;

    return {
        diff: {
            fullDiff: bool(diff.fullDiff, bool(held.fullDiff, d.diff.fullDiff)),
            collapseGitSync: bool(diff.collapseGitSync, bool(held.collapseGitSync, d.diff.collapseGitSync)),
            bottomRow: bool(diff.bottomRow, d.diff.bottomRow),
            filesOnly: bool(diff.filesOnly, d.diff.filesOnly),
            foldAfterLines: whole(diff.foldAfterLines, 0, 10_000, d.diff.foldAfterLines),
        },
        idleCompact: {
            enabled: bool(idle.enabled, legacyIdle ?? d.idleCompact.enabled),
            minutes: whole(idle.minutes, 1, 59, whole(held.idleCompactMinutes, 1, 59, d.idleCompact.minutes)),
            minTokens: whole(
                idle.minTokens,
                0,
                Number.MAX_SAFE_INTEGER,
                whole(held.idleCompactMinTokens, 0, Number.MAX_SAFE_INTEGER, d.idleCompact.minTokens)
            ),
        },
        agentModel: {
            enabled: bool(model.enabled, d.agentModel.enabled),
            format:
                model.format === "short" || model.format === "label" || model.format === "version"
                    ? model.format
                    : d.agentModel.format,
        },
        agentRow: {
            enabled: bool(row.enabled, d.agentRow.enabled),
            format:
                row.format === "short" || row.format === "label" || row.format === "version"
                    ? row.format
                    : d.agentRow.format,
            effort: bool(row.effort, d.agentRow.effort),
        },
        decisions: {
            enabled: enabled("decisions", d.decisions.enabled),
            chip:
                decisions.chip === "any" || decisions.chip === "waiting" || decisions.chip === "off"
                    ? decisions.chip
                    : d.decisions.chip,
            expand:
                decisions.expand === "waiting" || decisions.expand === "all" || decisions.expand === "none"
                    ? decisions.expand
                    : d.decisions.expand,
            history:
                decisions.history === "collapsed" || decisions.history === "shown"
                    ? decisions.history
                    : d.decisions.history,
            enter:
                decisions.enter === "stage-then-send" || decisions.enter === "stage"
                    ? decisions.enter
                    : d.decisions.enter,
        },
        inbox: {
            enabled: enabled("inbox", d.inbox.enabled),
            chip: inbox.chip === "any" || inbox.chip === "unread" || inbox.chip === "off" ? inbox.chip : d.inbox.chip,
            expand:
                inbox.expand === "unread" || inbox.expand === "all" || inbox.expand === "none"
                    ? inbox.expand
                    : d.inbox.expand,
        },
        links: { enabled: enabled("links", d.links.enabled) },
        git: {
            enabled: enabled("git", d.git.enabled),
            labels: git.labels === "full" || git.labels === "minimal" ? git.labels : d.git.labels,
            checkouts: whole(git.checkouts, 1, 6, d.git.checkouts),
            cwd: git.cwd === "touched" || git.cwd === "always" ? git.cwd : d.git.cwd,
            expand: git.expand === "first" || git.expand === "all" || git.expand === "none" ? git.expand : d.git.expand,
            name: git.name === "repo-folder" || git.name === "repo" || git.name === "folder" ? git.name : d.git.name,
            earlier: git.earlier === "show" || git.earlier === "hide" ? git.earlier : d.git.earlier,
        },
        askRow: { enabled: enabled("askRow", d.askRow.enabled) },
        toolTime: {
            enabled: enabled("toolTime", d.toolTime.enabled),
            ago: bool(part("toolTime").ago, d.toolTime.ago),
        },
        live: { seconds: pick(part("live").seconds, ["always", "last-minute"], d.live.seconds) },
        spinner: { enabled: enabled("spinner", d.spinner.enabled) },
        codemode: {
            enabled: bool(code.enabled, d.codemode.enabled),
            side: pick(code.side, ["first", "all", "none"], d.codemode.side),
            probes: pick(code.probes, ["line", "full"], d.codemode.probes),
            paths: pick(code.paths, ["relative", "absolute"], d.codemode.paths),
            fold: pick(code.fold, ["auto", "always", "never"], d.codemode.fold),
            foldAt: whole(code.foldAt, 2, 1000, d.codemode.foldAt),
            repeatAt: whole(code.repeatAt, 0, 1000, d.codemode.repeatAt),
            spinner: bool(code.spinner, d.codemode.spinner),
            hint: pick(code.hint, ["once", "off"], d.codemode.hint),
            errors: pick(code.errors, ["line", "full"], d.codemode.errors),
            // `mods.diff.scriptWrites` until 2026-12-07, as the CLI reads it (`mergeMods`): the first valid one wins.
            writes: pick(code.writes, ["full", "line"], pick(diff.scriptWrites, ["full", "line"], d.codemode.writes)),
            breaks: pick(code.breaks, ["shown", "writes", "none"], d.codemode.breaks),
            results: pick(code.results, ["line", "full"], d.codemode.results),
            openResult: pick(code.openResult, ["click", "off"], d.codemode.openResult),
            resultLines: whole(code.resultLines, 1, 10_000, d.codemode.resultLines),
            rows: pick(code.rows, ["label", "engine"], d.codemode.rows),
            code: pick(code.code, ["open", "button", "summary"], d.codemode.code),
            codeLines: whole(code.codeLines, 1, 500, d.codemode.codeLines),
            codeWrap: pick(code.codeWrap, ["cut", "wrap"], d.codemode.codeWrap),
            codeColors: pick(code.codeColors, ["mod", "engine"], d.codemode.codeColors),
            mark: pick(code.mark, ["dot", "none"], d.codemode.mark),
        },
        cacheBand: {
            enabled: bool(cache.enabled, d.cacheBand.enabled),
            warnMinutes: whole(cache.warnMinutes, 1, 59, d.cacheBand.warnMinutes),
            cautionMinutes: whole(cache.cautionMinutes, 1, 59, d.cacheBand.cautionMinutes),
            others: bool(cache.others, d.cacheBand.others),
        },
        tmpUsage: {
            enabled: bool(tmp.enabled, d.tmpUsage.enabled),
            minutes: whole(tmp.minutes, 1, 120, d.tmpUsage.minutes),
        },
        polls: { idleMinutes: whole(part("polls").idleMinutes, 0, 24 * 60, d.polls.idleMinutes) },
        agentsBand: {
            enabled: bool(agents.enabled, d.agentsBand.enabled),
            warnMinutes: whole(agents.warnMinutes, 1, 24 * 60, d.agentsBand.warnMinutes),
        },
        hooks: {
            tokens: bool(hooks.tokens, d.hooks.tokens),
            dedupe: bool(hooks.dedupe, d.hooks.dedupe),
            metrics: bool(hooks.metrics, d.hooks.metrics),
        },
        sidebar: {
            hints: bool(sidebar.hints, d.sidebar.hints),
            feedback:
                sidebar.feedback === "line" || sidebar.feedback === "toast" || sidebar.feedback === "both"
                    ? sidebar.feedback
                    : d.sidebar.feedback,
            focus:
                sidebar.focus === "command" || sidebar.focus === "always" || sidebar.focus === "never"
                    ? sidebar.focus
                    : d.sidebar.focus,
        },
        log: { readings: bool(log.readings, d.log.readings) },
        stall: {
            enabled: bool(stall.enabled, d.stall.enabled),
            action: stall.action === "button" || stall.action === "auto" ? stall.action : d.stall.action,
            minutes: whole(stall.minutes, 1, 120, d.stall.minutes),
        },
        resumeGuard: {
            enabled: bool(resume.enabled, d.resumeGuard.enabled),
            idleSeconds: whole(resume.idleSeconds, 60, 3600, d.resumeGuard.idleSeconds),
            minTokens: whole(resume.minTokens, 20_000, 2_000_000, d.resumeGuard.minTokens),
            teammates: bool(resume.teammates, d.resumeGuard.teammates),
        },
        view: {
            enabled: bool(view.enabled, d.view.enabled),
            groups: pick(view.groups, ["fold", "unfold"], d.view.groups),
            messages: pick(view.messages, ["line", "head", "full"], d.view.messages),
            injected: bool(view.injected, d.view.injected),
            thinking: pick(view.thinking, ["hidden", "head", "full"], d.view.thinking),
            sendRow: pick(view.sendRow, ["label", "engine"], d.view.sendRow),
        },
    };
}
