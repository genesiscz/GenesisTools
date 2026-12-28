import { open, stat } from "node:fs/promises";
import { primaryVideo, readMediaFacts } from "@genesiscz/utils/video/media-facts";
import type { ClipFile } from "./types";

/** Whether `moov` stands before `mdat`: Instagram refuses a file that has its index at the end. */
export async function indexFirst(path: string): Promise<boolean | null> {
    const { size } = await stat(path);
    const file = await open(path, "r");

    try {
        const head = Buffer.alloc(16);
        let at = 0;

        while (at + 8 <= size) {
            await file.read(head, 0, 16, at);
            const kind = head.toString("latin1", 4, 8);

            if (at === 0 && kind !== "ftyp") {
                return null;
            }

            if (kind === "moov" || kind === "mdat") {
                return kind === "moov";
            }

            const short = head.readUInt32BE(0);
            const length = short === 1 ? Number(head.readBigUInt64BE(8)) : short;

            if (length < 8) {
                return null;
            }

            at += length;
        }

        return null;
    } finally {
        await file.close();
    }
}

export async function readClipFile(path: string, signal?: AbortSignal): Promise<ClipFile> {
    const facts = await readMediaFacts({ input: path, signal });
    const video = primaryVideo(facts);
    return {
        path,
        bytes: facts.bytes,
        durationSec: facts.durationSec,
        width: video?.width ?? null,
        height: video?.height ?? null,
        frameRate: video?.frameRate ?? null,
        codec: video?.codec ?? null,
        indexFirst: await indexFirst(path),
    };
}
