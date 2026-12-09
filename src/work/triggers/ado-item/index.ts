/** The ado-item trigger kind: an Azure DevOps work item changes its state, or reaches a named state. */
import { Api, AZURE_DEVOPS_RESOURCE_ID } from "@app/azure-devops/api";
import { loadConfig } from "@app/azure-devops/config";
import type { TriggerKind } from "@genesiscz/utils/work/triggers/types";
import { readOnce, untilAborted } from "../read";

export interface AdoTarget {
    /** "https://dev.azure.com/org" */
    org: string;
    project: string;
    id: number;
}

/** The reads this kind makes; a test passes fakes. */
export interface AdoItemReaders {
    /** The org URL and project of the caller's folder, for a bare id; null without an ADO config there. */
    config(): { org: string; project: string } | null;
    state(target: AdoTarget): Promise<string>;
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

export const ADO_READERS: AdoItemReaders = {
    config() {
        const config = loadConfig();
        return config === null ? null : { org: config.org.replace(/\/+$/, ""), project: config.project };
    },
    async state(target) {
        const api = new Api({
            org: target.org,
            project: target.project,
            projectId: "",
            apiResource: AZURE_DEVOPS_RESOURCE_ID,
        });
        const item = await api.getWorkItemLive(target.id);
        const state = item.fields["System.State"];

        if (typeof state !== "string") {
            throw new Error(`work item #${target.id} has no System.State`);
        }

        return state;
    },
};

export function adoItemKind(readers: AdoItemReaders = ADO_READERS): TriggerKind {
    const once = readOnce<string>();

    return {
        id: "ado-item",
        label: "ADO work item",
        events: [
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

            const state = await untilAborted(
                signal,
                once(def.target, () => readers.state(target))
            );
            const fire = (text: string) => ({ ok: true as const, snapshot: state, fired: { event: def.on, text } });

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
