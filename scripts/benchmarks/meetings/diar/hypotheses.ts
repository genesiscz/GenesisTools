/** Reads of BENCH/hypotheses that every scorer shares. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { checkConsumed, type ItemSetup } from "./options";

/** Refuses the hypothesis of one item when it is not of the run in its folder, or not of the item's audio. */
export function requireSameRun(input: { dir: string; item: string; audio: string }): void {
    const { dir, item, audio } = input;
    const read = <T>(name: string): T | undefined => {
        const file = join(dir, name);
        return existsSync(file) ? (SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }) as T) : undefined;
    };
    const record = read<Partial<ItemSetup>>(`${item}.json`);
    checkConsumed({
        item,
        record,
        run: read<{ commit?: string; diarizer?: string; items?: { item: string }[] }>("run.json"),
        audioSha256: record?.audioSha256 === undefined ? "" : sha256File(audio),
    });
}
