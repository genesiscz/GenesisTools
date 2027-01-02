import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { mapPool } from "@genesiscz/utils/async";
import { downloadFile } from "@genesiscz/utils/http/download-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { ffmpegCommand } from "@genesiscz/utils/video/reencode";
import type { Collected } from "./types";

/** Files at once from a university that gives them away; one of them answers 503 to the fifth. */
const AT_ONCE = 2;

export interface CollectedFile {
    /** Under the folder of the set. */
    path: string;
    url: string;
}

const folderOf = (id: string): string => toolDataDir("video", "readout-sets", id);
export const collectedPath = (id: string, path: string): string => join(folderOf(id), path);

/** Real material of others. It stays on this Mac: never in the repository and never in the product. */
export function collected({
    id,
    files,
    ...about
}: Omit<Collected, "isHere" | "fetch"> & { id: string; files: readonly CollectedFile[] }): Collected {
    const missing = () => files.filter(({ path }) => !existsSync(collectedPath(id, path)));
    return {
        ...about,
        isHere: () => missing().length === 0,
        async fetch({ signal, onProgress }: Parameters<Collected["fetch"]>[0] = {}) {
            const wanted = missing();
            let done = 0;
            await mapPool({
                items: wanted,
                jobs: AT_ONCE,
                signal,
                async task({ path, url }) {
                    const output = collectedPath(id, path);
                    mkdirSync(dirname(output), { recursive: true });
                    await downloadFile({ url, headers: {}, output, signal });
                    onProgress?.(`${id}: ${path}`, ++done / wanted.length);
                },
            });
            signal?.throwIfAborted();
        },
    };
}

/** The sound of a file as one channel at this rate. */
export async function samplesOf(
    path: string,
    { rate, folder, signal }: { rate: number; folder: string; signal?: AbortSignal }
): Promise<Float32Array> {
    const raw = join(folder, "samples.f32");
    const args = ["-y", "-i", path, "-vn", "-ac", "1", "-ar", String(rate), "-f", "f32le", raw];
    await runVideoCommand({ command: ffmpegCommand(args), signal });
    return new Float32Array(await Bun.file(raw).arrayBuffer());
}
