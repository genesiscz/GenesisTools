import { randomUUID } from "node:crypto";
import { type FileHandle, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { logger } from "@genesiscz/utils/logger";

/** The part of a FileHandle that writeFully needs. */
export interface ChunkWriter {
    write(buffer: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>;
}

/** Writes every byte of chunk. A write may take fewer bytes than asked (a full disk); the rest is written again. */
export async function writeFully(handle: ChunkWriter, chunk: Uint8Array): Promise<void> {
    let offset = 0;

    while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);

        if (bytesWritten <= 0) {
            throw new Error(`The write stopped after ${offset} of ${chunk.length} bytes`);
        }

        offset += bytesWritten;
    }
}

export interface StagedFile {
    /** The staging file: .<uuid>.part in finalPath's folder (a short name, whatever finalPath's length). */
    readonly partPath: string;
    write(chunk: string | Uint8Array): Promise<void>;
}

/**
 * Fills a staging file next to finalPath and renames it to finalPath when fill resolves and keep(result) is true.
 * The staging name is unique per call and opened with O_EXCL, so two runs never share it and an existing file or
 * symlink under that name is never followed or truncated. When fill, the close or the rename throws, or keep says no,
 * the staging file is removed; an existing finalPath is replaced only by the rename.
 */
export async function writeStaged<T>(
    finalPath: string,
    fill: (file: StagedFile) => Promise<T>,
    keep: (result: T) => boolean = () => true
): Promise<T> {
    const partPath = join(dirname(finalPath), `.${randomUUID()}.part`);
    const handle: FileHandle = await open(partPath, "wx");
    let open_ = true;

    try {
        const result = await fill({
            partPath,
            write: (chunk) => writeFully(handle, typeof chunk === "string" ? Buffer.from(chunk) : chunk),
        });
        open_ = false;
        await handle.close();

        if (keep(result)) {
            await rename(partPath, finalPath);
        } else {
            await rm(partPath, { force: true });
        }

        return result;
    } catch (err) {
        if (open_) {
            await handle.close().catch((closeErr: unknown) => {
                logger.warn(`staged file: closing ${partPath} after a failure failed: ${String(closeErr)}`);
            });
        }

        await rm(partPath, { force: true }).catch((rmErr: unknown) => {
            logger.warn(`staged file: ${partPath} stays behind, removing it failed: ${String(rmErr)}`);
        });
        throw err;
    }
}
