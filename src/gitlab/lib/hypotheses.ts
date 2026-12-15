/**
 * The `# Hypotheses` free section of a give-mode judgements file: what the reviewer suspected the
 * change breaks, one bullet per hypothesis with its result. The give skeleton carries the empty
 * section, and `review check` and `review render` warn while it is empty and the MR changes code.
 */

import type { Judgements } from "@app/gitlab/lib/judgements";
import type { CheckProblem } from "@app/gitlab/lib/judgements-check";
import type { DiffFile } from "@app/gitlab/lib/pr-review";
import { changedSourceFiles } from "@app/gitlab/lib/source-files";

const SECTION = "Hypotheses";

/** The empty section as the give skeleton prints it. */
export const HypothesesSkeleton = [`# ${SECTION}`, "", "- ", ""];

/** A bullet with nothing after its marker is the skeleton's placeholder, not a hypothesis. */
function hasText(body: string): boolean {
    return body.split("\n").some((line) => line.trim().replace(/^(?:[-*+]|\d+[.)])\s*/, "") !== "");
}

/**
 * One warning while the file names no hypothesis and the MR changes a source file: the review
 * checked what the author claims, and did not yet look for what the author missed. `files` is the
 * MR diff of a give-mode file, and null in receive mode.
 */
export function hypothesesWarnings(judgements: Judgements, files: DiffFile[] | null): CheckProblem[] {
    const sources = files ? changedSourceFiles(files) : [];
    const body = judgements.sections.get(SECTION);

    if (sources.length === 0 || (body !== undefined && hasText(body))) {
        return [];
    }

    return [
        {
            id: "file",
            line: 0,
            message: `\`# ${SECTION}\` is ${body === undefined ? "missing" : "empty"}, and the MR changes ${sources.length} source file(s): write one bullet per hypothesis with its result, or one line that says why there is none`,
        },
    ];
}
