/** For the tests of the chat sources. */
import type { Integration } from "@genesiscz/utils/work/integrations/types";

/** The ids that the door keeps when the owner names these chats; none when the source cannot look. */
export async function namedIds(
    { reads }: Integration,
    scopes: Readonly<Record<string, unknown>>,
    bound: ReadonlyMap<string, string> = new Map()
): Promise<ReadonlyMap<string, string>> {
    const ids = await reads?.idsOf?.({ names: new Set(Object.keys(scopes)), bound });
    return ids === undefined || "kind" in ids ? new Map() : ids;
}
