import { median } from "../../../math";
import { rangeOfShare, rangeOverGroups, rankingOf } from "../../../stats/hits";
import { indexesOf, type Span } from "../channel";
import { type Evidence, isMissing } from "../detector";
import { DETECTORS } from "../detectors";
import { ownTurns } from "../evidence";
import { laughterUnder, type Verdict } from "../fairness";
import { leanOf } from "../meter/lean";
import { LEAST_MOMENT_SEC, type Moment, momentAt } from "../meter/moment";
import { differenceOf, PUSHES, type Sign, signsOf } from "../meter/sign";
import { type Known, LEAST_KNOWN, rightShare } from "../meter/truth";
import { runDetectors } from "../run";
import { type ScienceId, scienceOf } from "../science";
import { inside, lengthOf } from "../spans";
import type { Share } from "./rows";

/** A stretch of one speaker whose truth somebody knows from outside the recording. */
export interface Statement extends Span {
    speaker: string;
    truth: Known["truth"];
    /** What it answers, when somebody asked. */
    question?: string;
}

/** One recording. A speaker is compared with the same speaker in it, and never with another recording. */
export interface Sitting {
    /** Who each speaker is, so that one person in many recordings counts as one. */
    personOf: Readonly<Record<string, string>>;
    evidence: Evidence;
    statements: readonly Statement[];
}

/** What a recording tells without any clue. When it parts lies from truths as well as the meter, the set gives its answer away. */
export const BARE = {
    length: "a guess from the length",
    loudness: "a guess from the loudness",
    place: "a guess from the place in the recording",
    laughter: "a guess from the laughter around the speech",
} as const;
type Bare = keyof typeof BARE;

export interface Judged extends Pick<Known, "person" | "truth" | "meter"> {
    /** In steps of what is usual for this speaker, more is the side that studies found in lies. */
    clues: ReadonlyMap<ScienceId, number>;
    /** The meter when one clue is taken away. */
    without: ReadonlyMap<ScienceId, number | null>;
    bare: Readonly<Record<Bare, number | null>>;
}

/** Whoever makes the set chose statements that can be compared; the product asks a person for that. What the code finds itself counts here too. */
const FAIR: Verdict = { answer: "yes", because: "the statements of a set were chosen to be compared" };
const READ = DETECTORS.filter(({ science }) => science in PUSHES);

function meterOf(signs: readonly Sign[], { moments, fair }: { moments: number; fair: Verdict }): number | null {
    const meter = leanOf({ signs, fair, moments, tested: { moments: 0, people: 0, hitRate: null } });
    return meter.state === "leans" ? meter.value : null;
}

function middleOf(evidence: Evidence, name: "sound.level" | "sound.laugh", moment: Moment): number | null {
    const heard = evidence.channel(name, "sound");

    if (isMissing(heard)) {
        return null;
    }

    const { from, to } = indexesOf(heard.clock, moment);
    const values = Array.from(heard.values.subarray(from, to)).filter((value) => !Number.isNaN(value));

    if (name === "sound.laugh" && values.length > 0) {
        // The mean: the middle of a few short laughs would be silence.
        return values.reduce((sum, value) => sum + value, 0) / values.length;
    }

    return median(values) ?? null;
}

export function judgeSitting({ personOf, evidence, statements }: Sitting): Judged[] {
    const spoken = ({ speaker, ...span }: Statement): number =>
        inside(ownTurns(evidence.turns ?? [], speaker), span).reduce((sum, one) => sum + lengthOf(one), 0);
    const long = statements.filter((statement) => spoken(statement) >= LEAST_MOMENT_SEC);
    const moments = long.map((statement) => momentAt(statement.speaker, statement, statement.question ?? null));
    const file = runDetectors(READ, evidence, [...new Set(moments.map(({ of }) => of))]);

    return long.map((statement, i): Judged => {
        const signs = signsOf({ evidence, file, marks: [] }, moments[i], moments);
        const given = { moments: moments.length, fair: laughterUnder(evidence, statement.speaker, statement) ?? FAIR };
        // The clues stand beside the meter, so they are counted on the same statements.
        const pushing = signs.flatMap(({ clue, z }) => {
            const difference = differenceOf(clue);
            return given.fair.answer === "no" || z === null || !difference
                ? []
                : [[clue, z * Math.sign(difference.value)] as const];
        });
        return {
            person: personOf[statement.speaker],
            truth: statement.truth,
            meter: meterOf(signs, given),
            clues: new Map(pushing),
            without: new Map(
                pushing.map(([clue]) => [
                    clue,
                    meterOf(
                        signs.filter((sign) => sign.clue !== clue),
                        given
                    ),
                ])
            ),
            bare: {
                length: spoken(statement),
                loudness: middleOf(evidence, "sound.level", moments[i]),
                place: statement.fromSec,
                laughter: middleOf(evidence, "sound.laugh", moments[i]),
            },
        };
    });
}

export interface TruthRow {
    what: string;
    lies: number;
    truths: number;
    people: number;
    /** In how many of all statements there was a value, 0 to 1. */
    said: number;
    /** On the right side of the middle, lies and truths each counted for a half; only the meter has a middle. */
    right: Share | null;
    /** How often a lie stands above a truth: 0.5 is chance. */
    above: Share | null;
}

interface Valued extends Pick<Judged, "person" | "truth"> {
    meter: number;
}

const groupOf = ({ person }: Valued): string => person;

function lieAbove(rows: readonly Valued[]): number | null {
    const of = (truth: Known["truth"]) => rows.filter((row) => row.truth === truth).map(({ meter }) => meter);
    return rankingOf(of("lie"), of("true"));
}

function rowOf(what: string, judged: readonly Judged[], pick: (one: Judged) => number | null, hasMiddle = false) {
    const rows = judged.flatMap((one): Valued[] => {
        const meter = pick(one);
        return meter === null ? [] : [{ person: one.person, truth: one.truth, meter }];
    });
    const lies = rows.filter(({ truth }) => truth === "lie").length;
    const right = hasMiddle ? rightShare(rows) : null;
    const above = lieAbove(rows);
    // Without a range over people there is no number: one person is one case, however much he says.
    const range = above === null ? null : rangeOverGroups(rows, { groupOf, measure: lieAbove });
    return {
        what,
        lies,
        truths: rows.length - lies,
        people: new Set(rows.map(groupOf)).size,
        said: judged.length === 0 ? 0 : rows.length / judged.length,
        right:
            right === null
                ? null
                : {
                      share: right,
                      of: rows.length,
                      ...rangeOfShare(rows, { share: right, groupOf, measure: rightShare }),
                  },
        above: above === null || range === null ? null : { share: above, of: rows.length, ...range },
    } satisfies TruthRow;
}

/** The meter first, then each clue alone, the meter without it, and what the recording gives away. */
export function truthRowsOf(judged: readonly Judged[]): TruthRow[] {
    const clues = [...new Set(judged.flatMap((one) => [...one.clues.keys()]))];
    return [
        rowOf("the meter", judged, ({ meter }) => meter, true),
        ...clues.map((clue) => rowOf(`only: ${scienceOf(clue).title}`, judged, (one) => one.clues.get(clue) ?? null)),
        ...clues.map((clue) =>
            rowOf(
                `the meter without: ${scienceOf(clue).title}`,
                judged,
                (one) => (one.without.has(clue) ? (one.without.get(clue) ?? null) : one.meter),
                true
            )
        ),
        // On the same statements as the meter, or the two could not be compared.
        ...(Object.keys(BARE) as Bare[]).map((id) =>
            rowOf(BARE[id], judged, ({ meter, bare }) => (meter === null ? null : bare[id]))
        ),
    ];
}

/** What parts lies from truths as well as the meter although it is no clue. */
function givenAwayBy(rows: readonly TruthRow[]): string[] {
    const parts = ({ above }: TruthRow): number => Math.abs((above?.share ?? 0.5) - 0.5);
    const names: string[] = Object.values(BARE);
    return rows
        .filter((row) => names.includes(row.what) && parts(row) > 0 && parts(row) >= parts(rows[0]))
        .map(({ what }) => what);
}

/** Why the number of the meter does not count, or null when it does. */
export function doubtOf(rows: readonly TruthRow[]): string | null {
    const [{ lies, truths, people }] = rows;
    const least = LEAST_KNOWN;

    if (lies < least.lies || truths < least.truths || people < least.people) {
        return `It is no hit rate yet. The meter gave a value for so many: lies ${lies}, truths ${truths}, people ${people}. It takes ${least.lies}, ${least.truths} and ${least.people}.`;
    }

    // Then nobody can tell what the meter has read.
    const guesses = givenAwayBy(rows);
    return guesses.length > 0
        ? `It is no hit rate, because the recordings give the answer away. As good as the meter: ${guesses.join(", ")}.`
        : null;
}
