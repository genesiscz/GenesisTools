import type { Detector, Need } from "./detector";

export interface Limits {
    no: number;
    weak: number;
}

/** What a picture must be at least. Under "no" the detector does not run; under "weak" its count is "at least". */
export interface PictureLeast {
    /** Distinct frames a second. */
    fps?: Limits;
    /** Width of the face in pixels. */
    facePx?: Limits;
}

/** Whether somebody looked for a face, and what was there. */
export type FaceFacts = { found: number; widthPx: number | null } | { notLooked: string };

/** The hard facts of a movie, before any pass over it. */
export interface MovieFacts {
    fps: number;
    evenSteps: boolean;
    sound: boolean;
    faces: FaceFacts;
    speakers: number | null;
    words: boolean;
    length: boolean;
}

export interface Gate {
    answer: "yes" | "weak" | "no";
    because: string;
}

const YES: Gate = { answer: "yes", because: "" };
const RANK = { yes: 0, weak: 1, no: 2 } as const;

function limit(value: number | null, limits: Limits | undefined, say: (value: string, least: number) => string): Gate {
    // 23.976 frames a second are the 24 that a limit means.
    const whole = value === null ? null : Math.round(value);

    if (whole === null || !limits || whole >= limits.weak) {
        return YES;
    }

    return whole < limits.no
        ? { answer: "no", because: say(String(whole), limits.no) }
        : { answer: "weak", because: say(String(whole), limits.weak) };
}

export function gateOfPicture(
    { fps, facePx }: PictureLeast,
    facts: { fps: number | null; facePx: number | null }
): Gate {
    return worst([
        limit(facts.fps, fps, (value, least) => `${value} distinct frames a second, ${least} are needed`),
        limit(facts.facePx, facePx, (value, least) => `the face is ${value} pixels wide, ${least} are needed`),
    ]);
}

const worst = (gates: readonly Gate[]): Gate =>
    gates.reduce((worse, gate) => (RANK[gate.answer] > RANK[worse.answer] ? gate : worse), YES);

function gateOfNeed(need: Need, facts: MovieFacts): Gate {
    switch (need.read) {
        case "channel": {
            if (need.name.startsWith("face.")) {
                return gateOfFace(need, facts);
            }

            if (need.name.startsWith("point.")) {
                return gateOfPicture(need, { fps: facts.fps, facePx: null });
            }

            return facts.sound ? YES : { answer: "no", because: "the movie has no sound" };
        }
        case "words":
            return facts.words ? YES : { answer: "no", because: "there is no transcript" };
        case "turns": {
            if (facts.speakers === null) {
                return { answer: "no", because: "nobody said how many people speak" };
            }

            return facts.speakers >= need.leastSpeakers
                ? YES
                : { answer: "no", because: `${facts.speakers} of ${need.leastSpeakers} voices` };
        }
        case "length":
            return facts.length ? YES : { answer: "no", because: "no known length was drawn" };
    }
}

function gateOfFace(need: PictureLeast, { faces, fps }: MovieFacts): Gate {
    if ("notLooked" in faces) {
        return worst([
            { answer: "weak", because: `faces were not looked for: ${faces.notLooked}` },
            gateOfPicture(need, { fps, facePx: null }),
        ]);
    }

    return faces.found > 0
        ? gateOfPicture(need, { fps, facePx: faces.widthPx })
        : { answer: "no", because: "no face was found" };
}

/** The preflight and the run both ask this one function, so they cannot disagree. */
export function gateOf({ needs, about }: Pick<Detector, "needs" | "about">, facts: MovieFacts): Gate {
    const who: Gate =
        about === "speaker" && facts.speakers === null
            ? { answer: "no", because: "nobody said how many people speak" }
            : YES;
    return worst([who, ...Object.values(needs).map((need) => gateOfNeed(need, facts))]);
}
