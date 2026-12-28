import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { voicesHeardIn } from "@genesiscz/utils/ai/media/voice-prints";
import { loadSignal } from "@genesiscz/utils/process/child-scope";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { changeVideo, readVideo, studioDir } from "./store";
import type { StudioVideo } from "./types";

type Found = StudioVideo["found"][number];
const MOST_BYTES = 60_000_000;
const ENDINGS: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mp4": ".m4a",
};

export interface NewFound {
    videoId: string;
    id: string;
    kind: Found["kind"];
    /** A file on this Mac or the address of the file itself. */
    from: string;
    title: string;
    author: string | null;
    archive: string;
    /** The page where the licence stands. For an own file: how it was made. */
    page: string;
    licence: Found["licence"];
    licenceText: string;
}

async function bytesOf(from: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; ending: string }> {
    if (!/^https?:\/\//.test(from)) {
        if (!existsSync(from)) {
            throw new Error(`There is no file ${from}`);
        }

        return { bytes: readFileSync(from), ending: extname(from).toLowerCase() };
    }

    const answer = await fetch(from, {
        headers: { "user-agent": "genesis-tools-clips/1.0 (command line)" },
        signal: loadSignal(signal, 120_000),
    });

    if (!answer.ok) {
        throw new Error(`${from} answers HTTP ${answer.status}`);
    }

    const type = (answer.headers.get("content-type") ?? "").split(";")[0] ?? "";
    return {
        bytes: new Uint8Array(await answer.arrayBuffer()),
        ending: ENDINGS[type] ?? extname(new URL(from).pathname).toLowerCase(),
    };
}

/** Takes a picture or a sound into the video, with the page and the licence as they were when it was taken. */
export async function addFound({ videoId, from, ...item }: NewFound, signal?: AbortSignal): Promise<StudioVideo> {
    const { series } = readVideo(videoId);

    if (!series.rules.licences.includes(item.licence)) {
        throw new Error(
            `This series does not take the licence ${item.licence}. It takes: ${series.rules.licences.join(", ")}`
        );
    }

    if (item.licence === "cc-by" && !item.author) {
        throw new Error("The licence CC BY asks for the name of the author. Give it with --author");
    }

    const { bytes, ending } = await bytesOf(from, signal);

    if (bytes.length === 0 || bytes.length > MOST_BYTES) {
        throw new Error(`${from} has ${bytes.length} bytes. A file up to 60 MB can be taken.`);
    }

    const sha = createHash("sha256").update(bytes).digest("hex");
    const path = studioDir(videoId, "found", `${sha.slice(0, 24)}${ending}`);

    if (!existsSync(path)) {
        atomicWriteFileSync(path, bytes);
    }

    const made = item.kind === "picture" ? [] : await voicesHeardIn(path, signal);
    const voices = made.map(({ provider, model, name }) => ({ provider, model, name }));
    const found: Found = { ...item, file: { path, sha }, readAt: new Date().toISOString(), voices };
    // A yes names the content of a picture and of the music, so another one under the same id ends it by itself.
    return changeVideo(videoId, {
        change: (now) => ({ ...now, found: [...now.found.filter(({ id }) => id !== found.id), found] }),
    });
}
