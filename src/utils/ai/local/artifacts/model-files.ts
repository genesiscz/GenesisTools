import { existsSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { formatBytes } from "@genesiscz/utils/format";
import { freeBytes } from "@genesiscz/utils/fs/free-bytes";
import { type ArtifactFetcher, UrlSource } from "./sources/url";

/** One file of a model that comes from one pinned revision. */
export interface ModelFile {
    path: string;
    bytes: number;
    sha256: string;
}

export interface ModelLoad {
    signal?: AbortSignal;
    onFile?: (file: ModelFile, place: number, of: number) => void;
    /** Bytes that are on this Mac or have arrived, out of all bytes of the files. It moves inside a large file. */
    onBytes?: (done: number, total: number) => void;
}

/** The size of a model as Finder and its own page show it. */
export const modelSize = (bytes: number): string => formatBytes(bytes, 1000);

/** What stays free for the Mac when a model is loaded. */
const KEEP_FREE_BYTES = 1_000_000_000;

export const totalBytes = (files: readonly ModelFile[]): number => files.reduce((sum, { bytes }) => sum + bytes, 0);

export const bytesOnDisk = (dir: string, file: ModelFile): number =>
    statSync(join(dir, file.path), { throwIfNoEntry: false })?.size ?? 0;

/** Whether the file is there with its size. The checksum is checked once, by the load. */
export const hasModelFile = (dir: string, file: ModelFile): boolean => bytesOnDisk(dir, file) === file.bytes;

/** Loads the files that are not there yet. Only a caller with the yes of a person starts it. */
export async function loadModelFiles({
    dir,
    source,
    files,
    fileTimeoutMs,
    fetcher,
    freeOn = freeBytes,
    signal,
    onFile,
    onBytes,
}: ModelLoad & {
    dir: string;
    /** The address of the revision, without a slash at its end. */
    source: string;
    files: readonly ModelFile[];
    fileTimeoutMs: number;
    fetcher?: ArtifactFetcher;
    freeOn?: (dir: string) => number;
}): Promise<void> {
    const total = totalBytes(files);
    const wanted = files.filter((file) => !hasModelFile(dir, file));
    const needs = totalBytes(wanted);
    // A cut file goes before its whole one comes, so its room is free too.
    const free = freeOn(dir) + wanted.reduce((sum, file) => sum + bytesOnDisk(dir, file), 0);

    if (needs > 0 && needs + KEEP_FREE_BYTES > free) {
        throw new Error(
            `It is ${modelSize(needs)}, and only ${modelSize(free)} are free on this disk. Make some room and load it again.`
        );
    }

    let done = 0;
    const ask: ArtifactFetcher =
        fetcher ??
        ((url) => {
            const limit = AbortSignal.timeout(fileTimeoutMs);
            return fetch(url, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
        });
    const counted: ArtifactFetcher = async (url) => {
        const answer = await ask(url);

        if (!onBytes || !(answer instanceof Response) || !answer.body) {
            return answer;
        }

        let arrived = 0;
        const count = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                arrived += chunk.byteLength;
                onBytes(Math.min(total, done + arrived), total);
                controller.enqueue(chunk);
            },
        });
        return new Response(answer.body.pipeThrough(count), { status: answer.status, headers: answer.headers });
    };

    for (const [place, file] of files.entries()) {
        signal?.throwIfAborted();
        onFile?.(file, place, files.length);

        if (!hasModelFile(dir, file)) {
            const path = join(dir, file.path);

            // The source keeps any file that is there, so a cut one has to go first.
            if (existsSync(path)) {
                await unlink(path);
            }

            await new UrlSource({ fetcher: counted, maxDownloadBytes: file.bytes }).ensure({
                source: "url",
                locator: `${source}/${file.path}`,
                file: path,
                sha256: file.sha256,
            });
        }

        done += file.bytes;
        onBytes?.(done, total);
    }
}

/** For `onBytes`: a line for each percent is enough, and a file arrives in many thousands of pieces. */
export function everyPercent(say: (share: number) => void): (done: number, total: number) => void {
    let shown = -1;
    return (done, total) => {
        const percent = Math.floor((done / total) * 100);

        if (percent !== shown) {
            shown = percent;
            say(done / total);
        }
    };
}
