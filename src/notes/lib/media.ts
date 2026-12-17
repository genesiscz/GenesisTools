import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import type { AttachmentRecord } from "./types";

/** The original file of an attachment: Media/<media id>/<generation>/<file name>. */
export function resolveMediaFile(mediaRoot: string, attachment: AttachmentRecord): string | null {
    if (!attachment.mediaIdentifier) {
        return null;
    }

    const folder = join(mediaRoot, attachment.mediaIdentifier);
    const { mediaGeneration, mediaFilename } = attachment;

    if (mediaGeneration && mediaFilename) {
        const exact = join(folder, mediaGeneration, mediaFilename);

        if (existsSync(exact)) {
            return exact;
        }
    }

    if (!existsSync(folder)) {
        logger.debug({ folder }, "notes: media folder is missing");
        return null;
    }

    const found: { path: string; mtimeMs: number }[] = [];

    for (const generation of readdirSync(folder)) {
        const candidate = join(folder, generation, mediaFilename ?? "");

        if (mediaFilename && existsSync(candidate)) {
            found.push({ path: candidate, mtimeMs: statSync(candidate).mtimeMs });
        }
    }

    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found[0]?.path ?? null;
}
