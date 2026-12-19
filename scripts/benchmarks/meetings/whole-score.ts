import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ordinal = z.number().int().nonnegative();
const share = z.number().min(0).max(1).nullable();

/** Read the rendered guess independently. A planner candidate or a provider label
 * can disagree with what is actually visible after reloading the saved record. */
export function visibleGuess(mark: string | null) {
    const body = mark?.match(/^\[([^[\]\n]+)\]$/u)?.[1];
    if (!body) {
        return;
    }
    const score = /: (\d+) %$/u.exec(body);
    if (!score) {
        return { name: body };
    }
    const percent = Number(score[1]);
    if (score.index > 0 && percent <= 100) {
        return { name: body.slice(0, score.index), percent };
    }
}

const trace = z.strictObject({
    candidate: ordinal.nullable(),
    provider: ordinal.nullable(),
    label: ordinal,
    rules: z.array(z.string().regex(/^[A-Za-z0-9-]+$/)),
    guard: z.enum(["insufficient-support", "review-only", "none"]),
    reviewOnly: z.boolean(),
    score: z.number().nullable(),
    side: z.enum(["mic", "call", "mixed", "unknown"]),
    strong: z.boolean(),
    choices: z.array(ordinal.nullable()),
    seat: z.boolean(),
    segmentMic: share,
    energyMic: share,
    rawMic: share,
    echo: share,
    acoustic: share,
    live: ordinal.nullable(),
    shown: z.array(ordinal.nullable()),
    ignored: z.boolean(),
    indicatorUnknown: z.boolean(),
    playedByRequest: z.boolean().optional(),
    represented: z.boolean().optional(),
    hearing: z
        .strictObject({
            side: z.enum(["mic", "call"]),
            verified: z.boolean(),
            opposite: z.enum(["speech", "clear", "edge"]).optional(),
            wholeVoice: z.boolean().optional(),
            cleanWindow: z.boolean().optional(),
            kind: z.enum(["single", "multiple", "overlap", "echo", "uncertain"]),
            group: digest.optional(),
            seconds: z.number().nonnegative(),
            samples: ordinal,
            selectedSamples: ordinal.optional(),
            share: z.number().min(0).max(1),
        })
        .optional(),
    review: z
        .strictObject({
            asks: z.array(ordinal),
            material: z.boolean(),
            conflicting: z.boolean(),
            proposals: ordinal,
            address: digest.optional(),
        })
        .optional(),
});
const address = z.object({
    index: ordinal,
    from: z.number().nonnegative().nullable(),
    to: z.number().nonnegative().nullable(),
});
export const auditArm = z.strictObject({
    mode: z.enum(["legacy", "guarded", "automatic", "three-pass"]),
    input: digest,
    rosterSize: ordinal,
    observations: z.array(
        address
            .extend({
                assigned: ordinal.nullable(),
                guessed: ordinal.nullable().optional(),
                guessPercent: ordinal.max(100).optional(),
                trace: trace.optional(),
                requested: z.boolean(),
                band: z.enum(["supported", "confirmed", "guess", "mixed", "source", "unknown"]),
            })
            .strict()
    ),
});
const response = z.strictObject({
    input: digest,
    answers: z.array(
        address
            .extend({
                answer: z.union([ordinal, z.enum(["multiple", "unclear", "wrong-clip", "other"])]),
                note: z.string().max(1000).optional(),
            })
            .strict()
    ),
});

/** A person heard the exact ranges. Unanswered rows do not turn into evidence in either direction. */
export function scoreAudit(data: unknown, reply: unknown) {
    const arms = z.array(auditArm).length(4).parse(data);
    const { input, answers } = response.parse(reply);
    const base = arms.find((a) => a.mode === "legacy")!;
    if (
        new Set(arms.map((a) => a.mode)).size !== 4 ||
        !base?.observations.length ||
        new Set(answers.map((a) => a.index)).size !== answers.length
    ) {
        throw new Error("Missing control or duplicate address");
    }
    const results = arms.map((arm) => {
        if (arm.input !== input || arm.rosterSize !== base.rosterSize) {
            throw new Error("Wrong recording or roster");
        }
        if (arm.mode === "three-pass" && !arm.observations.length) {
            return { mode: arm.mode, pending: true };
        }
        if (
            arm.observations.length !== base.observations.length ||
            arm.observations.some((row, i) => {
                const control = base.observations[i]!;
                return (
                    row.index !== i ||
                    row.from !== control.from ||
                    row.to !== control.to ||
                    (row.assigned !== null && (row.assigned >= arm.rosterSize || row.band !== "supported")) ||
                    (row.guessed != null && (row.guessed >= arm.rosterSize || row.band !== "guess")) ||
                    (row.guessPercent !== undefined && row.band !== "guess")
                );
            })
        ) {
            throw new Error("Unpaired source addresses or invalid assignments");
        }
        let correct = 0,
            wrong = 0,
            withheld = 0,
            unscored = 0,
            unmapped = 0,
            protectedMixed = 0;
        // A visible guess on a mixed line is an error in the optional view even
        // when the supported-only transcript correctly declined to name it.
        const guesses = { correct: 0, wrong: 0, unavailable: 0, onMixed: 0 };
        for (const { index, from, to, answer } of answers) {
            const row = arm.observations[index];
            if (
                !row ||
                row.from !== from ||
                row.to !== to ||
                from === null ||
                to === null ||
                to <= from ||
                (typeof answer === "number" && answer >= arm.rosterSize)
            ) {
                throw new Error("Answer does not address the exact reviewed interval");
            }
            if (answer === "unclear" || answer === "wrong-clip") {
                unscored++;
                continue;
            }
            if (row.band === "guess") {
                if (row.guessed == null) {
                    guesses.unavailable++;
                } else if (row.guessed === answer) {
                    guesses.correct++;
                } else {
                    guesses.wrong++;
                    if (answer === "multiple") {
                        guesses.onMixed++;
                    }
                }
            }
            if (row.band === "supported" && row.assigned === null) {
                unmapped++;
            } else if (row.assigned === null) {
                if (answer === "multiple") {
                    protectedMixed++;
                } else {
                    withheld++;
                }
            } else if (row.assigned === answer) {
                correct++;
            } else {
                wrong++;
            }
        }
        return {
            mode: arm.mode,
            correct,
            wrong,
            withheld,
            protectedMixed,
            guesses,
            unmapped,
            unscored,
            unreviewed: arm.observations.length - answers.length,
        };
    });
    return { input, scope: "reviewed intervals only", results };
}
