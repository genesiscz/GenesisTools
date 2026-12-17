import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import type { AttachmentRecord } from "./types";

function resolveInFolder(folder: string, attachment: AttachmentRecord): string | null {
    const { mediaGeneration, mediaFilename } = attachment;

    if (mediaGeneration && mediaFilename) {
        const exact = join(folder, mediaGeneration, mediaFilename);

        if (existsSync(exact)) {
            return exact;
        }
    }

    if (!mediaFilename || !existsSync(folder)) {
        return null;
    }

    const found: { path: string; mtimeMs: number }[] = [];

    for (const generation of readdirSync(folder)) {
        const candidate = join(folder, generation, mediaFilename);

        if (existsSync(candidate)) {
            found.push({ path: candidate, mtimeMs: statSync(candidate).mtimeMs });
        }
    }

    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found[0]?.path ?? null;
}

/**
 * The original file of an attachment: <media root>/<media id>/<generation>/<file name>. The roots are tried in order,
 * so the container's own Media folder wins over an account's.
 */
export function resolveMediaFile(mediaRoots: string[], attachment: AttachmentRecord): string | null {
    if (!attachment.mediaIdentifier) {
        return null;
    }

    for (const root of mediaRoots) {
        const found = resolveInFolder(join(root, attachment.mediaIdentifier), attachment);

        if (found) {
            return found;
        }
    }

    logger.debug({ mediaIdentifier: attachment.mediaIdentifier, mediaRoots }, "notes: media file is missing");
    return null;
}
