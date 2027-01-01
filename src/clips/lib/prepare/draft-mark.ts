import { existsSync } from "node:fs";
import { editPathOf } from "@app/recorder/lib/edit";
import { SafeJSON } from "@genesiscz/utils/json";
import { mapStrings } from "@genesiscz/utils/object";
import { readProject } from "@genesiscz/utils/recording-editor/project";
import { withoutHome } from "../paths";
import { readProposals } from "../proposals";
import type { DraftFile } from "./state";

/** What a person can change in a clip: the edit and the answers to its proposals. Two equal marks mean nobody did. */
export const editMark = (movie: string): string => editMarks(movie)[0];

/** The mark, and the one that drafts of before 2026-12-28 have for the same edit: that one held the home too. */
export function editMarks(movie: string): [string, string] {
    const path = editPathOf(movie);
    const edit = existsSync(path) ? { ...readProject(path), revision: 0, updatedBy: undefined } : null;
    const answers = (readProposals(movie)?.proposals ?? [])
        .filter((proposal) => proposal.state !== "proposed")
        .map((proposal) => `${proposal.id}:${proposal.state}:${proposal.variant ?? ""}`)
        .sort();
    const mark = (shown: unknown) => Bun.hash(SafeJSON.stringify([shown, answers], { strict: true })).toString(16);
    return [mark(mapStrings(edit, withoutHome)), mark(edit)];
}

/** Null in `left` means an automatic step was stopped while it wrote, and nobody else wrote since. */
export function isTouched(draft: DraftFile, movie: string): boolean {
    return draft.left !== null && !editMarks(movie).includes(draft.left);
}
