import {
    asBoolean,
    asCount,
    boolOr,
    type ConfigPreset,
    countOr,
    type HookConfigSection,
    listed,
    oneOf,
    partOf,
} from "@genesiscz/utils/agents/hooks/config-section";
import { SafeJSON } from "@genesiscz/utils/json";
import type { ModsConfig } from "../config";

// Every mod past the full diff, the idle compaction and the 🔧 view chip starts off: `tools agents hooks mods enable <name> --write`.
const DEFAULT_MODS: ModsConfig = {
    diff: {
        fullDiff: true,
        collapseGitSync: true,
        bottomRow: true,
        filesOnly: false,
        foldAfterLines: 20,
    },
    idleCompact: { enabled: true, minutes: 56, minTokens: 200_000 },
    agentModel: { enabled: false, format: "label" },
    agentRow: { enabled: false, format: "version", effort: true },
    decisions: { enabled: false, chip: "any", expand: "waiting", history: "collapsed", enter: "stage-then-send" },
    inbox: { enabled: false, chip: "any", expand: "none" },
    links: { enabled: false },
    git: {
        enabled: false,
        labels: "full",
        checkouts: 3,
        cwd: "touched",
        expand: "first",
        name: "repo-folder",
        earlier: "show",
    },
    askRow: { enabled: false },
    toolTime: { enabled: false, ago: true },
    live: { seconds: "last-minute" },
    spinner: { enabled: false },
    codemode: {
        enabled: false,
        side: "first",
        probes: "line",
        paths: "relative",
        fold: "auto",
        foldAt: 5,
        repeatAt: 4,
        spinner: true,
        hint: "once",
        errors: "line",
        writes: "full",
        breaks: "shown",
        results: "line",
        openResult: "click",
        resultLines: 100,
        rows: "label",
        code: "open",
        codeLines: 5,
        codeWrap: "cut",
        codeColors: "mod",
        mark: "dot",
    },
    cacheBand: { enabled: false, warnMinutes: 10, cautionMinutes: 20, others: true },
    tmpUsage: { enabled: false, minutes: 5 },
    polls: { idleMinutes: 30 },
    agentsBand: { enabled: false, warnMinutes: 60 },
    hooks: { tokens: false, dedupe: false, metrics: true },
    log: { readings: false },
    sidebar: { hints: true, feedback: "line", focus: "command" },
    stall: { enabled: false, action: "button", minutes: 5 },
    resumeGuard: { enabled: false, idleSeconds: 295, minTokens: 150_000, teammates: true },
    view: {
        enabled: true,
        groups: "fold",
        messages: "head",
        injected: true,
        thinking: "head",
        sendRow: "label",
    },
};

/**
 * Field by field, like `diff`: a stored value of the wrong type falls back to the default. The flat keys of before
 * 2026-10-23 (`mods.fullDiff`, `mods.collapseGitSync`, `mods.idleCompact` as a boolean, `mods.idleCompactMinutes`,
 * `mods.idleCompactMinTokens`) still count where the object leaves a field out; the next write stores the objects.
 */
function mergeMods(stored: unknown, problems: string[]): ModsConfig {
    const base = DEFAULT_MODS;
    const held = partOf(stored);
    const diff = partOf(held.diff);
    const idle = partOf(held.idleCompact);
    const legacyIdle = typeof held.idleCompact === "boolean" ? held.idleCompact : undefined;
    const model = partOf(held.agentModel);
    const row = partOf(held.agentRow);
    const cache = partOf(held.cacheBand);
    const tmp = partOf(held.tmpUsage);
    const polls = partOf(held.polls);
    const agents = partOf(held.agentsBand);
    const hooks = partOf(held.hooks);
    const log = partOf(held.log);
    const sidebar = partOf(held.sidebar);
    const stall = partOf(held.stall);
    const resume = partOf(held.resumeGuard);
    const enabled = (key: string, fallback: boolean) => boolOr(partOf(held[key]).enabled, fallback);
    const git = partOf(held.git);
    const decisions = partOf(held.decisions);
    const inbox = partOf(held.inbox);
    const code = partOf(held.codemode);
    const view = partOf(held.view);
    const minutes = countOr(problems, {
        field: "mods.idleCompact.minutes",
        value: idle.minutes ?? held.idleCompactMinutes,
        fallback: base.idleCompact.minutes,
    });

    return {
        diff: {
            fullDiff: boolOr(diff.fullDiff, boolOr(held.fullDiff, base.diff.fullDiff)),
            collapseGitSync: boolOr(diff.collapseGitSync, boolOr(held.collapseGitSync, base.diff.collapseGitSync)),
            bottomRow: boolOr(diff.bottomRow, base.diff.bottomRow),
            filesOnly: boolOr(diff.filesOnly, base.diff.filesOnly),
            foldAfterLines: limitedOr(problems, "diff.foldAfterLines", diff.foldAfterLines, base.diff.foldAfterLines),
        },
        idleCompact: {
            enabled: boolOr(idle.enabled, legacyIdle ?? base.idleCompact.enabled),
            // The mod reads the file itself and drops 60 or more the same way.
            minutes: minutes < 60 ? minutes : base.idleCompact.minutes,
            minTokens: countOr(problems, {
                field: "mods.idleCompact.minTokens",
                value: idle.minTokens ?? held.idleCompactMinTokens,
                fallback: base.idleCompact.minTokens,
                min: 0,
            }),
        },
        agentModel: {
            enabled: boolOr(model.enabled, base.agentModel.enabled),
            format: oneOf(model.format, ["label", "short", "version"], base.agentModel.format),
        },
        agentRow: {
            enabled: boolOr(row.enabled, base.agentRow.enabled),
            format: oneOf(row.format, ["label", "short", "version"], base.agentRow.format),
            effort: boolOr(row.effort, base.agentRow.effort),
        },
        decisions: {
            enabled: enabled("decisions", base.decisions.enabled),
            chip: oneOf(decisions.chip, ["any", "waiting", "off"], base.decisions.chip),
            expand: oneOf(decisions.expand, ["waiting", "all", "none"], base.decisions.expand),
            history: oneOf(decisions.history, ["collapsed", "shown"], base.decisions.history),
            enter: oneOf(decisions.enter, ["stage-then-send", "stage"], base.decisions.enter),
        },
        inbox: {
            enabled: enabled("inbox", base.inbox.enabled),
            chip: oneOf(inbox.chip, ["any", "unread", "off"], base.inbox.chip),
            expand: oneOf(inbox.expand, ["unread", "all", "none"], base.inbox.expand),
        },
        links: { enabled: enabled("links", base.links.enabled) },
        git: {
            enabled: enabled("git", base.git.enabled),
            labels: git.labels === "full" || git.labels === "minimal" ? git.labels : base.git.labels,
            checkouts: minutesOr(problems, "mods.git.checkouts", git.checkouts, base.git.checkouts, 6),
            cwd: git.cwd === "touched" || git.cwd === "always" ? git.cwd : base.git.cwd,
            expand:
                git.expand === "first" || git.expand === "all" || git.expand === "none" ? git.expand : base.git.expand,
            name: git.name === "repo-folder" || git.name === "repo" || git.name === "folder" ? git.name : base.git.name,
            earlier: git.earlier === "show" || git.earlier === "hide" ? git.earlier : base.git.earlier,
        },
        askRow: { enabled: enabled("askRow", base.askRow.enabled) },
        toolTime: {
            enabled: enabled("toolTime", base.toolTime.enabled),
            ago: boolOr(partOf(held.toolTime).ago, base.toolTime.ago),
        },
        live: { seconds: oneOf(partOf(held.live).seconds, ["always", "last-minute"], base.live.seconds) },
        spinner: { enabled: enabled("spinner", base.spinner.enabled) },
        codemode: {
            enabled: boolOr(code.enabled, base.codemode.enabled),
            side: oneOf(code.side, ["first", "all", "none"], base.codemode.side),
            probes: oneOf(code.probes, ["line", "full"], base.codemode.probes),
            paths: oneOf(code.paths, ["relative", "absolute"], base.codemode.paths),
            fold: oneOf(code.fold, ["auto", "always", "never"], base.codemode.fold),
            foldAt: limitedOr(problems, "codemode.foldAt", code.foldAt, base.codemode.foldAt),
            repeatAt: limitedOr(problems, "codemode.repeatAt", code.repeatAt, base.codemode.repeatAt),
            spinner: boolOr(code.spinner, base.codemode.spinner),
            hint: oneOf(code.hint, ["once", "off"], base.codemode.hint),
            errors: oneOf(code.errors, ["line", "full"], base.codemode.errors),
            // `mods.diff.scriptWrites` until 2026-12-07: a file that still holds it keeps its value until the next write.
            // The first valid one wins, so a broken new value does not hide a valid old one.
            writes: oneOf(
                code.writes,
                ["full", "line"],
                oneOf(diff.scriptWrites, ["full", "line"], base.codemode.writes)
            ),
            breaks: oneOf(code.breaks, ["shown", "writes", "none"], base.codemode.breaks),
            results: oneOf(code.results, ["line", "full"], base.codemode.results),
            openResult: oneOf(code.openResult, ["click", "off"], base.codemode.openResult),
            resultLines: limitedOr(problems, "codemode.resultLines", code.resultLines, base.codemode.resultLines),
            rows: oneOf(code.rows, ["label", "engine"], base.codemode.rows),
            code: oneOf(code.code, ["open", "button", "summary"], base.codemode.code),
            codeLines: limitedOr(problems, "codemode.codeLines", code.codeLines, base.codemode.codeLines),
            codeWrap: oneOf(code.codeWrap, ["cut", "wrap"], base.codemode.codeWrap),
            codeColors: oneOf(code.codeColors, ["mod", "engine"], base.codemode.codeColors),
            mark: oneOf(code.mark, ["dot", "none"], base.codemode.mark),
        },
        cacheBand: {
            enabled: boolOr(cache.enabled, base.cacheBand.enabled),
            warnMinutes: minutesOr(
                problems,
                "mods.cacheBand.warnMinutes",
                cache.warnMinutes,
                base.cacheBand.warnMinutes,
                59
            ),
            cautionMinutes: minutesOr(
                problems,
                "mods.cacheBand.cautionMinutes",
                cache.cautionMinutes,
                base.cacheBand.cautionMinutes,
                59
            ),
            others: boolOr(cache.others, base.cacheBand.others),
        },
        tmpUsage: {
            enabled: boolOr(tmp.enabled, base.tmpUsage.enabled),
            minutes: minutesOr(problems, "mods.tmpUsage.minutes", tmp.minutes, base.tmpUsage.minutes, 120),
        },
        polls: {
            idleMinutes: limitedOr(problems, "polls.idleMinutes", polls.idleMinutes, base.polls.idleMinutes),
        },
        agentsBand: {
            enabled: boolOr(agents.enabled, base.agentsBand.enabled),
            warnMinutes: minutesOr(
                problems,
                "mods.agentsBand.warnMinutes",
                agents.warnMinutes,
                base.agentsBand.warnMinutes,
                24 * 60
            ),
        },
        hooks: {
            tokens: boolOr(hooks.tokens, base.hooks.tokens),
            dedupe: boolOr(hooks.dedupe, base.hooks.dedupe),
            metrics: boolOr(hooks.metrics, base.hooks.metrics),
        },
        log: { readings: boolOr(log.readings, base.log.readings) },
        sidebar: {
            hints: boolOr(sidebar.hints, base.sidebar.hints),
            feedback:
                sidebar.feedback === "line" || sidebar.feedback === "toast" || sidebar.feedback === "both"
                    ? sidebar.feedback
                    : base.sidebar.feedback,
            focus:
                sidebar.focus === "command" || sidebar.focus === "always" || sidebar.focus === "never"
                    ? sidebar.focus
                    : base.sidebar.focus,
        },
        stall: {
            enabled: boolOr(stall.enabled, base.stall.enabled),
            action: stall.action === "button" || stall.action === "auto" ? stall.action : base.stall.action,
            minutes: minutesOr(problems, "mods.stall.minutes", stall.minutes, base.stall.minutes, 120),
        },
        resumeGuard: {
            enabled: boolOr(resume.enabled, base.resumeGuard.enabled),
            idleSeconds: limitedOr(
                problems,
                "resumeGuard.idleSeconds",
                resume.idleSeconds,
                base.resumeGuard.idleSeconds
            ),
            minTokens: limitedOr(problems, "resumeGuard.minTokens", resume.minTokens, base.resumeGuard.minTokens),
            teammates: boolOr(resume.teammates, base.resumeGuard.teammates),
        },
        view: {
            enabled: boolOr(view.enabled, base.view.enabled),
            groups: oneOf(view.groups, ["fold", "unfold"], base.view.groups),
            messages: oneOf(view.messages, ["line", "head", "full"], base.view.messages),
            injected: boolOr(view.injected, base.view.injected),
            thinking: oneOf(view.thinking, ["hidden", "head", "full"], base.view.thinking),
            sendRow: oneOf(view.sendRow, ["label", "engine"], base.view.sendRow),
        },
    };
}

/** A whole number inside the field's `MOD_NUMBER_LIMITS`, as the plugin reads it; else the default. */
function limitedOr(problems: string[], field: string, value: unknown, fallback: number): number {
    const limit = MOD_NUMBER_LIMITS[field];
    const count = countOr(problems, { field: `mods.${field}`, value, fallback, min: limit?.min ?? 1 });

    return limit && count > limit.max ? fallback : count;
}

/** A whole number of minutes from 1 to `max`, as the plugin reads it; else the default. */
function minutesOr(problems: string[], field: string, value: unknown, fallback: number, max: number): number {
    const minutes = countOr(problems, { field, value, fallback });

    return minutes <= max ? minutes : fallback;
}

/** The flat keys of before 2026-10-23, still taken; `mods.<feature>` alone means its `enabled`. */
const MOD_ALIASES: Record<string, string> = {
    "mods.fullDiff": "mods.diff.fullDiff",
    "mods.collapseGitSync": "mods.diff.collapseGitSync",
    "mods.idleCompactMinutes": "mods.idleCompact.minutes",
    "mods.idleCompactMinTokens": "mods.idleCompact.minTokens",
    "mods.diff.scriptWrites": "mods.codemode.writes",
};

/** The highest whole number each numeric mods field takes, and the lowest when it is not 1. */
const MOD_NUMBER_LIMITS: Record<string, { max: number; min?: number; why: string }> = {
    "diff.foldAfterLines": { min: 0, max: 10_000, why: "0 never folds; 10,000 is the maximum preview length" },
    "idleCompact.minutes": { max: 59, why: "at 60 the 1-hour prompt cache has expired" },
    "idleCompact.minTokens": { max: Number.MAX_SAFE_INTEGER, min: 0, why: "" },
    "cacheBand.warnMinutes": { max: 59, why: "the cache lives 60 minutes" },
    "cacheBand.cautionMinutes": { max: 59, why: "the cache lives 60 minutes" },
    "tmpUsage.minutes": { max: 120, why: "a reading older than 2 hours says little" },
    "polls.idleMinutes": {
        min: 0,
        max: 24 * 60,
        why: "0 keeps the timers of an idle session running; the most is a day",
    },
    "git.checkouts": { max: 6, why: "each checkout takes a row above the prompt" },
    "codemode.foldAt": { min: 2, max: 1000, why: "a script of one call has nothing to fold" },
    "codemode.repeatAt": { min: 0, max: 1000, why: "0 turns the repeat mark off" },
    "codemode.codeLines": { min: 1, max: 500, why: "the header shows at least one line of the code" },
    "codemode.resultLines": { min: 1, max: 10_000, why: "an opened result shows at least one line" },
    "agentsBand.warnMinutes": { max: 24 * 60, why: "a day" },
    "stall.minutes": { max: 120, why: "a reply left two hours is no longer a stall to resume" },
    "resumeGuard.idleSeconds": {
        min: 60,
        max: 3600,
        why: "the cache lives 5 minutes, and a refusal past an hour says little",
    },
    "resumeGuard.minTokens": {
        min: 20_000,
        max: 2_000_000,
        why: "a fresh agent starts near 20k, and no context is larger than 2M",
    },
};

/**
 * The named values of mods keys, each with when to pick it (`config describe`, `config set <key> <name>`). The
 * numbers are from the session-analyzer skill's `claude-ttl.md` reference, measured on 2026-11-11 over 75 days.
 */
const MOD_PRESETS: Record<string, readonly ConfigPreset[]> = {
    "mods.resumeGuard.idleSeconds": [
        {
            name: "recommended",
            value: 295,
            why: "5 s before the measured edge. Pauses of 4:45 to 5:00 hit the cache in 10 of 11 cases; pauses of 5:00 to 5:15 hit in 3 of 15.",
        },
        {
            name: "exact",
            value: 300,
            why: "The lifetime Anthropic sells. Use it when you measure idle time from the request start.",
        },
        {
            name: "sure-miss",
            value: 330,
            why: "Refuses only when the miss is near certain (hit share above 5:30 is 6 of 30, above 6:00 it is 0 of 10). Fewer wrong refusals, a few missed ones.",
        },
        {
            name: "early",
            value: 270,
            why: "Refuses from 4:30. Pick it only when a send usually reaches the agent many seconds late; pauses of 4:30 to 4:45 still hit in 7 of 8 cases, so most of these refusals are wrong.",
        },
    ],
    "mods.resumeGuard.minTokens": [
        {
            name: "recommended",
            value: 150_000,
            why: "From here a fresh agent is cheaper when the follow-up needs half of the old context or less (break-even 132k for a 66k fresh start). It covers 98% of the rewrite cost (653 of 764 cold resumes in 75 days).",
        },
        {
            name: "lean-agents",
            value: 100_000,
            why: "For sessions that start lean agents (about 28k); break-even there is 56k at half the context needed, 112k at three quarters.",
        },
        {
            name: "fewer-refusals",
            value: 200_000,
            why: "Break-even when the follow-up needs two thirds of the context. Covers 93% of the cost with 15% fewer refusals.",
        },
        {
            name: "only-large",
            value: 300_000,
            why: "The rule in the user's own instructions (never revive an agent idle for more than 5 minutes that holds more than 300k). Break-even at three quarters of the context needed. Covers 75% of the cost with 45% fewer refusals.",
        },
    ],
};

/** The values each text mods field takes, as `--help` and an error list them. */
const MOD_CHOICES: Record<string, readonly string[]> = {
    "codemode.side": ["first", "all", "none"],
    "codemode.probes": ["line", "full"],
    "codemode.paths": ["relative", "absolute"],
    "codemode.fold": ["auto", "always", "never"],
    "codemode.hint": ["once", "off"],
    "codemode.errors": ["line", "full"],
    "codemode.writes": ["full", "line"],
    "codemode.breaks": ["shown", "writes", "none"],
    "codemode.results": ["line", "full"],
    "codemode.openResult": ["click", "off"],
    "codemode.rows": ["label", "engine"],
    "codemode.code": ["open", "button", "summary"],
    "codemode.codeWrap": ["cut", "wrap"],
    "codemode.codeColors": ["mod", "engine"],
    "live.seconds": ["always", "last-minute"],
    "codemode.mark": ["dot", "none"],
    "agentModel.format": ["label", "short", "version"],
    "agentRow.format": ["label", "short", "version"],
    "decisions.chip": ["any", "waiting", "off"],
    "decisions.expand": ["waiting", "all", "none"],
    "decisions.history": ["collapsed", "shown"],
    "decisions.enter": ["stage-then-send", "stage"],
    "inbox.chip": ["any", "unread", "off"],
    "inbox.expand": ["unread", "all", "none"],
    "git.labels": ["full", "minimal"],
    "git.cwd": ["touched", "always"],
    "git.expand": ["first", "all", "none"],
    "git.name": ["repo-folder", "repo", "folder"],
    "git.earlier": ["show", "hide"],
    "sidebar.feedback": ["line", "toast", "both"],
    "sidebar.focus": ["command", "always", "never"],
    "stall.action": ["button", "auto"],
    "view.groups": ["fold", "unfold"],
    "view.messages": ["line", "head", "full"],
    "view.thinking": ["hidden", "head", "full"],
    "view.sendRow": ["label", "engine"],
};

function isFields(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One `mods.<feature>.<field>` key, checked against the type of the field's default. */
function withMods(mods: ModsConfig, key: string, value: string): ModsConfig {
    const path = MOD_ALIASES[key] ?? key;
    const [, feature = "", field = "enabled"] = path.split(".");
    const base = new Map<string, unknown>(Object.entries(DEFAULT_MODS)).get(feature);
    const held = new Map<string, unknown>(Object.entries(mods)).get(feature);

    if (!isFields(base) || !isFields(held) || !(field in base)) {
        throw new Error(`Unknown mods key ${SafeJSON.stringify(key)}; see the mods.* keys in --help`);
    }

    const part = { ...held };
    const sample = base[field];

    if (typeof sample === "boolean") {
        part[field] = asBoolean(key, value);
    } else if (typeof sample === "number") {
        const limit = MOD_NUMBER_LIMITS[`${feature}.${field}`];
        const count = asCount(key, value, limit?.min ?? 1);

        if (limit && count > limit.max) {
            throw new Error(`${key} takes ${limit.min ?? 1} to ${limit.max}: ${limit.why}`);
        }

        part[field] = count;
    } else {
        const choices = MOD_CHOICES[`${feature}.${field}`];

        if (choices && !choices.includes(value)) {
            throw new Error(`${key} takes ${listed(choices)}, not ${SafeJSON.stringify(value)}`);
        }

        if (choices) {
            part[field] = value;
        }
    }

    return mergeMods({ ...mods, [feature]: part }, []);
}

/** The Claude Code mods' part of `hooks.json`. The plugin reads it itself, so a change needs no reinstall. */
export const MODS_HOOK_SECTION: HookConfigSection<ModsConfig> = {
    key: "mods",
    defaults: () => structuredClone(DEFAULT_MODS),
    merge: mergeMods,
    settable: [
        "mods.diff.<fullDiff|collapseGitSync|bottomRow|filesOnly|foldAfterLines>",
        "mods.idleCompact.<enabled|minutes|minTokens>",
        "mods.agentModel.<enabled|format>",
        "mods.agentRow.<enabled|format|effort>",
        "mods.toolTime.<enabled|ago>",
        "mods.live.seconds",
        "mods.codemode.<enabled|side|probes|paths|fold|foldAt|repeatAt|spinner|hint|errors|writes|breaks|results|openResult|resultLines|rows|code|codeLines|codeWrap|codeColors|mark>",
        "mods.<decisions|inbox|links|git|askRow|spinner>.enabled",
        "mods.decisions.<chip|expand|history|enter>",
        "mods.inbox.<chip|expand>",
        "mods.git.<labels|checkouts|cwd|expand|name|earlier>",
        "mods.cacheBand.<enabled|warnMinutes|cautionMinutes|others>",
        "mods.tmpUsage.<enabled|minutes>",
        "mods.polls.<idleMinutes>",
        "mods.agentsBand.<enabled|warnMinutes>",
        "mods.hooks.<tokens|dedupe|metrics>",
        "mods.sidebar.<hints|feedback|focus>",
        "mods.stall.<enabled|action|minutes>",
        "mods.log.<readings>",
        "mods.resumeGuard.<enabled|idleSeconds|minTokens|teammates>",
        "mods.view.<enabled|groups|messages|injected|thinking|sendRow>",
    ],
    owns: (key) => key.startsWith("mods."),
    set: withMods,
    // The mods plugin wires its own hooks (`tools agents hooks mods install`); `subagentStatusLine` for the agents
    // panel rows is wired by the installer beside the entries.
    entries: () => [],
    doctor: () => [],
    presets: MOD_PRESETS,
};
