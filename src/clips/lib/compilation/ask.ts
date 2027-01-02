/** What a build asks before it loses something that a person did on the whole. */
export interface WorkQuestion {
    lost: string[];
    touched: string[];
    question: string;
}

/** Something that a person did on the whole would go, and nobody has said yes to that. */
export class WorkAsks extends Error {
    constructor(readonly ask: WorkQuestion) {
        super(ask.question);
        this.name = "WorkAsks";
    }
}

/** An agent may build as often as it wants, but only the person says yes to what a build loses of his work. */
export const ASK_ABOUT_WORK =
    "A person changed this video in the editor, and the build would lose some of it. Ask that person, or put the clip back that his work stands on.";

export function questionOf({ lost, touched }: { lost: string[]; touched: string[] }): WorkQuestion | null {
    const said = [
        ...(lost.length > 0 ? [`This is lost: ${lost.join(", ")}.`] : []),
        ...(touched.length > 0
            ? [`This reached over two clips and ends with its first one now: ${touched.join(", ")}.`]
            : []),
    ];
    return said.length > 0 ? { lost, touched, question: said.join(" ") } : null;
}
