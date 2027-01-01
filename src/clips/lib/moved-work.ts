import { existsSync, unlinkSync } from "node:fs";
import { type EditProject, projectPathFor, writeProject } from "@genesiscz/utils/recording-editor/project";
import { mustHoldClip } from "./clip-line";
import { stepsPathFor } from "./paths";
import { type ProposalsFile, saveProposals } from "./proposals";

/**
 * Writes the work of a person that was moved to a movie that was built again, as one change. The undo steps end here,
 * because they belong to the movie before: the revision jumps, so the editor's own undo ends too.
 */
export function writeMovedWork({
    movie,
    edit,
    proposals,
}: {
    movie: string;
    edit: EditProject;
    proposals: ProposalsFile | null;
}): EditProject {
    mustHoldClip(movie);
    const steps = stepsPathFor(movie);
    const saved = writeProject(projectPathFor(movie), { ...edit, revision: edit.revision + 1 });
    saveProposals(proposals ? { ...proposals, movie } : { version: 1, movie, proposals: [] });

    if (existsSync(steps)) {
        unlinkSync(steps);
    }

    return saved;
}
