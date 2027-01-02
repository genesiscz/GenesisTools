import { rmSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { DETECTORS } from "@genesiscz/utils/video/measure/detectors";
import { PROVED } from "@genesiscz/utils/video/measure/prove/proved";
import { rowsOf, worstOf } from "@genesiscz/utils/video/measure/prove/rows";
import { joinTables, type ProofTable } from "@genesiscz/utils/video/measure/prove/table";
import type { Trial } from "@genesiscz/utils/video/measure/prove/trial";
import { openFilmReader } from "./film-reader";
import type { ProofOptions, ProofSet } from "./types";

export interface Proof {
    table: ProofTable;
    worst: Trial[];
    /** Where the run is saved, with its worst mistakes; null for a quick one. */
    path: string | null;
}

export async function prove(
    sets: readonly ProofSet[],
    { worst: count, isNow, ...options }: Omit<ProofOptions, "folder" | "read"> & { worst: number; isNow: boolean }
): Promise<Proof> {
    const at = new Date().toISOString();
    const table: ProofTable = { version: 1, sets: {} };
    const worst: Trial[] = [];

    for (const set of sets) {
        const folder = makeTempDir("readout-proof-");
        const films = openFilmReader({ set: set.id, folder, isNow, signal: options.signal });

        try {
            const shown = await set.shown({ ...options, folder, read: films.read });
            const versions = DETECTORS.filter(({ id }) => set.detectors.includes(id)).map(
                ({ id, version }) => [id, version] as const
            );
            table.sets[set.id] = { at, what: set.what, versions: Object.fromEntries(versions), rows: rowsOf(shown) };
            worst.push(...worstOf(shown, count));

            if (!options.isQuick) {
                films.dropOthers();
            }
        } finally {
            films.close();
            rmSync(folder, { recursive: true, force: true });
        }
    }

    if (options.isQuick) {
        return { table, worst, path: null };
    }

    const path = join(toolDataDir("video", "readout-proofs"), `${at.replaceAll(":", "-")}.json`);
    atomicWriteFileSync(path, SafeJSON.stringify({ ...table, worst }, null, 1));
    return { table, worst, path };
}

/** Makes a run the table of the source, from which the product speaks. */
export async function keep(table: ProofTable): Promise<string> {
    const path = join(import.meta.dir, "../../../utils/video/measure/prove/proved.json");
    await Bun.write(path, `${SafeJSON.stringify(joinTables(PROVED, table), null, 1)}\n`);
    return path;
}
