import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { type Condition, defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import { type Notes, readNotes } from "../notes";
import type { ValuesOf } from "../params";
import { readable, spanOf, TEXT, writeText } from "./text-parts";
import { label } from "./words-of";

const SHOWN_SEC = 3;
type Checked = Notes["checks"][number];

/** A stamp on a claim. Only a person makes one, because a stamp without a source is an opinion. */
export class FactCheck extends ClipEffect<typeof TEXT> {
    readonly id = "fact-check";
    readonly title = "Fact check";
    readonly about =
        `A stamp on a claim that you checked and gave a source for, with \`${toolCommand("clips factcheck")}\`.`;
    readonly group = "words";
    readonly needsItsMoment = true;
    readonly size = "large";
    readonly worth = 0.7;
    readonly limits = { perClip: 2, apartSec: 6, notWith: [] };
    readonly params = TEXT;
    readonly when: Condition;
    private readonly checks: FactCondition<Checked>;

    constructor(checksOf: (movie: string) => readonly Checked[] = (movie) => readNotes(movie).checks) {
        super();
        this.checks = defineFact<Checked>({
            id: "checked-claims",
            phrase: "a claim was checked and has a source",
            none: "no claim of this clip was checked yet",
            find: ({ facts }) =>
                checksOf(facts.movie).map((check) => ({
                    fromSec: check.atSec,
                    toSec: check.atSec,
                    peakSec: check.atSec,
                    score: 1,
                    sure: 1,
                    say: `you checked the claim "${check.claim}" and gave a source`,
                    data: check,
                })),
        });
        this.when = this.checks;
    }

    build(moment: Moment, own: ValuesOf<typeof TEXT>, scene: Scene): Built | Refused {
        const check = this.checks.of(moment);

        if (!check) {
            return refuse("no claim was checked there, and a stamp without a source is an opinion");
        }

        const { language } = scene.context;
        const site = new URL(check.source).hostname.replace(/^www\./, "");
        const stamp = check.verdict === "true" ? "✅" : "❌";
        const words = `${stamp} ${label(language, check.verdict)}\n${label(language, "source")}: ${site}`;
        const text = own.text ?? words;
        const during = spanOf(own.when, readable(moment, text, scene, SHOWN_SEC));
        const written = writeText({
            scene,
            own,
            text,
            during,
            sizes: [0.07, 0.055],
            wanted: { x: 0.5, y: 0.2 },
            animate: { kind: "slideUp", ms: 200 },
            insists: own.text !== null,
        });
        return "refused" in written
            ? written
            : {
                  ops: [written.op],
                  does: `Stamp "${label(language, check.verdict)}" on it`,
                  note: `The source is ${check.source}`,
                  ...during,
                  values: { ...written.values, text, when: during },
              };
    }
}

export const factCheck = new FactCheck();
