import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createGrokUsageParser } from "@genesiscz/utils/agent-sessions/readers/grok-usage";
import { stripModelVariantSuffix } from "@genesiscz/utils/ai/catalog";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { providerHomeSource } from "@genesiscz/utils/ai/usage/attribution/session-account";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    isNativeTranscript,
    nativeSessionRoots,
    nativeTranscriptMaxDepth,
} from "@genesiscz/utils/providers/session-paths";
import { spendScopeRoots } from "./account-scope";
import { isRecord } from "./parse-helpers";
import type { DriverRoot, MonitorDriver } from "./types";

/**
 * Grok CLI sessions: `~/.grok/sessions/<url-encoded-cwd>/<session-id>/updates.jsonl`
 * (`GROK_HOME` overrides the root). Only `updates.jsonl` carries usage —
 * `events.jsonl` and `chat_history.jsonl` are ignored, matching ccusage's
 * discovery (`rust/adapters/grok/src/paths.rs:32` `discover_session_files`).
 *
 * The usage line is a JSON-RPC notification:
 * `{"timestamp":…,"params":{"update":{"sessionUpdate":"turn_completed","usage":{…}}}}`,
 * with a per-model breakdown under `usage.modelUsage`.
 *
 * Token and cost semantics mirror `parse_session_files`
 * (`rust/adapters/grok/src/parser.rs:207-325`):
 *   - `cachedReadTokens` and `cacheCreationTokens` are SUBSETS of `inputTokens`,
 *     so billable input is `input - cachedRead - cacheCreation`
 *     (`split_input_tokens`, parser.rs:170).
 *   - `reasoningTokens` is a subset of `outputTokens` and is never billed twice.
 *   - `costUsdTicks` is fixed-point USD at 1e-10 per tick (parser.rs:140-153).
 *     ccusage treats it as authoritative; here it is NOT the list price but the
 *     Grok CLI's plan metering (0.34x list since 2026-09-16), so it rides on the
 *     event as `recordedCostUsd` and prices only a model without a catalog rate
 *     (`recordedCost: "metering"` below, applied by `priceUsage` in `priced-usage.ts`).
 *   - a row sums the turn's `modelCalls`, so it is `aggregate` and prices at the
 *     base band: no single request's prompt length survives.
 *   - dedup is `eventId|model` (`eventId` alone for a turn without `modelUsage`), falling
 *     back to the token fingerprint.
 */

/** `summary.json` next to `updates.jsonl` names the session's model. */
function readSessionModel(file: string): string | undefined {
    const summary = join(dirname(file), "summary.json");

    if (!existsSync(summary)) {
        return undefined;
    }

    try {
        const parsed: unknown = SafeJSON.parse(readFileSync(summary, "utf8"), { strict: true });

        if (isRecord(parsed) && typeof parsed.current_model_id === "string") {
            return parsed.current_model_id;
        }
    } catch (err) {
        logger.debug({ err, summary }, "ai-spend grok: unreadable session summary");
    }

    return undefined;
}

/**
 * `grok-4.6-build` is the build-agent flavour of `grok-4.6`, so peel the
 * `-build` suffix as ccusage's `pricing_candidates` does
 * (`rust/adapters/grok/src/parser.rs:177`). The `xai/` and `x-ai/` prefixed
 * candidates ccusage also tries are skipped: this tool's pricing table is keyed
 * by bare catalog ids, so a prefixed key can never hit.
 */
function grokPriceCandidates(model: string): string[] {
    const candidates: string[] = [];
    const push = (value: string | null): void => {
        if (value && !candidates.includes(value)) {
            candidates.push(value);
        }
    };

    const stripped = model.startsWith("[grok] ") ? model.slice("[grok] ".length).trim() : model.trim();

    push(stripped);
    push(stripModelVariantSuffix(stripped));

    if (stripped.endsWith("-build")) {
        const base = stripped.slice(0, -"-build".length);
        push(base);
        push(stripModelVariantSuffix(base));
    }

    return candidates;
}

export const grokDriver: MonitorDriver = {
    id: "grok",

    roots(home: string): string[] {
        return nativeSessionRoots("grok", home);
    },

    /**
     * The account's own home, plus every `~/.genesis-tools/grok/worker-home*`
     * when it owns the default login — the harness authenticates workers with
     * that credential, so their turns are this account's spend, and they never
     * reach the call log.
     */
    rootsForAccounts(accounts: AccountEntry[]): DriverRoot[] {
        return spendScopeRoots({ agent: "grok", accounts });
    },

    isTranscript(name: string): boolean {
        return isNativeTranscript("grok", name);
    },

    // sessions/<encoded-cwd>/<session-id>/updates.jsonl
    maxDepth: nativeTranscriptMaxDepth("grok"),

    createParser(options) {
        return createGrokUsageParser({
            ...options,
            resolveCurrentModel: () => readSessionModel(options.file),
        });
    },

    priceCandidates: grokPriceCandidates,

    // Grok Build records `costUsdTicks` per turn, and it is the CLI's own metering, not xAI's list rate: over the 44
    // grok worker turn logs on this machine, recorded / list was about 1.00-1.13 until 2026-09-04, then 0.17, 0.20,
    // and 0.34 on every turn since 2026-09-16 (four grok-4.7 turns fit 0.34 x $2 / $0.50 / $6 exactly;
    // rl-grok-pr512 recorded $2.44 against a $7.18 list price, 2026-10-14). Pricing grok from the catalog keeps
    // "API-equivalent" meaning list price; the recorded figure stays a fallback for a model the catalog cannot price.
    recordedCost: "metering",

    // Each Grok home belongs to its own account.
    sharedAccountRow: null,

    // Native grok is `<project>/<sessionId>/updates.jsonl`.
    spendLayout: {
        kind: "path",
        session: (file) => basename(dirname(file)),
        project: (file) => basename(dirname(dirname(file))),
    },

    // ai-spend keys Grok usage by the session id itself (the session folder's name).
    spendSessionId: (sessionId) => sessionId,

    // Each Grok home belongs to its own account; an unbound one falls back to the session's pin.
    sessionAccount: providerHomeSource,

    // `<encoded cwd>/<session id>/updates.jsonl`; the project label is the cwd's last folder.
    transcriptOwner(file) {
        const sessionId = basename(dirname(file));
        const encoded = basename(dirname(dirname(file)));
        let cwd = encoded;

        try {
            cwd = decodeURIComponent(encoded);
        } catch (err) {
            logger.debug({ err, encoded }, "ai-spend grok: session folder parent is not URI-encoded");
        }

        return { sessionId, leadSessionId: sessionId, subagent: false, project: basename(cwd) };
    },
};

/** This harness's spend part, the export `drivers/index.ts` loads by the harness id. */
export const spendPart = grokDriver;
