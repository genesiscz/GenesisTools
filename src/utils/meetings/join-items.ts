import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import type { MeetingJoin } from "./record";

const { log } = logger.scoped("meetings-join-items");

const numberedSchema = z.object({ id: z.string().min(1) });
/** What the numbering of a join reads of a record: its items and its line assignments, each with its id. */
const numberedRecordSchema = z.object({
    join: z.undefined().optional(),
    items: z.array(numberedSchema).default([]),
    speakers: z.object({ assignments: z.array(numberedSchema).default([]) }).default({ assignments: [] }),
});
type NumberedRecord = Pick<z.infer<typeof numberedRecordSchema>, "items" | "speakers">;

function renumber(prefix: "i" | "a", kept: NumberedRecord["items"], moved: NumberedRecord["items"]) {
    let next = kept.reduce((max, one) => Math.max(max, Number(/\d+$/.exec(one.id)?.[0] ?? 0)), 0);
    return moved.map(({ id }) => [id, `${prefix}${++next}`] as const);
}

/**
 * Which of two joined records gets new item and assignment ids, and its old id to its new one. The record with the
 * most items keeps its ids, the earlier one when both hold as many; the other's count on after the highest of them.
 */
export function joinedItemIds([earlier, later]: readonly [NumberedRecord, NumberedRecord]): {
    renumbered: 0 | 1;
    ids: Map<string, string>;
} {
    const renumbered = earlier.items.length >= later.items.length ? 1 : 0;
    const [keeps, moves] = renumbered ? [earlier, later] : [later, earlier];
    const ids = new Map([
        ...renumber("i", keeps.items, moves.items),
        ...renumber("a", keeps.speakers.assignments, moves.speakers.assignments),
    ]);
    return { renumbered, ids };
}

/**
 * Gives the parts of a record that was joined before the map was kept their `itemIds`, from the two records that the
 * join's backup holds. When the backup is gone the parts stay without a map, and an old id reads as it is.
 */
export function restoreItemIds(meeting: MeetingJoin): void {
    const [earlier, later, third] = meeting.parts;
    if (!earlier || !later || third || meeting.parts.some((part) => part.itemIds)) {
        return;
    }

    const files = [earlier, later].map((part) => join(meeting.backup, "before", part.record, "meeting.json"));
    if (!files.every((file) => existsSync(file))) {
        return;
    }

    try {
        const [first, second] = files.map((file) =>
            numberedRecordSchema.parse(SafeJSON.parse(readFileSync(file, "utf8")))
        );
        const { renumbered, ids } = joinedItemIds([first!, second!]);
        meeting.parts[renumbered]!.itemIds = Object.fromEntries(ids);
    } catch (error) {
        log.debug({ error, backup: meeting.backup }, "the item numbers of a join could not be read from its backup");
    }
}

/** Whether an item id was given before the join (`original`) or is the one the joined record uses (`current`). */
export type ItemAddress = "original" | "current";

/**
 * The item that holds a voice sample's decision in the record that holds its meeting now. `moved` says that a join
 * absorbed the recording or gave the item another id, so the sample's receipt still names the old address.
 *
 * A sample keeps the item id of the moment it was saved, so `item` is read as an original id. The ids of the two
 * records can overlap, so an id alone never tells which kind it is: a caller that holds an id of the joined record,
 * for a decision from before the join, says `current`.
 */
export function sampleItemIn(
    record: { id: string; join?: MeetingJoin },
    sample: { meeting: string; confirmedAt: string },
    item: string,
    address: ItemAddress = "original"
): { item: string; moved: boolean } {
    const ids = record.join?.parts.find((part) => part.record === sample.meeting)?.itemIds;
    const away = record.id !== sample.meeting;
    // The joined record keeps the id of the earlier recording, so an id there is an old one only for a decision from
    // before the join.
    const old =
        address === "original" && (away || (!!ids && Date.parse(sample.confirmedAt) < Date.parse(record.join!.at)));
    const now = (old && ids?.[item]) || item;
    return { item: now, moved: away || now !== item };
}
