import { z } from "zod";
import { fileMemory } from "./file-memory";
import { readJsonFile } from "./json-file";
import { streamerPath } from "./paths";

/** A person said that this name is another one of that streamer: his YouTube channel beside his Kick. */
const sameSchema = z.object({ sameAs: z.string().nullable().default(null) });
const known = fileMemory<string | null>(200);

/**
 * Whose name this is. Every clip and every recording is read through it, so two names that were put together are one
 * streamer everywhere, and no file of them is changed: taking it back brings both names back.
 */
export function personOf(slug: string): string;
export function personOf(slug: string | null): string | null;
export function personOf(slug: string | null): string | null {
    const path = slug ? streamerPath(slug) : null;
    return (path && known(path, () => readJsonFile(path, sameSchema)?.sameAs ?? null)) ?? slug;
}
