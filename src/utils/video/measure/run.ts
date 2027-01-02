import { z } from "zod";
import type { Baseline } from "./baseline";
import { CHANNELS, type ChannelName, type Subject } from "./channel";
import { type About, type Detector, type Evidence, isMissing } from "./detector";
import { type Draft, type Reading, readingSchema, subjectSchema } from "./reading";

/** What a detector answered for one subject. "nothing" was looked for and not found; "missing" was not looked for. */
export interface Ran {
    detector: string;
    of: Subject;
    answer: "readings" | "nothing" | "missing";
    because?: string;
    windows: number;
}

/** Made only by a run. Deleting it loses nothing. */
export interface ReadingsFile {
    version: 1;
    readings: readonly Reading[];
    baselines: readonly Baseline[];
    ran: readonly Ran[];
}

const real = z.number().finite();
export const readingsFileSchema = z.object({
    version: z.literal(1),
    readings: z.array(readingSchema),
    baselines: z.array(
        z.object({
            id: z.string(),
            of: subjectSchema,
            channel: z.enum(Object.keys(CHANNELS) as [ChannelName, ...ChannelName[]]),
            chosen: z.enum(["all-own", "by-hand"]),
            spans: z.array(z.object({ fromSec: real, toSec: real })),
            middle: real,
            spread: real,
            runs: z.number().int(),
            error: real,
        })
    ),
    ran: z.array(
        z.object({
            detector: z.string(),
            of: subjectSchema,
            answer: z.enum(["readings", "nothing", "missing"]),
            because: z.string().optional(),
            windows: z.number().int().nonnegative(),
        })
    ),
}) satisfies z.ZodType<ReadingsFile>;

const isAbout: Record<About, (of: Subject) => boolean> = {
    speaker: (of) => of.startsWith("speaker:"),
    face: (of) => of.startsWith("face:"),
    thing: (of) => of.startsWith("thing:"),
    sound: (of) => of === "sound",
};

const NOBODY: Record<About, { of: Subject; because: string }> = {
    speaker: { of: "sound", because: "nobody said who speaks" },
    face: { of: "picture", because: "no face was found" },
    thing: { of: "picture", because: "no point was chosen to follow" },
    sound: { of: "sound", because: "the video has no sound" },
};

export function runDetectors(
    list: readonly Detector[],
    evidence: Evidence,
    subjects: readonly Subject[]
): ReadingsFile {
    const readings: Reading[] = [];
    const ran: Ran[] = [];
    const compared = new Map<string, Baseline>();
    const noting: Evidence = {
        ...evidence,
        usual(channel, of, without) {
            const usual = evidence.usual(channel, of, without);

            if (!("tooLittle" in usual)) {
                compared.set(usual.id, usual);
            }

            return usual;
        },
    };

    for (const detector of list) {
        const mine = subjects.filter(isAbout[detector.about]);

        if (mine.length === 0) {
            const { of, because } = NOBODY[detector.about];
            ran.push({ detector: detector.id, of, answer: "missing", because, windows: 0 });
        }

        for (const of of mine) {
            const answer = detector.run(noting, of);

            if (isMissing(answer)) {
                ran.push({ detector: detector.id, of, answer: "missing", because: answer.missing, windows: 0 });
                continue;
            }

            const { found, windows, baselines = [] } = answer;

            for (const baseline of baselines) {
                compared.set(baseline.id, baseline);
            }

            readings.push(...signed(detector, found));
            ran.push({ detector: detector.id, of, answer: found.length > 0 ? "readings" : "nothing", windows });
        }
    }

    const used = new Set(readings.flatMap(({ against }) => (against ? [against.baseline] : [])));
    return { version: 1, readings, baselines: [...compared.values()].filter(({ id }) => used.has(id)), ran };
}

/** Gives each draft its id, its detector and its rule, and refuses a number that is none. */
function signed(detector: Detector, drafts: readonly Draft[]): Reading[] {
    const taken = new Map<string, number>();
    return drafts.map((draft) => {
        const place = `${detector.id}/${draft.of}/${draft.when.peakSec.toFixed(2)}`;
        const nth = (taken.get(place) ?? 0) + 1;
        taken.set(place, nth);
        return readingSchema.parse({
            ...draft,
            id: nth === 1 ? place : `${place}/${nth}`,
            detector: { id: detector.id, version: detector.version },
            rule: detector.rule,
        });
    });
}
