/**
 * The one Azure DevOps read the work triggers make: a work item's state and the category its type files that state
 * under. The HTTP and the credentials come in as a plain function (`AdoGetJson`), so a caller picks how it signs in;
 * `azCliGetJson` (az-cli.ts) signs with the Azure CLI.
 */
import { isRecord } from "@genesiscz/utils/object";
import { buildUrl } from "@genesiscz/utils/url";

/** The Azure AD resource of Azure DevOps: the audience of a token that `az account get-access-token` issues for it. */
export const AZURE_DEVOPS_RESOURCE_ID = "499b84ac-1321-427f-aa17-267ca6975798";

/** One work item: the organization URL ("https://dev.azure.com/org"), the project and the id. */
export interface AdoWorkItemRef {
    org: string;
    project: string;
    id: number;
}

/** A GET of one Azure DevOps REST URL with the caller's credentials: the parsed JSON body, or a throw. */
export type AdoGetJson = (url: string) => Promise<unknown>;

/**
 * A work item's state, its type, and the category Azure DevOps files the state under for that type (Proposed,
 * InProgress, Resolved, Completed, Removed); null when the type's states do not name it.
 */
export interface WorkItemStateFacts {
    state: string;
    type: string;
    category: string | null;
}

function witUrl(ref: Pick<AdoWorkItemRef, "org" | "project">, segments: string[], query: Record<string, string> = {}) {
    return buildUrl({
        base: ref.org,
        segments: [encodeURIComponent(ref.project), "_apis", "wit", ...segments],
        queryParams: { "api-version": "7.1", ...query },
    });
}

function stringField(body: unknown, field: string, what: string): string {
    const fields = isRecord(body) ? body.fields : undefined;
    const value = isRecord(fields) ? fields[field] : undefined;

    if (typeof value !== "string") {
        throw new Error(`${what} has no ${field}`);
    }

    return value;
}

/** Per organization, project and type: state name (lower case) to category. A failed read is not kept. */
const categoriesByType = new Map<string, Promise<Map<string, string>>>();

async function readCategories(
    ref: Pick<AdoWorkItemRef, "org" | "project">,
    type: string,
    getJson: AdoGetJson
): Promise<Map<string, string>> {
    const body = await getJson(witUrl(ref, ["workitemtypes", encodeURIComponent(type), "states"]));
    const states = isRecord(body) && Array.isArray(body.value) ? body.value : [];
    const categories = new Map<string, string>();

    for (const state of states) {
        if (isRecord(state) && typeof state.name === "string" && typeof state.category === "string") {
            categories.set(state.name.toLowerCase(), state.category);
        }
    }

    return categories;
}

function categoriesOf(ref: AdoWorkItemRef, type: string, getJson: AdoGetJson): Promise<Map<string, string>> {
    const key = `${ref.org}\n${ref.project}\n${type}`;
    const known = categoriesByType.get(key);

    if (known !== undefined) {
        return known;
    }

    const read = readCategories(ref, type, getJson);
    categoriesByType.set(key, read);
    read.catch(() => categoriesByType.delete(key));
    return read;
}

/** The state of one work item and its category; the states of a type are read once per process. */
export async function readWorkItemState(ref: AdoWorkItemRef, getJson: AdoGetJson): Promise<WorkItemStateFacts> {
    const body = await getJson(
        witUrl(ref, ["workitems", String(ref.id)], { fields: "System.State,System.WorkItemType" })
    );
    const state = stringField(body, "System.State", `work item #${ref.id}`);
    const type = stringField(body, "System.WorkItemType", `work item #${ref.id}`);
    const categories = await categoriesOf(ref, type, getJson);
    return { state, type, category: categories.get(state.toLowerCase()) ?? null };
}
