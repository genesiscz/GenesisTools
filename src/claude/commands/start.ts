import { nativeDiffState } from "@app/agents/lib/hooks/native-diff";
import { launchPreferences } from "@app/claude/lib/config";
import { resolveCrossMessages, startPassthrough } from "@app/claude/lib/cross-messages";
import { accountOwningKeychain } from "@app/claude/lib/doctor";
import { findRecentSessions, type SessionSummary } from "@app/claude/lib/history/limit-kill";
import {
    ensureOnboardingSkippedForOAuthToken,
    FABLE_MODEL_ID,
    FABLE_MODEL_OPTION,
    FABLE_MODEL_OPTION_DESCRIPTION,
    FABLE_MODEL_OPTION_NAME,
    OPUS_MODEL_OPTION,
    tokenLaunchEnv,
} from "@app/claude/lib/launch-env";
import { type LaunchTag, newLaunchTag, withLaunchTag } from "@app/claude/lib/launch-tag";
import { type LaunchableModel, modelFamilyOf, resolveModelSpec } from "@app/claude/lib/models";
import { fmtHours, type ScoredAccount, scoreAccounts, sortGrouped } from "@app/claude/lib/usage/account-picker";
import { loadDashboardConfig } from "@app/claude/lib/usage/dashboard-config";
import { deadBucketForAccount, fableCapableAccounts, fableStatusForAccount } from "@app/claude/lib/usage/fable-guard";
import { headroomNote, weeklyLimitHit } from "@app/claude/lib/usage/limit-headroom";
import { LOW_QUOTA_WINDOW_NAMES, lowQuotaHit, switchRelaunch } from "@app/claude/lib/usage/low-quota-switch";
import { getSharedAccountsUsage, peekSharedUsage } from "@app/claude/lib/usage/shared-cache";
import { isAutoAccount, pickSmart, type SmartAlias, smartAliasOf } from "@app/claude/lib/usage/smart-alias";
import { tableSelectAccount } from "@app/claude/lib/usage/table-select";
import { TIER_BADGE } from "@app/claude/lib/usage/usage-table";
import { sessionOfLaunch } from "@genesiscz/utils/agent-sessions/pins";
import { canonicalClaudeTranscriptSync } from "@genesiscz/utils/agent-sessions/readers/claude-locate";
import { claudeResumeModel } from "@genesiscz/utils/agent-sessions/readers/claude-tail-usage";
import { accountEnvVar } from "@genesiscz/utils/ai/account-env";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { takePlannedQuit } from "@genesiscz/utils/ai/live-sessions/planned-quit";
import type { AccountUsage } from "@genesiscz/utils/ai/providers/plugins/anthropic-sub/api";
import { accountFromPinJournal } from "@genesiscz/utils/ai/providers/plugins/anthropic-sub/statusline";
import { findClaudeCommand } from "@genesiscz/utils/claude";
import { keychainOwnerUuidOffline } from "@genesiscz/utils/claude/keychain";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { AISecondaryLogin } from "@genesiscz/utils/config/ai.types";
import { env } from "@genesiscz/utils/env";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { resolveSecret } from "@genesiscz/utils/security";
import { shellQuote } from "@genesiscz/utils/shell/quote";
import { reclaimTerminalForeground, terminalForegroundOwner } from "@genesiscz/utils/terminal/foreground";
import type { Command } from "commander";
import pc from "picocolors";
import { annotateLimitLine, runClaudeBinaryDirect, steerModeFromEnv } from "../lib/direct-run";
import { isHostProbe, readEmbedLastPick, writeEmbedLastPick } from "../lib/embed-pick";
import { finishKeychainSession, injectSecondaryLogin, inspectKeychainBeforeInject } from "../lib/keychain-session";
import {
    installTeammateWrapper,
    removeTeammateWrapper,
    resolveClaudeBinaryForTeammates,
    sweepStaleTeammateWrappers,
} from "../lib/teammate-wrapper";
import { pickSessionForResume } from "./resume";
import { runProxySession } from "./run";

export interface StartOptions {
    pick?: boolean;
    autopick?: boolean;
    model?: string;
    effort?: string;
    resume?: string | boolean;
    continue?: boolean;
    keychain?: boolean;
    cmux?: boolean;
    tmux?: boolean;
    /** `--cross-messages` is true, `--no-cross-messages` false, neither leaves it unset for the saved preference. */
    crossMessages?: boolean;
    sdk?: boolean;
}

interface PickOptions extends StartOptions {
    /** The account the resumed session last ran on (pin journal), kept by an automatic pick while it can serve. */
    resumedAccount?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Same bound findClaudeCommand uses — an rc file that blocks must not hang the launch. */
const CMUX_PROBE_TIMEOUT_MS = 3000;

/**
 * `cmux claude-teams` launches claude with agent teams enabled and a tmux shim on PATH
 * (so Claude's tmux calls become cmux splits), forwarding every remaining arg to claude.
 * Resolved through the same interactive shell as findClaudeCommand so a PATH set up in
 * the user's rc (e.g. ~/.local/bin) is visible.
 */
async function findCmuxTeamsCommand(shell: string): Promise<string> {
    const proc = Bun.spawn({
        cmd: [shell, "-ic", "command -v cmux"],
        stdio: ["ignore", "pipe", "ignore"],
    });

    let path: string | undefined;

    try {
        const stdout = await Promise.race([
            new Response(proc.stdout).text(),
            new Promise<string>((_, reject) => setTimeout(() => reject(new Error("timeout")), CMUX_PROBE_TIMEOUT_MS)),
        ]);
        await proc.exited;

        // A failed `command -v` still prints whatever the rc init wrote to stdout,
        // and that text would be exec'd as the command. Only a clean exit with a
        // single bare token (absolute path, or a function/builtin name) counts.
        const candidate = stdout.trim().split("\n").pop()?.trim();
        if (proc.exitCode === 0 && candidate && !/\s/.test(candidate)) {
            path = candidate;
        }
    } catch (error) {
        logger.debug({ error, shell }, "[start] cmux probe timed out or failed");
    } finally {
        proc.kill();
    }

    if (!path) {
        out.error(pc.red("--cmux needs the `cmux` CLI on PATH, but it was not found."));
        out.printlnErr(pc.dim("Install cmux (or drop --cmux to launch claude directly)."));
        await out.flush();
        process.exit(1);
    }

    logger.debug({ path, shell }, "[start] resolved cmux for claude-teams launch");
    return `${shellQuote(path)} claude-teams`;
}

/**
 * `cmux claude-teams` execs the bare `claude` binary, bypassing the user's shell wrapper
 * (`ccc`, findClaudeCommand's first candidate) whose whole job is adding
 * `--dangerously-skip-permissions`. Re-add it so --cmux sessions behave like the default
 * launch instead of silently regressing to permission prompts. An explicit
 * `--permission-mode` (or the flag itself) always wins.
 */
export function cmuxPermissionArgs(forwarded: string[]): string[] {
    const alreadySet = forwarded.some(
        (arg) => arg === "--dangerously-skip-permissions" || arg.startsWith("--permission-mode")
    );

    if (alreadySet) {
        logger.debug({ forwarded }, "[start] --cmux: caller set permission flags, not injecting");
        return [];
    }

    return ["--dangerously-skip-permissions"];
}

/**
 * Argv appended after the resolved claude command. Forwarded args go LAST because
 * they may contain a `--` separator or a positional prompt, past which claude stops
 * reading options — anything we inject after that would be swallowed as prompt text.
 */
export function buildLaunchArgs(input: {
    modelId?: string;
    resumeArgs: string[];
    passthrough: string[];
    cmux: boolean;
}): string[] {
    const args: string[] = [];

    if (input.modelId) {
        args.push("--model", input.modelId);
    }

    const forwarded = [...input.resumeArgs, ...input.passthrough];

    if (input.cmux) {
        args.push(...cmuxPermissionArgs(forwarded));
    }

    args.push(...forwarded);

    return args;
}

/** Headless launch (`-p`/`--print`): claude prints a result and exits, no TUI. */
export function isHeadlessPassthrough(passthrough: string[]): boolean {
    return passthrough.some((arg) => arg === "-p" || arg === "--print");
}

/** Detached `--tmux` returns before Claude reads the injected keychain. */
export function tmuxKeychainPrintConflict(
    tmux: boolean | undefined,
    keychain: boolean | undefined,
    passthrough: string[]
): boolean {
    return Boolean(tmux && keychain && isHeadlessPassthrough(passthrough));
}

/**
 * The interactive shell (`-ic`) we spawn to pick up the user's ccc/claude wrappers
 * emits `(eval):N: can't change option: zle` during rc init when a plugin toggles
 * the ZLE option without a usable line editor. It's cosmetic. In headless mode the
 * shell's stderr carries only diagnostics (no TUI), so drop just those benign lines
 * and forward everything else through.
 */
async function forwardStderrDroppingZleNoise(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    const isZleNoise = (line: string) => /can't change option: zle/.test(line);
    const reader = stream.getReader();
    let buffer = "";

    const flushLine = (line: string) => {
        if (!isZleNoise(line)) {
            process.stderr.write(line);
        }
    };

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }

            buffer += decoder.decode(value, { stream: true });
            let newlineIndex = buffer.indexOf("\n");
            while (newlineIndex !== -1) {
                flushLine(buffer.slice(0, newlineIndex + 1));
                buffer = buffer.slice(newlineIndex + 1);
                newlineIndex = buffer.indexOf("\n");
            }
        }

        buffer += decoder.decode();
        if (buffer) {
            flushLine(buffer);
        }
    } finally {
        reader.releaseLock();
    }
}

function modelOption(model: LaunchableModel) {
    return { value: model.id, label: model.id, hint: model.label };
}

/** Resolve a --model spec to an exact id, showing a filter-picker on multiple matches. */
async function resolveModel(spec: string): Promise<string> {
    const resolution = resolveModelSpec(spec);

    if (resolution.kind === "none") {
        out.error(pc.red(`No Claude model matches "${spec}".`));
        out.printlnErr(
            pc.dim("Try: fable, opus, sonnet, haiku, haiku 4.5, claude-sonnet-5-5, claude-opus-4-8[1m], ...")
        );
        out.printlnErr(pc.dim("A full claude-* id the catalog does not know yet is passed to claude as written."));
        await out.flush();
        process.exit(1);
    }

    if (resolution.kind === "exact") {
        return resolution.model.id;
    }

    if (resolution.kind === "passthrough") {
        out.printlnErr(
            pc.yellow(`"${resolution.id}" is not in the model catalog yet; passing it to claude as written.`)
        );
        return resolution.id;
    }

    if (!isInteractive()) {
        out.error(pc.red(`Model "${spec}" is ambiguous in non-interactive mode.`));
        out.printlnErr(pc.dim(`Matches: ${resolution.candidates.map((m) => m.id).join(", ")}`));
        await out.flush();
        process.exit(1);
    }

    const picked = await p.select({
        message: `Model matching "${spec}":`,
        options: resolution.candidates.map(modelOption),
        cancel: "back",
    });

    if (p.isCancel(picked)) {
        p.cancel("Cancelled");
        process.exit(0);
    }

    return picked as string;
}

/**
 * Instant picker: the warm cache paints the table immediately and the live
 * fetch only runs when the cache is missing or the caller forces it. The
 * daemon refreshes every minute anyway, so waiting on the network before
 * drawing anything was pure latency.
 */
async function scoreTokenAccounts(
    withToken: AccountEntry[],
    modelId: string | undefined
): Promise<ScoredAccount[] | null> {
    const names = withToken.map((a) => a.name);
    const wanted = new Set(names);
    const scoreOpts = { modelFamily: modelId ? modelFamilyOf(modelId) : undefined };

    const cached = await peekSharedUsage().catch((error) => {
        logger.debug({ error }, "usage cache peek failed; falling back to a live fetch");
        return null;
    });
    const cachedAccounts = cached?.accounts.filter((a) => wanted.has(a.accountName)) ?? [];
    // A PARTIAL cache (e.g. an account added since the last poll) must not
    // silently drop the missing accounts from the picker — fall through to the
    // live fetch so every requested account is offered.
    const cacheCoversAll = cachedAccounts.length === names.length;

    if (cacheCoversAll && cachedAccounts.length > 0) {
        const age = Math.round((Date.now() - cached!.fetchedAt) / 1000);
        logger.debug({ age, accounts: cachedAccounts.length }, "picker painting from the warm usage cache");

        // Revalidate in the background: the next launch gets fresher numbers
        // without this one paying for it. Failures are the daemon's problem.
        void getSharedAccountsUsage({ accountFilter: names }).catch((error) => {
            logger.debug({ error }, "background usage revalidation failed");
        });

        // Grouped urgency (fable → opus → dead → expired) so the launch picker
        // agrees with the usage TUI; dead/expired stay visible at the bottom.
        return sortGrouped(scoreAccounts(cachedAccounts, scoreOpts));
    }

    const spinner = p.spinner();
    spinner.start("Checking usage across accounts...");

    try {
        const usage = await getSharedAccountsUsage({ accountFilter: names });
        if (usage.length === 0) {
            spinner.stop(pc.yellow("No usage data available"));
            return null;
        }

        const scored = sortGrouped(scoreAccounts(usage, scoreOpts));
        spinner.stop(`Ranked ${scored.length} account${scored.length === 1 ? "" : "s"} by usage headroom`);
        return scored;
    } catch (error) {
        spinner.stop(pc.yellow("Usage check failed"));
        logger.warn({ error }, "Account scoring failed, falling back to plain selection");
        return null;
    }
}

/**
 * Warn before launching an account whose Fable weekly bucket is spent, and offer
 * the Opus fallback. Deliberately narrow:
 *  - only when the launch would actually use Fable (no `--model`, or `--model fable`);
 *  - never during `--resume`/`--continue`, where interrupting to renegotiate the
 *    model would derail resuming the session the user asked for;
 *  - an EXPLICIT `--model` is honored — the warning is informational, never a veto.
 * Reads the warm cache only; a cache miss means UNKNOWN, which never blocks.
 */
async function guardFableHeadroom(accountName: string, modelId: string | undefined, resuming: boolean): Promise<void> {
    if (resuming || !isInteractive()) {
        return;
    }

    const explicitFamily = modelId ? modelFamilyOf(modelId) : undefined;

    if (explicitFamily && explicitFamily !== "fable") {
        return;
    }

    const cached = await peekSharedUsage().catch((error) => {
        logger.debug({ error }, "fable guard: cache peek failed, skipping the check");
        return null;
    });

    if (!cached) {
        return;
    }

    const status = fableStatusForAccount(cached.accounts, accountName);

    if (status.available) {
        return;
    }

    const left = status.leftPct <= 0 ? "spent" : `${status.leftPct.toFixed(1)}% left`;
    const alternatives = fableCapableAccounts(cached.accounts).filter((name) => name !== accountName);

    // An explicit --model fable is the user's decision; say the number and move on.
    if (explicitFamily === "fable") {
        out.printlnErr(pc.yellow(`! Fable weekly on "${accountName}" is ${left} — launching anyway (--model fable).`));

        if (alternatives.length > 0) {
            out.printlnErr(pc.dim(`  Accounts with Fable headroom: ${alternatives.join(", ")}`));
        }

        return;
    }

    out.printlnErr(pc.yellow(`! Fable weekly on "${accountName}" is ${left}.`));

    if (alternatives.length > 0) {
        out.printlnErr(pc.dim(`  Accounts with Fable headroom: ${alternatives.join(", ")}`));
    }

    const proceed = await p.confirm({
        message: "Launch anyway? (No cancels so you can pick another account or model)",
        initialValue: true,
        cancel: "back",
    });

    if (p.isCancel(proceed) || !proceed) {
        p.cancel("Cancelled — nothing launched.");
        process.exit(0);
    }
}

/**
 * An interactive session gates its turns on the KEYCHAIN account's limits, not
 * the pinned token's: a long-lived token is inference-only (the profile
 * endpoint 403s on it), so the UI reads usage from the keychain login and
 * refuses before sending. Inference still bills the pinned account. So a
 * limit-dead keychain kills every session on the machine. Say so.
 */
/**
 * The secondary login with its tokens resolved, for the keychain injection that spends them. Undefined when either
 * token resolves to nothing: an empty login must never replace the keychain's current one (the long-lived-token path
 * refuses an unresolved secret the same way).
 */
export async function resolvedSecondary(account: AccountEntry | undefined): Promise<AISecondaryLogin | undefined> {
    const secondary = account?.credentials.secondary;
    if (!secondary) {
        return undefined;
    }

    const { accessToken, refreshToken, ...rest } = secondary;
    const access = await resolveSecret(accessToken);
    const refresh = await resolveSecret(refreshToken);

    if (!access || !refresh) {
        logger.warn(
            { account: account?.name, accessToken: Boolean(access), refreshToken: Boolean(refresh) },
            "[start] the secondary login's tokens did not resolve; refusing the keychain injection"
        );
        return undefined;
    }

    return { ...rest, accessToken: access, refreshToken: refresh };
}

async function warnKeychainLimits(
    accountName: string,
    store: AiConfigStore,
    modelId: string | undefined
): Promise<void> {
    const uuid = await keychainOwnerUuidOffline();

    if (!uuid) {
        return; // unmanaged or unknown login — nothing we can vouch for
    }

    const owner = accountOwningKeychain(
        store
            .accounts({ provider: "anthropic-sub" })
            .map((a) => ({ name: a.name, secondary: a.credentials.secondary })),
        uuid
    );

    if (!owner || owner === accountName) {
        return;
    }

    const cached = await peekSharedUsage().catch(() => null);

    if (!cached) {
        return;
    }

    // An explicit non-Fable model does not care about the Fable bucket; every
    // launch cares about the all-model weekly one.
    const fableMatters = !modelId || modelFamilyOf(modelId) === "fable";
    const dead = deadBucketForAccount(cached.accounts, owner, fableMatters);

    if (!dead) {
        return;
    }

    out.printlnErr(
        pc.yellow(`! The keychain is on "${owner}", which has no ${dead.bucket} left (${resetPhrase(dead.resetsAt)}).`)
    );
    out.printlnErr(
        pc.dim(
            "  Interactive sessions read their limits from the KEYCHAIN account even when pinned to another one,\n" +
                "  so this session would refuse on its first turn."
        )
    );
    out.printlnErr(pc.dim(`  Fix it with: ${pc.cyan(toolCommand("claude start", "--keychain", accountName))}`));
}

/** "resets in 2h 5m" / "resetting now" from an ISO reset timestamp. */
function resetPhrase(resetsAt: string | null): string {
    if (!resetsAt) {
        return "reset window unknown";
    }

    const hours = (new Date(resetsAt).getTime() - Date.now()) / 3_600_000;

    if (!Number.isFinite(hours) || hours <= 0) {
        return "resetting now";
    }

    return `resets in ${fmtHours(hours)}`;
}

/**
 * A weekly-dead account cannot serve ANY model: every turn 429s. This runs before the interactive and --model checks
 * on purpose. Both are escapes from a Fable question, and neither is an escape from an empty weekly bucket.
 *
 * A terminal launch asks "Still want to launch it?" (Yes launches); a non-interactive one is refused. An embedding
 * app (`--sdk`) is not refused: a refusal is only an early exit, which T3 Code
 * reports as "The provider could not start this turn" and drops stderr. Claude Code itself then gets the 429 and sends
 * its own rate-limit frames, which the app classes as a usage limit with a reset time; the returned note is added to
 * the text of those frames (`annotateLimitLine`).
 */
async function weeklyGate(accountName: string, sdk: boolean): Promise<string | null> {
    const cached = await peekSharedUsage().catch((error) => {
        logger.debug({ error }, "weekly gate: cache peek failed, skipping the check");
        return null;
    });

    if (!cached) {
        return null;
    }

    const hit = weeklyLimitHit(cached.accounts, accountName);

    if (!hit) {
        return null;
    }

    if (sdk) {
        const note = headroomNote({ headroom: hit.headroom, fetchedAt: cached.fetchedAt });
        logger.info(
            { account: accountName, resetsAt: hit.resetsAt, headroom: hit.headroom.map((row) => row.account) },
            "[start] weekly-dead account on an --sdk launch: claude reports the limit, the headroom note rides on it"
        );
        return note;
    }

    out.error(pc.red(`! "${accountName}" has no weekly quota left (${resetPhrase(hit.resetsAt)}).`));
    out.printlnErr(pc.dim("  Every model 429s until it refills, so switching model would not help."));

    const withRoom = fableCapableAccounts(cached.accounts).filter((name) => name !== accountName);

    out.printlnErr(
        withRoom.length > 0
            ? pc.dim(`  Accounts with headroom: ${withRoom.join(", ")}`)
            : pc.dim("  No other account has weekly headroom right now.")
    );

    // The cache can be behind a reset or an extra-usage grant, so a person at a terminal decides, as for Fable.
    if (isInteractive()) {
        const proceed = await p.confirm({
            message: "Still want to launch it? (No cancels so you can pick another account)",
            initialValue: true,
            cancel: "back",
        });

        if (p.isCancel(proceed) || !proceed) {
            p.cancel("Cancelled — nothing launched.");
            process.exit(0);
        }

        logger.info(
            { account: accountName, resetsAt: hit.resetsAt },
            "[start] weekly-dead account launched anyway after the confirm"
        );
        return null;
    }

    await out.flush();
    process.exit(1);
}

function scoredHint(account: ScoredAccount): string {
    return account.dataNote ? `${account.why} ${pc.yellow(`[${account.dataNote}]`)}` : account.why;
}

/**
 * `cc opus` / `cc fable` let the usage data choose the account (rules in
 * lib/usage/smart-alias.ts) and print what was picked plus the headroom it was
 * picked on. Returns null when nothing qualifies, so the caller falls back to
 * the picker: an alias never blocks a launch.
 */
async function resolveSmartAlias(
    alias: SmartAlias,
    withToken: AccountEntry[],
    modelId: string | undefined
): Promise<string | null> {
    const scored = await scoreTokenAccounts(withToken, modelId);

    if (!scored) {
        out.printlnErr(pc.yellow("Usage data unavailable — picking manually:"));
        return null;
    }

    const pick = pickSmart(alias, scored);

    if (!pick) {
        out.printlnErr(
            pc.yellow(
                alias === "fable"
                    ? "No account has Fable headroom right now — picking manually:"
                    : "No account has usable weekly headroom right now — picking manually:"
            )
        );
        return null;
    }

    if (pick.warning) {
        out.printlnErr(pc.yellow(`! ${pick.warning}`));
    }

    out.printlnErr(`${pc.cyan("▸")} ${pc.bold(alias)} → ${pick.line}`);

    return pick.accountName;
}

/** Plain alphabetical select — fallback when usage data is unavailable. */
async function plainSelect(withToken: AccountEntry[], defaultName: string): Promise<string> {
    const picked = await p.select({
        message: "Launch Claude Code as which account?",
        initialValue: defaultName,
        options: withToken.map((acc) => ({
            value: acc.name,
            label: acc.label ? `${acc.name} ${pc.dim(`(${acc.label})`)}` : acc.name,
        })),
        cancel: "back",
    });

    if (p.isCancel(picked)) {
        p.cancel("Cancelled");
        process.exit(0);
    }

    return picked as string;
}

/** An automatic pick never lands on an account that cannot serve a turn. */
function canAutopick(account: ScoredAccount): boolean {
    return (
        !account.subscriptionExpired &&
        account.group !== "dead" &&
        account.group !== "expired" &&
        account.tier !== "weekly-blocked"
    );
}

/**
 * The account an automatic pick launches: the first that can serve and whose 5h window will not stall it. The
 * grouped order puts a surplus week that resets soon on top, so on 2026-11-04 an account with 6% of its 5h window
 * left topped the list and won the launch. A starved account wins only when every account that can serve is starved.
 */
export function autopickBest(scored: ScoredAccount[]): ScoredAccount {
    const eligible = scored.filter(canAutopick);

    return eligible.find((s) => s.tier !== "session-starved") ?? eligible[0] ?? scored[0];
}

/**
 * The account a resumed session last ran on, while it can still serve: its week is open and its 5h window is not
 * nearly spent. The prompt cache does not cross accounts, so a thread that moves pays its whole context again, and
 * T3 Code relaunches a thread's claude often (2026-11-01: session 4c749d15 moved accounts on a resume).
 */
export function stickyResumePick(scored: ScoredAccount[], previous: string | null | undefined): ScoredAccount | null {
    if (!previous) {
        return null;
    }

    const entry = scored.find((s) => s.accountName === previous);

    if (!entry || !canAutopick(entry) || entry.tier === "session-starved") {
        return null;
    }

    return entry;
}

/** True when the forwarded args already name a model, which then wins over the session's own. */
export function namesModel(args: string[]): boolean {
    return args.some((arg) => arg === "--model" || arg.startsWith("--model="));
}

/**
 * The model a resume of a known session keeps, unless the args name one: the session's last turn, so the resumed
 * session stays on the model its prompt cache was written with (Claude Code itself takes the default model).
 */
export function resumeModelOf(args: string[]): string | null {
    const sessionId = resumedSessionIdOf(args);

    if (!sessionId || namesModel(args)) {
        return null;
    }

    try {
        const path = canonicalClaudeTranscriptSync(sessionId);
        const model = path ? claudeResumeModel(path) : null;
        logger.info({ sessionId, model }, "[start] the model a resume keeps");
        return model;
    } catch (error) {
        logger.warn({ error, sessionId }, "[start] the resumed session's model could not be read; the default applies");
        return null;
    }
}

/** The session id the passthrough resumes (`--resume <id>`, `--resume=<id>`, `-r <id>`), or null. */
export function resumedSessionIdOf(passthrough: string[]): string | null {
    for (let i = 0; i < passthrough.length; i++) {
        const arg = passthrough[i];
        const value =
            arg === "--resume" || arg === "-r"
                ? passthrough[i + 1]
                : arg.startsWith("--resume=")
                  ? arg.slice("--resume=".length)
                  : undefined;

        if (value !== undefined) {
            return /^\w[\w-]*$/.test(value) ? value : null;
        }
    }

    return null;
}

async function pickAccount(
    withToken: AccountEntry[],
    opts: PickOptions,
    modelId: string | undefined,
    store: AiConfigStore
): Promise<string> {
    if (withToken.length === 1 && !opts.pick && !opts.autopick) {
        return withToken[0].name;
    }

    if (!opts.autopick && !isInteractive()) {
        out.error(pc.red("Account name required in non-interactive mode (or use --autopick)."));
        // "tools claude", not "tools claude start": the verb comes from argv, and `start` is
        // aliased `run`, so naming it here printed `tools claude start run --resume x`.
        out.printlnErr(suggestCommand("tools claude", { add: ["--autopick"] }));
        await out.flush();
        process.exit(1);
    }

    const scored = await scoreTokenAccounts(withToken, modelId);

    if (opts.autopick) {
        if (!scored) {
            out.error(pc.red("Cannot autopick: usage data unavailable."));
            await out.flush();
            process.exit(1);
        }

        const sticky = stickyResumePick(scored, opts.resumedAccount);

        if (sticky) {
            logger.info(
                { account: sticky.accountName, tier: sticky.tier },
                "[start] autopick keeps the resumed session's account"
            );
            out.printlnErr(
                `${TIER_BADGE[sticky.tier]} ${pc.cyan(sticky.accountName)} — the resumed session's account · ${scoredHint(sticky)}`
            );
            return sticky.accountName;
        }

        if (opts.resumedAccount) {
            logger.info(
                { previous: opts.resumedAccount },
                "[start] the resumed session's account cannot serve; picking again"
            );
        }

        // The interactive table still SHOWS the accounts that cannot serve; only the automatic choice skips them.
        const eligible = scored.filter(canAutopick);
        const best = autopickBest(scored);

        if (eligible.length === 0) {
            out.printlnErr(pc.yellow("No account has usable headroom; picking the best of a bad set."));
        }

        if (best.tier === "no-data") {
            out.printlnErr(pc.yellow("No account has usage data; picking the first configured account."));
        }

        out.printlnErr(`${TIER_BADGE[best.tier]} ${pc.cyan(best.accountName)} — ${scoredHint(best)}`);

        const runnerUp = scored.find((s) => s !== best);
        if (runnerUp) {
            out.printlnErr(pc.dim(`  vs ${runnerUp.accountName} — ${runnerUp.why}`));
        }

        return best.accountName;
    }

    if (!scored) {
        const defaultAccount = store.defaultAccount("claude");
        const defaultName =
            defaultAccount && withToken.some((a) => a.name === defaultAccount.name)
                ? defaultAccount.name
                : withToken[0].name;
        return plainSelect(withToken, defaultName);
    }

    const dashboardConfig = await loadDashboardConfig().catch((error) => {
        logger.debug({ error }, "Could not load dashboard config for pace scope; using the default");
        return null;
    });

    const picked = await tableSelectAccount({
        message: "Launch Claude Code as which account?",
        scored,
        accountsByName: new Map(withToken.map((a) => [a.name, { label: a.label, secondary: a.credentials.secondary }])),
        paceScope: dashboardConfig?.paceScope,
    });

    if (picked === null) {
        p.cancel("Cancelled");
        process.exit(0);
    }

    return picked;
}

/**
 * Resolve [name] against token accounts: exact match first, then case-insensitive
 * substring. One match → use it; multiple + TTY → same picker as no-name launch
 * (scoped to the matches); zero → typed error.
 */
async function resolveAccountName(
    nameArg: string,
    withToken: AccountEntry[],
    opts: StartOptions,
    modelId: string | undefined,
    store: AiConfigStore
): Promise<string> {
    const needle = nameArg.toLowerCase();
    const exact = withToken.find((a) => a.name === nameArg || a.name.toLowerCase() === needle);

    if (exact) {
        return exact.name;
    }

    const matches = withToken.filter((a) => a.name.toLowerCase().includes(needle));

    if (matches.length === 1) {
        return matches[0].name;
    }

    if (matches.length > 1) {
        if (!isInteractive() && !opts.autopick) {
            out.error(pc.red(`Account "${nameArg}" is ambiguous in non-interactive mode.`));
            out.printlnErr(pc.dim(`Matches: ${matches.map((a) => a.name).join(", ")}`));
            out.printlnErr(suggestCommand("tools claude", { add: ["--autopick", nameArg] }));
            await out.flush();
            process.exit(1);
        }

        return pickAccount(matches, opts, modelId, store);
    }

    const hasEntry = store.accounts().some((a) => a.id === nameArg || a.name === nameArg);
    if (hasEntry && opts.keychain) {
        out.error(pc.red(`Account "${nameArg}" has no secondary login.`));
        out.printlnErr(pc.dim(`Save one with: ${pc.cyan(toolCommand("claude login-secondary", nameArg))}`));
    } else if (hasEntry) {
        out.error(pc.red(`Account "${nameArg}" has no long-lived token.`));
        out.printlnErr(pc.dim(`Save one with: ${pc.cyan(toolCommand("claude login-long", nameArg))}`));
    } else {
        out.error(pc.red(`Account "${nameArg}" not found.`));
        out.printlnErr(pc.dim(`With token: ${withToken.map((a) => a.name).join(", ")}`));
    }

    await out.flush();
    process.exit(1);
}

/** "12m ago" / "2h ago" / "3d ago" — coarse on purpose, it's a disambiguator. */
function agePhrase(mtimeMs: number): string {
    const minutes = Math.max(0, Math.round((Date.now() - mtimeMs) / 60_000));

    if (minutes < 60) {
        return `${minutes}m ago`;
    }

    const hours = Math.round(minutes / 60);

    return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/**
 * One row: `d8deebf0 · 12m ago · ! limit · in .worktrees/fix · "the prompt"`.
 * The prompt goes in the LABEL rather than clack's `hint` (a hint only renders
 * on the focused row, and every row has to be identifiable) and is trimmed to
 * whatever the terminal has left, so no row wraps.
 */
function sessionLabel(session: SessionSummary): string {
    const short = session.id.slice(0, 8);
    const cells = [
        { plain: short, colored: pc.cyan(short) },
        { plain: agePhrase(session.mtimeMs), colored: agePhrase(session.mtimeMs) },
    ];

    if (session.limitStop) {
        cells.push({ plain: "! limit", colored: pc.yellow("! limit") });
    }

    if (session.subdir) {
        cells.push({ plain: `in ${session.subdir}`, colored: pc.dim(`in ${session.subdir}`) });
    }

    // 3 per separator; the 20 covers the "│  ● " gutter, the quotes, and
    // clack's own wrap margin — it wraps at `columns - prefix.length` on a
    // COLORED prefix, so its escape codes eat ~13 columns of the budget. A row
    // that overshoots wraps onto a second line and the picker turns to mush.
    const used = cells.reduce((n, cell) => n + cell.plain.length + 3, 20);
    const room = (process.stdout.columns ?? 80) - used;

    if (session.lastPrompt && room >= 20) {
        const text =
            session.lastPrompt.length > room ? `${session.lastPrompt.slice(0, room - 1)}…` : session.lastPrompt;
        cells.push({ plain: text, colored: pc.dim(`"${text}"`) });
    }

    return cells.map((cell) => cell.colored).join(pc.dim(" · "));
}

/** True when the user already told claude what to open (`--resume`, `-c`, `-p`, …). */
export function passthroughHandlesSession(passthrough: string[]): boolean {
    return passthrough.some((arg) =>
        [
            "--resume",
            "-r",
            "--continue",
            "-c",
            "--fork-session",
            "--print",
            "-p",
            // Teammate re-attach. Without this, `tools claude teams` attach
            // with `--agent-id` and no `--resume` pops the unrelated
            // limit-killed session picker ("Cancelled, nothing launched").
            "--agent-id",
        ].includes(arg.split("=")[0])
    );
}

/**
 * A session that died on a rate limit is the one case where a NEW session is
 * almost never what was wanted: relaunching under another account is exactly
 * how you carry on. The prompt is gated on the NEWEST session having died that
 * way; the other recent ones ride along so an older thread stays reachable.
 */
async function offerLimitKilledResume(): Promise<string[]> {
    if (!isInteractive()) {
        return [];
    }

    const cwd = process.cwd();
    const sessions = await findRecentSessions(cwd).catch((error) => {
        logger.debug({ error }, "[start] limit-killed session scan failed");
        return [];
    });

    if (!sessions[0]?.limitStop) {
        return [];
    }

    out.printlnErr(
        pc.yellow(`! The last session here stopped on a limit ${pc.dim(`(${agePhrase(sessions[0].mtimeMs)})`)}`)
    );
    out.printlnErr(pc.dim(`  ${sessions[0].limitStop.slice(0, 160)}`));

    const picked = await p.select({
        message: `Resume a session in ${cwd.replace(env.paths.getHome() ?? "", "~")}?`,
        options: [
            ...sessions.map((session) => ({ value: session.id, label: sessionLabel(session) })),
            { value: "", label: "Start fresh" },
        ],
        cancel: "back",
    });

    if (p.isCancel(picked)) {
        p.cancel("Cancelled — nothing launched.");
        process.exit(0);
    }

    return picked ? ["--resume", picked] : [];
}

/**
 * The claude arguments for `--continue` / `--resume [query]`. A resume in a terminal goes through
 * `pickSessionForResume`, bare or with a query: that picker knows which sessions already run in a cmux tab and
 * focuses the tab instead of returning one. A bare `--resume` handed to Claude's own picker could not know, and on
 * 2026-11-03 picking a session that ran in another tab opened a second process on it. Without a terminal, or for an
 * embedding app (`--sdk`), a bare `--resume` still reaches claude as is.
 */
export async function resolveResumeArgs(
    opts: Pick<StartOptions, "continue" | "resume" | "sdk">,
    passthrough: string[],
    deps: {
        interactive?: boolean;
        pick?: (query: string | undefined) => Promise<{ sessionId: string; name: string }>;
    } = {}
): Promise<{ args: string[]; title?: string }> {
    if (opts.continue) {
        if (opts.resume) {
            out.printlnErr(pc.dim("Both --continue and --resume given; using --continue."));
        }

        return { args: ["--continue"] };
    }

    const pick = deps.pick ?? ((query: string | undefined) => pickSessionForResume(query, { allProjects: false }));

    if (opts.resume === true && (opts.sdk || !(deps.interactive ?? isInteractive()))) {
        return { args: ["--resume"] };
    }

    if (opts.resume) {
        const session = await pick(opts.resume === true ? undefined : opts.resume);
        if (!/^[\w-]+$/.test(session.sessionId)) {
            throw new Error(`Invalid session ID: ${session.sessionId}`);
        }

        return { args: ["--resume", session.sessionId], title: session.name };
    }

    // The user said nothing about sessions. Offer the limit-killed one, if the
    // passthrough has not already told claude what to open.
    if (!passthroughHandlesSession(passthrough)) {
        return { args: await offerLimitKilledResume() };
    }

    return { args: [] };
}

/** The `start` launch itself, for `tools claude embed`: never returns, it exits with claude's code. */
export async function runClaudeStart(
    nameArg: string | undefined,
    opts: StartOptions,
    passthrough: string[]
): Promise<never> {
    return main(nameArg, opts, passthrough);
}

async function main(nameArg: string | undefined, opts: StartOptions, passthrough: string[]): Promise<never> {
    if (opts.sdk && (opts.tmux || opts.cmux)) {
        out.error("--sdk cannot be combined with --tmux or --cmux: the embedding app owns claude's stdio.");
        await out.flush();
        process.exit(2);
    }

    const store = await AiConfigStore.load();
    // Presence is metadata: choosing an account reads no secret; the chosen one's token is resolved at launch.
    const withToken = store
        .accounts({ provider: "anthropic-sub" })
        .filter((a) => (opts.keychain ? Boolean(a.credentials.secondary) : Boolean(a.credentials.longLivedToken)));

    if (withToken.length === 0) {
        if (opts.keychain) {
            out.error(pc.red("No accounts with a secondary login."));
            out.printlnErr(
                pc.dim(`Run ${pc.cyan(toolCommand("claude login-secondary", "<name>"))} first to save one.`)
            );
        } else {
            out.error(pc.red("No accounts with a long-lived token."));
            out.printlnErr(
                pc.dim(
                    `Run ${pc.cyan(toolCommand("claude login-long"))} first to save one (see \`claude setup-token\`).`
                )
            );
        }
        await out.flush();
        process.exit(1);
    }

    const explicitModelId = opts.model ? await resolveModel(opts.model) : undefined;
    const alias = smartAliasOf(
        nameArg,
        withToken.map((a) => a.name)
    );

    // `cc opus` / `cc fable` name a model as well as a strategy. An explicit
    // --model always wins.
    const modelId =
        explicitModelId ?? (alias === "opus" ? OPUS_MODEL_OPTION : alias === "fable" ? FABLE_MODEL_OPTION : undefined);

    const resumedSessionId =
        resumedSessionIdOf(passthrough) ??
        (typeof opts.resume === "string" && UUID_RE.test(opts.resume) ? opts.resume : null);
    const pickOpts: PickOptions = {
        ...opts,
        resumedAccount: resumedSessionId ? accountFromPinJournal(resumedSessionId) : null,
    };
    const tokenNames = withToken.map((a) => a.name);
    const hostProbe = opts.sdk === true && isHostProbe(passthrough);
    // A probe takes the account the last real embed launch picked: it sends no turn, so it needs no usage ranking.
    const automatic = !alias && (opts.autopick === true || isAutoAccount(nameArg, tokenNames));
    const probeAccount = hostProbe && automatic ? readEmbedLastPick(tokenNames) : null;
    let accountName: string;

    if (probeAccount) {
        logger.info({ account: probeAccount }, "[start] host probe reuses the last embed pick");
        accountName = probeAccount;
    } else if (alias) {
        accountName =
            (await resolveSmartAlias(alias, withToken, modelId)) ??
            (await pickAccount(withToken, pickOpts, modelId, store));
    } else if (
        isAutoAccount(
            nameArg,
            withToken.map((a) => a.name)
        )
    ) {
        accountName = await pickAccount(withToken, { ...pickOpts, autopick: true }, modelId, store);
    } else if (nameArg) {
        accountName = await resolveAccountName(nameArg, withToken, opts, modelId, store);
    } else {
        accountName = await pickAccount(withToken, pickOpts, modelId, store);
    }

    // Only an automatic pick is remembered: the probes of an auto instance must land where its threads do.
    if (opts.sdk && !hostProbe && automatic) {
        writeEmbedLastPick(accountName);
    }

    const account = withToken.find((a) => a.name === accountName)!;
    // Resolved here, where the launch spends it: only the account that is launched.
    const longLivedToken = opts.keychain ? undefined : await resolveSecret(account.credentials.longLivedToken);

    if (!opts.keychain && !longLivedToken) {
        out.error(pc.red(`The long-lived token of "${accountName}" could not be read from the vault.`));
        await out.flush();
        process.exit(1);
    }

    const limitNote = await weeklyGate(accountName, opts.sdk === true);

    if (!opts.keychain) {
        await warnKeychainLimits(accountName, store, modelId);
    }

    const resume = await resolveResumeArgs(opts, passthrough);
    const resumeArgs = resume.args;
    const keptModel = modelId ? null : resumeModelOf([...resumeArgs, ...passthrough]);
    const launchModelId = modelId ?? keptModel ?? undefined;

    if (keptModel) {
        out.printlnErr(
            pc.dim(`Keeping the session's model ${keptModel} (its last turn), so its prompt cache still fits.`)
        );
    }

    await guardFableHeadroom(accountName, modelId, resumeArgs.length > 0);

    let injectedUuid: string | undefined;
    let foreignBackupPath: string | undefined;

    if (tmuxKeychainPrintConflict(opts.tmux, opts.keychain, passthrough)) {
        out.error(
            "--tmux --keychain cannot be combined with --print/-p. The detached tmux session would race keychain restore."
        );
        await out.flush();
        process.exit(1);
    }

    if (opts.keychain) {
        const { preSync, foreign } = await inspectKeychainBeforeInject();

        if (preSync.status === "unreadable") {
            out.error(
                pc.red(
                    `The keychain holds a Claude Code login that cannot be read (${preSync.reason}). ` +
                        "Refusing to overwrite it; the keychain is untouched. Unlock the login keychain and run again."
                )
            );
            await out.flush();
            process.exit(1);
        }

        if (preSync.status === "synced") {
            out.printlnErr(pc.dim(`Keychain held a rotated login — synced back to "${preSync.account}".`));
        }

        if (foreign) {
            const who = foreign.uuid ? `account uuid ${foreign.uuid}` : "an unknown account";
            if (!isInteractive()) {
                out.error(
                    pc.red(
                        `Keychain holds a Claude Code login for ${who} that no configured secondary login matches. ` +
                            "Refusing to overwrite it non-interactively."
                    )
                );
                await out.flush();
                process.exit(1);
            }

            const proceed = await p.confirm({
                message:
                    `The keychain holds a Claude Code login for ${who} (probably a direct /login). ` +
                    "Back it up and restore it after this session?",
                initialValue: false,
                cancel: "back",
            });

            if (p.isCancel(proceed) || !proceed) {
                p.cancel("Cancelled — keychain untouched.");
                process.exit(0);
            }
        }

        // Re-read: the pre-inject sync may have refreshed this account's secondary tokens.
        const secondary = await resolvedSecondary((await AiConfigStore.load()).account(account.id));

        if (!secondary) {
            out.error(pc.red(`Account "${accountName}" lost its secondary login — run login-secondary again.`));
            await out.flush();
            process.exit(1);
        }

        injectedUuid = secondary.accountUuid;
        foreignBackupPath = await injectSecondaryLogin(secondary, foreign !== null);
    } else {
        await ensureOnboardingSkippedForOAuthToken();
    }

    const shell = env.paths.getShell("/bin/sh");
    const cmd = opts.sdk
        ? resolveClaudeBinaryForTeammates()
        : opts.cmux
          ? await findCmuxTeamsCommand(shell)
          : await findClaudeCommand();

    const extraArgs = buildLaunchArgs({ modelId: launchModelId, resumeArgs, passthrough, cmux: opts.cmux === true });

    const suffix = extraArgs.length > 0 ? ` ${extraArgs.map(shellQuote).join(" ")}` : "";
    const detail = [
        account.label ? `(${account.label})` : "",
        launchModelId ? `model ${pc.magenta(launchModelId)}` : "",
        opts.cmux ? pc.cyan("via cmux claude-teams") : "",
        resumeArgs.length > 0 ? pc.dim(resumeArgs.join(" ")) : "",
    ]
        .filter(Boolean)
        .join(" ");

    const mode = opts.keychain ? "keychain login" : "long-lived token";
    const headless = isHeadlessPassthrough(passthrough);
    if (!headless) {
        out.printlnErr(pc.dim(`Starting Claude as ${pc.cyan(accountName)} (${mode})${detail ? ` ${detail}` : ""}...`));
    }

    logger.debug(
        { cmd, accountName, modelId, resumeArgs, passthrough, extraArgs, mode, headless, tmux: opts.tmux },
        "Spawning claude"
    );

    let launchEnv: Record<string, string | undefined>;

    if (opts.keychain) {
        // Keychain auth: the env token must NOT be set (it takes precedence
        // over the keychain), and the full-scope login needs none of the
        // setup-token workarounds — the bootstrap catalog loads natively.
        // TOOLS_CLAUDE_ACCOUNT lets the statusline (a child of claude) show
        // which account this session was launched as.
        launchEnv = {
            ...env.getProcessEnv(),
            [accountEnvVar("claude")]: account.name,
            TOOLS_CLAUDE_AUTH: "keychain",
        };
        delete launchEnv.CLAUDE_CODE_OAUTH_TOKEN;
        // A keychain login has its own scopes and plan; a pinned parent's scopes and plan name belong to the token
        // removed above; an inherited plan name makes Claude Code skip the policy fetch that Code Mode needs.
        delete launchEnv.CLAUDE_CODE_OAUTH_SCOPES;
        delete launchEnv.CLAUDE_CODE_SUBSCRIPTION_TYPE;
    } else {
        launchEnv = tokenLaunchEnv(account, {
            value: longLivedToken ?? "",
            scopes: account.credentials.longLivedTokenScopes,
        });
    }

    // Claude Code's own Bash edit-diff renderer is otherwise gated by a per-account
    // rollout, so accounts outside that cohort never see it. Default it on for every launch,
    // but keep an explicit value: `CLAUDE_CODE_BASH_EDIT_DIFF=0` is how a user turns it off.
    // Not when the settings switched it off (`tools agents hooks install` does, for the diff hook
    // that replaces it): the variable wins over the setting, so forcing it brought back a diff
    // that shows other sessions' edits (2026-10-15).
    if (launchEnv.CLAUDE_CODE_BASH_EDIT_DIFF === undefined && nativeDiffState() !== "off") {
        launchEnv.CLAUDE_CODE_BASH_EDIT_DIFF = "1";
    }

    // A session in a terminal is tagged, so the question after it quits can name the session it ran.
    const launchTag = opts.sdk || headless ? null : newLaunchTag();
    launchEnv = withLaunchTag(launchEnv, launchTag);

    // Agent-team tmux teammates do NOT inherit CLAUDE_CODE_OAUTH_TOKEN (CC spawn
    // allowlist). Point CLAUDE_CODE_TEAMMATE_COMMAND at a per-PID wrapper that
    // re-exports this launch env. See Claude/Bugs/TeammateTmuxNotRespectingOauthTokens.
    // --sdk skips it: an embedding app has no tmux teammates, and it probes often enough
    // that a killed probe would leave the token file behind.
    let teammateWrapperPath: string | undefined;
    if (!opts.keychain && !opts.sdk && longLivedToken) {
        try {
            sweepStaleTeammateWrappers();
            const installed = installTeammateWrapper({
                claudeBin: resolveClaudeBinaryForTeammates(),
                env: {
                    accountName: account.name,
                    oauthToken: longLivedToken,
                    // The lead's own values, so a teammate starts Code Mode exactly when its lead does.
                    oauthScopes: launchEnv.CLAUDE_CODE_OAUTH_SCOPES,
                    subscriptionType: launchEnv.CLAUDE_CODE_SUBSCRIPTION_TYPE,
                    fableModel: FABLE_MODEL_ID,
                    customModelOption: FABLE_MODEL_OPTION,
                    customModelOptionName: FABLE_MODEL_OPTION_NAME,
                    customModelOptionDescription: FABLE_MODEL_OPTION_DESCRIPTION,
                },
            });
            teammateWrapperPath = installed.path;
            launchEnv.CLAUDE_CODE_TEAMMATE_COMMAND = installed.path;
        } catch (error) {
            logger.warn({ error }, "[start] teammate OAuth wrapper install failed — tmux mates may not auth");
        }
    }

    let exitCode: number;
    // True when claude ran in this process's own terminal and quit there; the new tmux session path attaches a client.
    let ranHere = false;

    try {
        if (opts.sdk) {
            exitCode = await runClaudeBinaryDirect({
                argv: [cmd, ...extraArgs],
                env: launchEnv,
                steer: steerModeFromEnv(),
                ...(limitNote ? { stdoutLines: (line: string) => annotateLimitLine(line, limitNote) } : {}),
            });
        } else if (opts.tmux) {
            const {
                currentTmuxSessionName,
                launchCommandInTmux,
                renameTargetForCurrentSession,
                renameTmuxAndBoundTtyd,
                tmuxNameFromResumeTitle,
            } = await import("../lib/tmux-launch");
            const desiredName = tmuxNameFromResumeTitle(resume.title, `claude-${accountName}`);
            const currentName = await currentTmuxSessionName();

            if (currentName) {
                const target = await renameTargetForCurrentSession(currentName, desiredName);
                await renameTmuxAndBoundTtyd(currentName, target);
                const foreground = terminalForegroundOwner(0);
                const proc = Bun.spawn({
                    cmd: [shell, "-ic", `exec ${cmd}${suffix}`],
                    stdio: ["inherit", "inherit", headless ? "pipe" : "inherit"],
                    env: launchEnv,
                });
                const stderrPump = headless && proc.stderr ? forwardStderrDroppingZleNoise(proc.stderr) : null;
                exitCode = await proc.exited;
                ranHere = takeTerminalBack(foreground, proc.pid);
                if (stderrPump) {
                    await stderrPump;
                }
            } else {
                const launched = await launchCommandInTmux({
                    sessionName: desiredName,
                    cwd: process.cwd(),
                    argv: [shell, "-ic", `exec ${cmd}${suffix}`],
                    env: launchEnv,
                    attach: !headless,
                });
                if (launched.name !== desiredName && resume.title) {
                    await renameTmuxAndBoundTtyd(launched.name, desiredName).catch((error) => {
                        logger.debug({ error, from: launched.name, to: desiredName }, "[start] tmux rename skipped");
                    });
                }
                exitCode = launched.exitCode;
            }
        } else {
            const foreground = terminalForegroundOwner(0);
            const proc = Bun.spawn({
                cmd: [shell, "-ic", `exec ${cmd}${suffix}`],
                stdio: ["inherit", "inherit", headless ? "pipe" : "inherit"],
                env: launchEnv,
            });

            const stderrPump = headless && proc.stderr ? forwardStderrDroppingZleNoise(proc.stderr) : null;

            exitCode = await proc.exited;
            ranHere = takeTerminalBack(foreground, proc.pid);
            if (stderrPump) {
                await stderrPump;
            }
        }

        if (opts.keychain) {
            try {
                const result = await finishKeychainSession(injectedUuid, foreignBackupPath);

                if (result.status === "synced") {
                    out.printlnErr(pc.dim(`Synced rotated keychain tokens back to "${result.account}".`));
                } else if (result.status === "unreadable") {
                    const backup = foreignBackupPath ? ` Your earlier login is backed up at ${foreignBackupPath}.` : "";
                    out.printlnErr(
                        pc.yellow(
                            `Keychain entry is unreadable after the session — left untouched, nothing synced.${backup}`
                        )
                    );
                } else if (result.status === "no-match") {
                    out.printlnErr(
                        pc.yellow(
                            `Keychain now holds a different login (uuid ${result.uuid}) — left untouched, nothing synced.`
                        )
                    );
                }
            } catch (err) {
                logger.error({ err }, "[keychain] post-session sync failed");
                out.printlnErr(pc.red(`Keychain sync-back failed: ${err instanceof Error ? err.message : err}`));
            }
        }
    } finally {
        // The wrapper holds the OAuth token in plaintext — it must be unlinked
        // before we leave, and process.exit() inside the try would skip this.
        removeTeammateWrapper(teammateWrapperPath);
    }

    // After the finally: a relaunch never returns, and the wrapper above holds this launch's token in plaintext.
    const next =
        ranHere && !headless
            ? await offerAccountSwitch({
                  accountName,
                  opts,
                  passthrough,
                  resumeArgs,
                  launchTag,
                  modelId: launchModelId,
              })
            : null;

    if (next) {
        return main(undefined, next.opts, next.passthrough);
    }

    process.exit(exitCode);
}

/**
 * Takes the terminal back after claude quit (`reclaimTerminalForeground`: the `zsh -ic` that ran it leaves the
 * terminal to its own dead group), so a prompt or the exit does not stop this process with SIGTTOU. True when this
 * process holds the terminal now.
 */
function takeTerminalBack(initial: number | null, childGroup: number): boolean {
    if (!process.stdin.isTTY) {
        return false;
    }

    const state = reclaimTerminalForeground(0, { initial, childGroup });
    logger.debug({ state }, "[start] the terminal after claude quit");
    return state.status === "kept" || state.status === "reclaimed";
}

/** A cached reading younger than this is used as it is; the usage daemon refreshes the cache every minute. */
const EXIT_USAGE_FRESH_MS = 120_000;
/** The live read after a quit waits this long, then the question goes by the cached reading (or is not asked). */
const EXIT_USAGE_DEADLINE_MS = 5_000;

/** The account's usage as claude quit: the shared cache when it is fresh, else one live read with a deadline. */
async function usageAtExit(accountName: string): Promise<AccountUsage | undefined> {
    const cached = await peekSharedUsage().catch((error) => {
        logger.debug({ error }, "[start] usage cache peek after the quit failed");
        return null;
    });
    const cachedRow = cached?.accounts.find((row) => row.accountName === accountName);

    if (cached && cachedRow && Date.now() - cached.fetchedAt < EXIT_USAGE_FRESH_MS) {
        return cachedRow;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"deadline">((resolve) => {
        timer = setTimeout(() => resolve("deadline"), EXIT_USAGE_DEADLINE_MS);
    });

    try {
        const live = await Promise.race([getSharedAccountsUsage({ accountFilter: [accountName] }), deadline]);

        if (live === "deadline") {
            logger.info({ account: accountName }, "[start] the usage read after the quit passed its deadline");
            return cachedRow;
        }

        return live.find((row) => row.accountName === accountName) ?? cachedRow;
    } catch (error) {
        logger.warn({ error, account: accountName }, "[start] the usage read after the quit failed");
        return cachedRow;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * After claude quit in this terminal on an account with little quota left (`launch.lowQuotaSwitch` in the claude
 * config: under 10% of the 5-hour window or under 5% of a weekly limit), asks "Do you want to switch to another
 * account?". Yes returns the relaunch: the usage-ranked account picker, then the same session resumed there.
 */
async function offerAccountSwitch(input: {
    accountName: string;
    opts: StartOptions;
    passthrough: string[];
    resumeArgs: string[];
    launchTag: LaunchTag | null;
    modelId: string | undefined;
}): Promise<{ opts: StartOptions; passthrough: string[] } | null> {
    if (!isInteractive() || !process.stdout.isTTY) {
        return null;
    }

    const setting = (await launchPreferences()).lowQuotaSwitch;

    if (!setting.enabled) {
        return null;
    }

    const launched = input.launchTag ? await sessionOfLaunch(input.launchTag.id) : null;
    const sessionId = launched ?? resumedSessionIdOf([...input.resumeArgs, ...input.passthrough]);

    // A tool quit this session on purpose and resumes it itself (`tools cmux agents restart`): a question here would
    // hold the tab its resume command is typed into.
    if (sessionId && takePlannedQuit("claude", sessionId)) {
        logger.info(
            { account: input.accountName, sessionId },
            "[start] the quit was planned by a tool; no account question"
        );
        return null;
    }

    const usage = await usageAtExit(input.accountName);
    const model = (sessionId ? resumeModelOf(["--resume", sessionId]) : null) ?? input.modelId;
    const hit = lowQuotaHit({ usage, modelFamily: model ? modelFamilyOf(model) : undefined, setting });

    logger.info(
        { account: input.accountName, hit, sessionId, fromLaunchTag: launched !== null, setting },
        "[start] quota check after claude quit"
    );

    if (!hit) {
        return null;
    }

    out.printlnErr(
        pc.yellow(
            `! "${input.accountName}" has ${Math.round(hit.leftPct)}% of its ${LOW_QUOTA_WINDOW_NAMES[hit.window]} left (${resetPhrase(hit.resetsAt)}).`
        )
    );

    const yes = await p.confirm({
        message: "Do you want to switch to another account?",
        initialValue: true,
        cancel: "back",
    });

    if (p.isCancel(yes) || !yes) {
        return null;
    }

    logger.info({ from: input.accountName, sessionId }, "[start] switching accounts after the quit");
    return switchRelaunch({
        opts: { ...input.opts, model: model ?? input.opts.model },
        passthrough: input.passthrough,
        sessionId,
    });
}

/**
 * Splits `start [name] [-- args…]` operands. Commander binds the first operand to `[name]` even when
 * it came after `--`, so `tools claude run -- "fix the bug"` used the prompt as an account name.
 * Only an operand before the `--` in `argv` is a name; everything after it is passed to claude.
 */
export function splitStartOperands(input: { name: string | undefined; operands: string[]; argv: string[] }): {
    nameArg: string | undefined;
    passthrough: string[];
} {
    const dash = input.argv.indexOf("--");
    const afterDash = dash >= 0 ? input.argv.length - dash - 1 : 0;
    const nameBeforeDash = input.operands.length > afterDash;

    // `start -- --foo` binds "--foo" to [name]; treat leading-dash names as passthrough
    if (input.name === undefined || input.name.startsWith("-") || !nameBeforeDash) {
        return { nameArg: undefined, passthrough: input.operands };
    }

    return { nameArg: input.name, passthrough: input.operands.slice(1) };
}

export function registerStartCommand(program: Command): void {
    const startCmd = program
        .command("start [name]")
        .description(
            "Launch Claude Code using a saved long-lived token (CLAUDE_CODE_OAUTH_TOKEN). " +
                "[name] matches account names by exact or substring (TTY prompts when ambiguous); " +
                '"auto" picks the account with the most headroom, like --autopick. ' +
                "Args after -- are passed through to claude."
        )
        .allowExcessArguments(true)
        .option("--pick", "Pick the account from a usage-ranked list (best first, with reasoning)")
        .option("-a, --autopick", "Auto-pick the best account by usage headroom heuristic")
        .option("-m, --model <spec>", "Model to launch: alias or substring filter (fable, opus, 4.8 1m, ...)")
        .option(
            "-e, --effort <level>",
            "Reasoning effort: claude's own --effort, or the :<effort> suffix for an ai-proxy target (account/provider)"
        )
        .option(
            "-r, --resume [query]",
            "Resume a session: bare lists this folder's sessions, a query searches; a session already running in cmux is focused"
        )
        .option("-c, --continue", "Continue the most recent session")
        .option(
            "--keychain",
            "Run logged-in via the account's secondary login injected into the macOS keychain " +
                "(instead of CLAUDE_CODE_OAUTH_TOKEN); rotated tokens sync back to the account on exit"
        )
        .option(
            "--cmux",
            "Launch through `cmux claude-teams` instead of claude directly (agent teams + tmux shim so " +
                "Claude's tmux calls become cmux splits); all other args forward unchanged. Adds " +
                "--dangerously-skip-permissions to match the shell wrapper cmux bypasses, unless you pass " +
                "your own permission flag"
        )
        .option(
            "--tmux",
            "Create a tmux session and launch Claude inside it. Already inside tmux (ttyd): rename " +
                "that session (and the bound ttyd tab) from the resumed session title, then launch here."
        )
        .option(
            "--sdk",
            "Act as the claude binary for an app that embeds Claude Code (T3 Code, the Agent SDK): run the " +
                "real executable with no shell, so the app's own permission mode applies, and pass signals on"
        )
        .option(
            "--cross-messages",
            `Deliver messages from other sessions and scripts (\`${toolCommand("claude message")}\`) without asking: passes --settings {"crossSessionInbound":"accept"}. Without this flag or --no-cross-messages, the claude config's launch.crossSessionInbound decides (default accept; \`${toolCommand("claude config cross-messages")}\`)`
        )
        .option(
            "--no-cross-messages",
            "Do not pass the accept setting for this run, whatever launch.crossSessionInbound says: Claude Code's own settings decide"
        )
        .action(async (name: string | undefined, opts: StartOptions, command: Command) => {
            const split = splitStartOperands({ name, operands: command.args, argv: process.argv });
            const nameArg = split.nameArg;
            const launch = await launchPreferences();
            const crossMessages = resolveCrossMessages({
                flag: opts.crossMessages,
                configured: launch.crossSessionInbound,
                passthrough: split.passthrough,
            });
            logger.debug(
                { flag: opts.crossMessages, configured: launch.crossSessionInbound, crossMessages },
                "claude run: cross-session messages resolved"
            );
            const resolved = startPassthrough(crossMessages, split.passthrough);

            if ("error" in resolved) {
                out.error(resolved.error);
                process.exitCode = 2;
                await out.flush();
                return;
            }

            const effortGiven = resolved.args.some((arg) => arg === "--effort" || arg.startsWith("--effort="));

            if (opts.effort && effortGiven) {
                out.error("Pass the effort once: -e, or --effort after --, not both.");
                process.exitCode = 2;
                await out.flush();
                return;
            }

            const passthrough =
                opts.effort && !nameArg?.includes("/") ? [...resolved.args, "--effort", opts.effort] : resolved.args;

            // No Anthropic account name contains a slash, but every ai-proxy target
            // does (`martin/grok`, `work/xai/grok-4.6`). That makes the split
            // unambiguous, so `claude run martin/grok -m 4.6` reaches the proxy
            // launcher without a second command name to remember.
            if (nameArg?.includes("/")) {
                await runProxySession(nameArg, { model: opts.model, effort: opts.effort }, passthrough);
                return;
            }

            try {
                await main(nameArg, opts, passthrough);
            } catch (error) {
                if (error instanceof Error && (error.name === "ExitPromptError" || error.message === "Cancelled")) {
                    process.exit(0);
                }
                throw error;
            }
        });

    startCmd.alias("run");
}
