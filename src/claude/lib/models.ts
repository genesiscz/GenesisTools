/**
 * Claude models launchable via `claude --model`, plus alias/substring
 * resolution for the `tools claude start --model` flag. Derived from the
 * curated registry (`@genesiscz/utils/ai/catalog`) — a model appears
 * here only when it carries a `cli` entry there. Grouped by family, newest
 * first within each family; picker order follows this order.
 */

import { byProvider, type ModelFamily } from "@genesiscz/utils/ai/catalog";

export type ClaudeModelFamily = ModelFamily;

export interface ClaudeModel {
    id: string;
    family: ClaudeModelFamily;
    label: string;
    /** Model supports the `[1m]` 1M-context variant suffix in Claude Code. */
    supports1m?: boolean;
    /** Catalog aliases (`fable`, `opus`, ...) that resolve straight to this model. */
    aliases?: string[];
}

const FAMILY_ORDER: ClaudeModelFamily[] = ["fable", "opus", "sonnet", "haiku", "mythos"];

export const CLAUDE_MODELS: ClaudeModel[] = FAMILY_ORDER.flatMap((family) =>
    byProvider("anthropic")
        .filter((model) => model.family === family && model.flags?.cli)
        .map((model) => ({
            id: model.flags?.cli?.id ?? model.id,
            family,
            label: model.flags?.cli?.label ?? model.displayName,
            supports1m: model.flags?.supports1m,
            aliases: model.aliases,
        }))
);

export interface LaunchableModel {
    /** Exact string passed to `claude --model`, e.g. `claude-opus-4-8[1m]`. */
    id: string;
    label: string;
    family: ClaudeModelFamily;
}

export function listLaunchableModels(): LaunchableModel[] {
    const result: LaunchableModel[] = [];

    for (const model of CLAUDE_MODELS) {
        result.push({ id: model.id, label: model.label, family: model.family });

        if (model.supports1m) {
            result.push({ id: `${model.id}[1m]`, label: `${model.label} — 1M context`, family: model.family });
        }
    }

    return result;
}

export type ModelResolution =
    | { kind: "exact"; model: LaunchableModel }
    | { kind: "ambiguous"; candidates: LaunchableModel[] }
    /** A full `claude-*` id the catalog does not know yet, passed to `claude --model` as written. */
    | { kind: "passthrough"; id: string }
    | { kind: "none" };

/** A full Claude model id, optionally with the `[1m]` suffix: what a session transcript records. */
const FULL_CLAUDE_ID = /^claude-[a-z]+(?:-[a-z0-9]+)+(?:\[1m\])?$/;

/** Lowercase, dots → dashes, brackets stripped, so "4.8 1m" matches "claude-opus-4-8[1m]". */
function normalize(text: string): string {
    return text.toLowerCase().replace(/\./g, "-").replace(/[[\]]/g, "");
}

/**
 * Resolve a `--model` spec: exact id, alias (fable/opus/sonnet/haiku), or
 * whitespace-separated substring tokens that must all match (filter-picker).
 */
export function resolveModelSpec(spec: string): ModelResolution {
    const launchable = listLaunchableModels();
    const trimmed = spec.trim();
    const exact = launchable.find((m) => m.id === trimmed);
    if (exact) {
        return { kind: "exact", model: exact };
    }

    const aliased = CLAUDE_MODELS.find((m) => m.aliases?.includes(trimmed.toLowerCase()));
    const aliasedLaunchable = aliased && launchable.find((m) => m.id === aliased.id);
    if (aliasedLaunchable) {
        return { kind: "exact", model: aliasedLaunchable };
    }

    // A resume names the model its session ran on, and a model released after the catalog's last
    // update must not make that resume fail; claude itself reports an id it does not serve.
    if (FULL_CLAUDE_ID.test(trimmed)) {
        return { kind: "passthrough", id: trimmed };
    }

    const tokens = normalize(trimmed)
        .split(/[\s,]+/)
        .filter(Boolean);
    if (tokens.length === 0) {
        return { kind: "none" };
    }

    const candidates = launchable.filter((m) => {
        const haystack = normalize(m.id);
        return tokens.every((t) => haystack.includes(t));
    });

    if (candidates.length === 1) {
        return { kind: "exact", model: candidates[0] };
    }

    if (candidates.length > 1) {
        return { kind: "ambiguous", candidates };
    }

    return { kind: "none" };
}

const FAMILY_IN_ID = /^claude-(fable|opus|sonnet|haiku|mythos)-/;

/** Family of a resolved model id (used to pick the binding weekly bucket). */
export function modelFamilyOf(modelId: string): ClaudeModelFamily | undefined {
    const base = modelId.replace(/\[1m\]$/, "");
    const known = CLAUDE_MODELS.find((m) => m.id === base)?.family;

    if (known) {
        return known;
    }

    const family = FAMILY_IN_ID.exec(base)?.[1];
    return FAMILY_ORDER.find((candidate) => candidate === family);
}
