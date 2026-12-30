/**
 * The undo of a tag's registry facts. A tag has no revision, so the write names the facts it must still find.
 */
import { registryParams, sameFacts, tagKey } from "@app/work/ui/features/tags/tags-model";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { heldFields, keptWhenRefused, writeWorkLoose } from "@app/work/ui/lib/hooks";
import type { UndoResult } from "@app/work/ui/lib/undo";
import type { TagRow } from "@genesiscz/utils/work/tags";
import type { QueryClient } from "@tanstack/react-query";

/** The registry row of a tag as the store holds it now; an empty project is every project. */
export async function readTagRow(project: string, name: string, scope: string): Promise<TagRow | undefined> {
    const read = await callWork(
        "tags",
        project === "" ? { all: true } : { all: true, project },
        project === "" ? {} : { project }
    );
    return unwrapWork("tags", read).tags.find((row) => row.scope === scope && tagKey(row.name) === tagKey(name));
}

/**
 * Puts the saved state or the colour of a row back (`target`), only while it still holds what the write left
 * (`written`). A fact changed since stays and is named in `kept`.
 */
export async function restoreTagFacts(
    client: QueryClient,
    {
        project,
        name,
        scope,
        written,
        target,
    }: {
        project: string;
        name: string;
        scope: string;
        written: Record<string, unknown>;
        target: Record<string, unknown>;
    }
): Promise<UndoResult> {
    const now = await readTagRow(project, name, scope);
    const current = { saved: now?.saved ?? false, color: now?.color ?? null };
    const held = heldFields({ written, current, restore: target });
    const words = (keys: string[]) => keys.map((key) => `the ${key === "color" ? "colour" : key} of "${name}"`);
    const kept = words(held.kept);
    const fields = Object.keys(held.params);

    if (fields.length === 0) {
        return { kept };
    }

    const params = {
        name,
        scope,
        ...held.params,
        ...("saved" in held.params ? { ifSaved: current.saved } : {}),
        ...("color" in held.params ? { ifColor: current.color } : {}),
    };
    const refused = await keptWhenRefused(["TAG_STALE"], words(fields), () =>
        writeWorkLoose(client, "tagSet", params, project === "" ? {} : { project })
    );

    return { kept: [...kept, ...(refused?.kept ?? [])] };
}

/**
 * Puts a whole registry row back, only while it holds what the write left (`written`) or already what it held before.
 * Resolves the name of a row somebody changed since.
 */
export async function restoreTagRow(
    client: QueryClient,
    { project, row, written }: { project: string; row: TagRow; written: TagRow | undefined }
): Promise<string[]> {
    const now = await readTagRow(project, row.name, row.scope);
    const kept = [`the tag "${row.name}"`];

    if (!sameFacts(now, written) && !sameFacts(now, row)) {
        return kept;
    }

    const params = {
        ...registryParams(row),
        ifSaved: now?.saved ?? false,
        ifColor: now?.color ?? null,
        ifNote: now?.note ?? null,
    };
    const refused = await keptWhenRefused(["TAG_STALE"], kept, () =>
        writeWorkLoose(client, "tagSet", params, project === "" ? {} : { project })
    );
    return refused?.kept ?? [];
}
