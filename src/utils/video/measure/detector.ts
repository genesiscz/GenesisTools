import { median } from "@genesiscz/utils/math";
import type { Baseline, Usual } from "./baseline";
import { type Channel, type ChannelName, realRate, type Span, type Subject } from "./channel";
import { gateOfPicture, type PictureLeast } from "./gate";
import type { Length } from "./length";
import type { Draft, Rule } from "./reading";
import { type ScienceId, scienceOf } from "./science";

export interface SaidWord extends Span {
    text: string;
    /** Spread over a sentence and not heard. */
    estimated: boolean;
    /** null: nobody knows, and then no reading of a speaker counts it. */
    speaker: string | null;
}

export type Turn = Span & { speaker: string };

export type Need =
    | ({ read: "channel"; name: ChannelName } & PictureLeast)
    /** heard: only words whose time comes from the sound. */
    | { read: "words"; heard: boolean }
    | { read: "turns"; leastSpeakers: number }
    | { read: "length" };

type Given<N extends Need> = N extends { read: "channel" }
    ? Channel
    : N extends { read: "words" }
      ? readonly SaidWord[]
      : N extends { read: "turns" }
        ? readonly Turn[]
        : Length;

export type Missing = { missing: string };

/** All that was read from one movie. A detector never gets it: it gets what it declared. */
export interface Evidence {
    channel(name: ChannelName, of: Subject): Channel | Missing;
    words: readonly SaidWord[] | null;
    turns: readonly Turn[] | null;
    length: Length | null;
    /** The seconds of the cuts of the picture; null: nobody looked. */
    cuts: readonly number[] | null;
    usual(channel: Channel, of: Subject, without?: Span): Usual;
}

export type About = "speaker" | "face" | "thing" | "sound";

export interface Found {
    found: readonly Draft[];
    /** How many windows were compared, also when nothing was found in them. */
    windows: number;
    /** Usuals that the detector made from its own values; the runner keeps those that a reading was compared with. */
    baselines?: readonly Baseline[];
}

export interface Detector {
    id: string;
    /** The name of its clue, so that a list before a run and the values after it say the same. */
    title: string;
    version: number;
    group: "voice" | "words" | "face" | "thing" | "heard";
    about: About;
    /** What research says about the thing that it measures. Required, so nothing is measured without it. */
    science: ScienceId;
    needs: Readonly<Record<string, Need>>;
    rule: Rule;
    run(evidence: Evidence, of: Subject): Found | Missing;
}

export interface Tools {
    of: Subject;
    /** What is usual for this subject in a channel that the detector declared, without the judged moment. */
    usual(channel: Channel, without?: Span): Usual;
    /** A cut joins two moments, so a time over one is the work of an editor. */
    cuts: readonly number[] | null;
}

/** The body sees only what it declared, so a need that is not written down does not compile. */
export function detector<const N extends Record<string, Need>, const P extends Record<string, number>>(row: {
    id: string;
    version: number;
    group: Detector["group"];
    about: About;
    science: ScienceId;
    needs: N;
    params: P;
    say: (params: P) => string;
    read(given: { [K in keyof N]: Given<N[K]> }, own: P, tools: Tools): Found | Missing;
}): Detector {
    const { read, say, params, ...rest } = row;
    return {
        ...rest,
        title: scienceOf(row.science).title,
        rule: { say: say(params), params },
        run(evidence, of) {
            const given: Record<string, unknown> = {};

            for (const [key, need] of Object.entries(row.needs)) {
                const answer = give(need, evidence, of);

                if (isMissing(answer)) {
                    return answer;
                }

                given[key] = answer;
            }

            return read(
                // Each key was filled by `give` with what its need names; a mapped type cannot be built key by key.
                given as { [K in keyof N]: Given<N[K]> },
                params,
                { of, cuts: evidence.cuts, usual: (channel, without) => evidence.usual(channel, of, without) }
            );
        },
    };
}

export function isMissing(answer: object): answer is Missing {
    return "missing" in answer;
}

function give(need: Need, evidence: Evidence, of: Subject): Given<Need> | Missing {
    switch (need.read) {
        case "channel":
            return giveChannel(need, evidence, of);
        case "words": {
            const words = evidence.words?.filter((word) => !need.heard || !word.estimated);

            if (!words) {
                return { missing: "there is no transcript" };
            }

            return words.length > 0 ? words : { missing: "no word of the transcript has a time that was heard" };
        }
        case "turns": {
            const speakers = new Set(evidence.turns?.map(({ speaker }) => speaker)).size;

            if (!evidence.turns) {
                return { missing: "nobody said how many people speak" };
            }

            return speakers >= need.leastSpeakers
                ? evidence.turns
                : { missing: `${speakers} of ${need.leastSpeakers} voices were found` };
        }
        case "length":
            return evidence.length ?? { missing: "no known length was drawn" };
    }
}

function giveChannel(need: Need & { read: "channel" }, evidence: Evidence, of: Subject): Channel | Missing {
    const channel = evidence.channel(need.name, of);

    if (isMissing(channel)) {
        return channel;
    }

    const gate = gateOfPicture(need, {
        fps: realRate(channel.clock),
        facePx: need.facePx ? faceWidth(evidence, of) : null,
    });
    return gate.answer === "no" ? { missing: gate.because } : channel;
}

function faceWidth(evidence: Evidence, of: Subject): number | null {
    const width = evidence.channel("face.width", of);
    return isMissing(width) ? null : (median(Array.from(width.values).filter((value) => !Number.isNaN(value))) ?? null);
}

/** A channel whose picture is only just good enough: what was counted in it is "at least", and the basis says why. */
export function doubtsOf(need: Need, channel: Channel, span?: Span): string[] {
    if (need.read !== "channel") {
        return [];
    }

    const gate = gateOfPicture(need, { fps: realRate(channel.clock, span), facePx: null });
    return gate.answer === "yes" ? [] : [gate.because];
}

/** The words of one speaker; a word without a speaker belongs to nobody. */
export function wordsOf(words: readonly SaidWord[], of: Subject): SaidWord[] {
    return words.filter(({ speaker }) => speaker !== null && of === `speaker:${speaker}`);
}
