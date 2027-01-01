import { hashOf } from "@genesiscz/utils/ai/media/order";
import { drawingNamed } from "./drawings";
import type { Fault } from "./evidence";
import { folded, spelled } from "./spelling";
import { spokenForm } from "./spoken";
import type { Fact, StudioScene } from "./types";

/** What a yes to a sentence was given for, and whether it still stands. */

/** What stands on the page around the quote of each fact, by the id of the fact. Null: the page does not say it (any more). */
export type Passages = Readonly<Record<string, string | null>>;

export const factsUsedBy = ({ claims }: Pick<StudioScene, "claims">, facts: readonly Fact[]): Fact[] =>
    facts.filter(({ id }) => claims.some((claim) => claim.facts.includes(id)));

/** What the pictures of a sentence tell a viewer. Where a face stands or which colour the ground has tells him nothing. */
function toldBy({ see }: StudioScene["shots"][number]): unknown {
    switch (see.from) {
        case "drawing":
            return [see.drawing, drawingNamed(see.drawing).told(see.values)];
        case "found":
            return [see.from, see.picture];
        case "made":
        case "motion": {
            const { move: _move, ...told } = { move: null, ...see };
            return told;
        }
        case "movie":
            return see;
    }
}

/** Everything that a yes to one sentence stands on. */
export interface Proof {
    scene: Pick<StudioScene, "say" | "sayAs" | "claims"> & Partial<Pick<StudioScene, "shots" | "spoken">>;
    facts: readonly Fact[];
    /** What the pages say around the quotes now. */
    passages?: Passages;
    /** The content of every file that is seen or heard in it. Another file under the same name is another picture. */
    files?: readonly string[];
    /** The sentences beside it that take it back or say that it is a tale: without "But it is wrong." it says the opposite. */
    beside?: readonly string[];
}

/**
 * The name of exactly these words, read and spoken, with these pictures, these files, these quotes and what the pages say
 * around them. A verdict for others does not count: "500 t" may not become "pět tisíc tun" in the voice, 5 MW may not become
 * 5 mW, and a page that was loaded again and says something else ends the yes.
 */
export const proofKey = ({ scene, facts, passages = {}, files = [], beside = [] }: Proof): string =>
    hashOf([
        spelled(scene.say),
        spelled(spokenForm(scene)),
        scene.claims,
        factsUsedBy(scene, facts).map((fact) => [fact, passages[fact.id] ?? null]),
        (scene.shots ?? []).map(toldBy),
        scene.spoken?.sha ?? null,
        files,
        beside.map(spelled),
    ]).slice(0, 24);

/**
 * The gate. For a paid step the judge or the person has said yes to exactly this. For a post it must be the person. A
 * person may say yes to a sentence with faults; a judge may not, and he has to show the passage that he read. Free steps
 * ask nobody, so a person can watch while he checks.
 */
export function maySay({
    verdict,
    before,
    faults = [],
    texts = [],
    ...proof
}: Proof & {
    verdict: StudioScene["verdict"];
    before: "pay" | "post";
    faults?: readonly Fault[];
    /** The saved texts of the sources. Without them no yes of a judge counts. */
    texts?: readonly string[];
}): boolean {
    if (!verdict?.holds || verdict.key !== proofKey(proof)) {
        return false;
    }

    return verdict.by === "person" || (before === "pay" && faults.length === 0 && judgeStands(verdict, texts));
}

const LEAST_PASSAGE = 12;

/** The yes of a judge counts only with a passage that stands in a saved source. */
export function judgeStands(
    { by, quote }: Pick<NonNullable<StudioScene["verdict"]>, "by" | "quote">,
    sourceTexts: readonly string[]
): boolean {
    const passage = folded(quote ?? "");
    return (
        by === "person" ||
        (passage.length >= LEAST_PASSAGE && sourceTexts.some((text) => folded(text).includes(passage)))
    );
}
