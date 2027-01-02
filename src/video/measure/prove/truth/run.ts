import { rmSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { doubtOf, judgeSitting, type TruthRow, truthRowsOf } from "@genesiscz/utils/video/measure/prove/truth";
import { openFilmReader } from "../film-reader";
import type { TruthOptions, TruthSet } from "./types";

export interface TruthTest {
    set: string;
    what: string;
    limits: readonly string[];
    /** `doubt` says why the number of the meter does not count. */
    groups: Array<{ name: string; rows: TruthRow[]; doubt: string | null }>;
}

/** Tests the meter on one set. Each run is saved, so that it can be seen how often a set was opened. */
export async function testMeter(
    set: TruthSet,
    { isNow, read, ...options }: Partial<TruthOptions> & { isNow: boolean }
): Promise<TruthTest & { path: string }> {
    const folder = makeTempDir("readout-truth-");
    const films = openFilmReader({ set: set.id, folder, isNow, signal: options.signal });

    try {
        const judged = (await set.sittings({ ...options, read: read ?? films.read })).flatMap(judgeSitting);
        const test: TruthTest = {
            set: set.id,
            what: set.what,
            limits: set.limits,
            groups: Object.entries(set.groups).map(([name, isIn]) => {
                const rows = truthRowsOf(judged.filter(({ person }) => isIn(person)));
                return { name, rows, doubt: doubtOf(rows) };
            }),
        };
        const at = new Date().toISOString().replaceAll(":", "-");
        const path = join(set.testsIn?.() ?? toolDataDir("video", "readout-proofs"), `meter-${set.id}-${at}.json`);
        atomicWriteFileSync(path, SafeJSON.stringify({ version: 1, ...test }, null, 1));
        films.dropOthers();
        return { ...test, path };
    } finally {
        films.close();
        rmSync(folder, { recursive: true, force: true });
    }
}
