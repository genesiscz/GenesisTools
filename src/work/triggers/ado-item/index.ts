/** The ado-item trigger kind: an Azure DevOps work item is closed, changes its state, or reaches a named state. */
import { azCliGetJson } from "@genesiscz/utils/azure-devops/az-cli";
import { azureConfigInput, readAzureConfigFile } from "@genesiscz/utils/azure-devops/config-file";
import { type AdoGetJson, readWorkItemState } from "@genesiscz/utils/azure-devops/work-item";
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { readOnce, untilAborted } from "../read";

export interface AdoTarget {
    /** "https://dev.azure.com/org" */
    org: string;
    project: string;
    id: number;
}

/** A work item's state and the category its type files the state under (Completed, Removed, …); null: not named. */
export interface AdoItemFacts {
    state: string;
    category: string | null;
}

/** The reads this kind makes; a test passes fakes. */
export interface AdoItemReaders {
    /** The org URL and project of the caller's folder, for a bare id; null without an ADO config there. */
    config(): { org: string; project: string } | null;
    facts(target: AdoTarget): Promise<AdoItemFacts>;
}

/** The categories of a done item: closed, done or removed, whatever the process names the state. */
const CLOSED_CATEGORIES = new Set(["Completed", "Removed"]);

/** Done when the category says so; the usual state names only when the type's states named no category. */
const CLOSED_NAMES = new Set(["closed", "done", "removed"]);

function isClosed(facts: AdoItemFacts): boolean {
    return facts.category !== null
        ? CLOSED_CATEGORIES.has(facts.category)
        : CLOSED_NAMES.has(facts.state.toLowerCase());
}

const DEV_SHAPE = /^https:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_workitems\/edit\/(\d+)(?:[/?#].*)?$/i;
const VS_SHAPE = /^https:\/\/([^./]+)\.visualstudio\.com\/([^/]+)\/_workitems\/edit\/(\d+)(?:[/?#].*)?$/i;
const ID_SHAPE = /^#?(\d+)$/;

export function parseAdoTarget(url: string): AdoTarget | null {
    const match = DEV_SHAPE.exec(url.trim()) ?? VS_SHAPE.exec(url.trim());
    return match === null
        ? null
        : { org: `https://dev.azure.com/${match[1]}`, project: decodeURIComponent(match[2]), id: Number(match[3]) };
}

function itemUrl(target: AdoTarget): string {
    return `${target.org}/${encodeURIComponent(target.project)}/_workitems/edit/${target.id}`;
}

let azGetJson: AdoGetJson | null = null;

export const ADO_READERS: AdoItemReaders = {
    config() {
        const config = readAzureConfigFile<{ org?: unknown; project?: unknown }>(azureConfigInput());

        if (config === null || typeof config.org !== "string" || typeof config.project !== "string") {
            return null;
        }

        return { org: config.org.replace(/\/+$/, ""), project: config.project };
    },
    async facts(target) {
        azGetJson ??= azCliGetJson();
        const read = await readWorkItemState(target, azGetJson);
        return { state: read.state, category: read.category };
    },
};

export function adoItemKind(readers: AdoItemReaders = ADO_READERS): TriggerKind {
    const once = readOnce<AdoItemFacts>();

    return {
        id: "ado-item",
        label: "ADO work item",
        events: [
            // First, so `block` and `trigger` without --on wait for the item to be done (w_4jahsc0v).
            { id: "closed", label: "is closed or removed" },
            { id: "state-changed", label: "changes state" },
            { id: "state-is", label: "reaches the state", arg: "state" },
        ],
        network: true,
        accepts: (input) => parseAdoTarget(input) !== null || ID_SHAPE.test(input.trim()),
        async normalize(input) {
            const parsed = parseAdoTarget(input);

            if (parsed !== null) {
                return { ok: true, target: itemUrl(parsed), label: `#${parsed.id}` };
            }

            const bare = ID_SHAPE.exec(input.trim());

            if (bare === null) {
                return { ok: false, error: `${input} is not an ADO work item: give its URL or its id.` };
            }

            const config = readers.config();

            if (config === null) {
                return {
                    ok: false,
                    error: `ADO_CONFIG_MISSING: this folder has no Azure DevOps config, so the id ${bare[1]} names no organization; give the work item's URL.`,
                };
            }

            return { ok: true, target: itemUrl({ ...config, id: Number(bare[1]) }), label: `#${bare[1]}` };
        },
        async observe(def, previous, { signal }) {
            const target = parseAdoTarget(def.target);

            if (target === null) {
                return { ok: false, error: `${def.target} is not an ADO work item URL`, retryable: false };
            }

            const facts = await untilAborted(
                signal,
                once(def.target, () => readers.facts(target), signal)
            );
            // The snapshot stays the state name, the shape a trigger armed before this reader stored.
            const state = facts.state;
            const fire = (text: string) => ({ ok: true as const, snapshot: state, fired: { event: def.on, text } });

            if (def.on === "closed") {
                return isClosed(facts) ? fire(`#${target.id} is ${state}`) : { ok: true, snapshot: state, fired: null };
            }

            if (def.on === "state-changed") {
                return previous !== null && previous !== state
                    ? fire(`#${target.id} moved from ${previous} to ${state}`)
                    : { ok: true, snapshot: state, fired: null };
            }

            if (def.on === "state-is") {
                return def.arg !== undefined && state.toLowerCase() === def.arg.toLowerCase()
                    ? fire(`#${target.id} is ${state}`)
                    : { ok: true, snapshot: state, fired: null };
            }

            return { ok: false, error: `no event ${def.on} on an ADO work item`, retryable: false };
        },
    };
}
