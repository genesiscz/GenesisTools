/**
 * The cursor of a feed read over several stores: `local:1234,team:88`, one journal seq per store. A seq is a number
 * of one store only.
 */
const ENTRY = "[A-Za-z0-9][A-Za-z0-9_-]{0,39}:\\d+";
const CURSOR = new RegExp(`^${ENTRY}(,${ENTRY})*$`);
/** A time such as 2026-01-01T12:00 reads like one entry. */
const DATE = /^\d{4}-\d{2}-\d{2}/;

/** The seq of each store, or undefined when the value is not such a cursor. */
export function storeCursor(value: unknown): Map<string, number> | undefined {
    if (typeof value !== "string" || DATE.test(value) || !CURSOR.test(value)) {
        return undefined;
    }

    return new Map(
        value.split(",").map((entry): [string, number] => {
            const [store = "", seq] = entry.split(":");
            return [store, Number(seq)];
        })
    );
}
