/** Open work items that are assigned to the owner of the login. It only reads. */
import type { AssignedList } from "@genesiscz/utils/work/integrations/assigned";
import { Api } from "../api";
import type { AzureConfig } from "../types";

/** The two reads this file makes; a test passes fakes. */
export type AdoReads = Pick<Api, "runWiql" | "getWorkItems">;

const PER_PAGE = 200;
/** The usual names of a finished state. A process with names of its own keeps such an item until it is dropped here. */
const FINISHED = ["Closed", "Done", "Completed", "Removed"];

/** What changed at `since` or later, in every project of the organization. */
export async function adoWork(ask: {
    config: AzureConfig;
    reads?: AdoReads;
    since: Date;
    signal: AbortSignal;
}): Promise<AssignedList> {
    const { config, reads = new Api(config), since, signal } = ask;
    const wiql = [
        "SELECT [System.Id] FROM workitems WHERE [System.AssignedTo] = @Me",
        `AND [System.State] NOT IN (${FINISHED.map((state) => `'${state}'`).join(", ")})`,
        `AND [System.ChangedDate] >= '${since.toISOString()}'`,
        "ORDER BY [System.ChangedDate] ASC, [System.Id] ASC",
    ].join(" ");
    const { workItems = [] } = await reads.runWiql(wiql, { timePrecision: true });
    const ids = workItems.map(({ id }) => id);

    return async (page) => {
        signal.throwIfAborted();
        const items = await reads.getWorkItems(ids.slice((page - 1) * PER_PAGE, page * PER_PAGE), { comments: false });
        const rows = [...items.values()].map(({ id, title, changed, assignee, createdBy, rawFields }) => {
            const scope = String(rawFields?.["System.TeamProject"] ?? "");
            const author = createdBy === undefined ? null : { name: createdBy, self: createdBy === assignee };
            return {
                id: `${id}/assigned`,
                at: new Date(changed).toISOString(),
                role: "assigned" as const,
                scope,
                place: `${scope} ${id}`,
                title,
                url: Api.workItemWebUrl(config, id, scope),
                author,
                kind: "issue" as const,
                me: assignee ?? "",
            };
        });
        rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
        return { rows, last: page * PER_PAGE >= ids.length };
    };
}
