import { existsSync } from "node:fs";
import { join } from "node:path";
import { freeDiskSpace, walkFiles } from "@genesiscz/utils/fs/disk-usage";
import type { z } from "zod";
import { listClips } from "./clip";
import { clipsDir } from "./paths";
import { recordingRows } from "./recording";
import type { DiskRow, diskPartSchema } from "./service/areas/settings/protocol";
import { knownVods, profileOf } from "./streamer-pages";

type Part = z.infer<typeof diskPartSchema>;

/** Drawn for somebody who wants to look at a change: an agent, or the lists of effects. They are made again when asked for. */
const PROOFS: ReadonlySet<string> = new Set(["agent", "stills"]);
/** Every recording that the clock saw has this small file. Alone it is no recording on this disk. */
const HEADER = "recording.json";
/** The Finder opens so many at once. */
const MOST_FOLDERS = 100;

class Pile {
    private readonly bytes = new Map<string, number>();

    add(folder: string, bytes: number): void {
        this.bytes.set(folder, (this.bytes.get(folder) ?? 0) + bytes);
    }

    /** The largest folders first. */
    part(): Part {
        const rows = [...this.bytes].sort((a, b) => b[1] - a[1]);
        return {
            count: rows.length,
            bytes: rows.reduce((sum, [, bytes]) => sum + bytes, 0),
            folders: rows.slice(0, MOST_FOLDERS).map(([folder]) => folder),
        };
    }
}

type Kind = "clips" | "recordings" | "proofs";

/**
 * How much of the disk the app uses, for whom. It counts what each file takes on the disk. Two copies of one file that
 * share their place are counted twice, because the system says nothing else of a single file.
 */
export async function diskUse(): Promise<{
    streamers: DiskRow[];
    other: Part;
    bytes: number;
    freeBytes: number;
    folder: string;
}> {
    const root = clipsDir();
    const clips = new Map(listClips().map(({ id, streamer }) => [id, streamer]));
    const recordings = new Map([
        ...knownVods().map(({ id, streamer }) => [id, streamer] as const),
        ...recordingRows().flatMap((row) => (row.ok ? [[row.value.id, row.value.streamer] as const] : [])),
    ]);
    const other = new Pile();
    const people = new Map<string | null, Record<Kind, Pile>>();
    const pileOf = (streamer: string | null, kind: Kind) => {
        const piles = people.get(streamer) ?? { clips: new Pile(), recordings: new Pile(), proofs: new Pile() };
        people.set(streamer, piles);
        return piles[kind];
    };
    let bytes = 0;

    for (const { path, allocated } of existsSync(root) ? walkFiles(root) : []) {
        const [area, id, ...rest] = path.slice(root.length + 1).split("/");
        bytes += allocated;

        if (area === "clips" && rest.length > 0) {
            const isProof = rest.length > 1 && PROOFS.has(rest[0]);
            const folder = join(root, area, id, ...(isProof ? [rest[0]] : []));
            pileOf(clips.get(id) ?? null, isProof ? "proofs" : "clips").add(folder, allocated);
        } else if (area === "vods" && rest.length > 0 && rest.join("/") !== HEADER) {
            pileOf(recordings.get(id) ?? null, "recordings").add(join(root, area, id), allocated);
        } else {
            other.add(id === undefined ? root : join(root, area), allocated);
        }
    }

    const rows = [...people].map(async ([streamer, piles]): Promise<DiskRow> => {
        const parts = {
            clips: piles.clips.part(),
            recordings: piles.recordings.part(),
            proofs: piles.proofs.part(),
        };
        const name = streamer === null ? null : ((await profileOf(streamer))?.name ?? streamer);
        return { streamer, name, bytes: parts.clips.bytes + parts.recordings.bytes + parts.proofs.bytes, ...parts };
    });
    return {
        streamers: (await Promise.all(rows)).sort((a, b) => b.bytes - a.bytes),
        other: other.part(),
        bytes,
        freeBytes: existsSync(root) ? freeDiskSpace(root).available : freeDiskSpace("/").available,
        folder: root,
    };
}
