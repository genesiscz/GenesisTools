import { baselineOf } from "./baseline";
import { CHANNELS, type Channel, type ChannelName, onlyIn, type Span, type Subject } from "./channel";
import type { Evidence, Missing, SaidWord, Turn } from "./detector";
import { LAUGH_SCORE, spansOver } from "./heard";
import type { Length } from "./length";
import { without as cutOut, inside, isInside, joined, lengthOf } from "./spans";

export interface Gathered {
    channels: readonly Channel[];
    /** null: nobody read them. An empty list means that somebody looked and heard none. */
    words?: readonly SaidWord[] | null;
    turns?: readonly Turn[] | null;
    length?: Length | null;
    /** The seconds of the cuts of the picture; null: nobody looked. */
    cuts?: readonly number[] | null;
    /** Why a channel is not there, by "<name>/<subject>", when somebody knows more than that it was not read. */
    absent?: Readonly<Record<string, string>>;
    /** The face of each voice, by the id of the speaker. */
    faceOf?: Readonly<Record<string, Subject>>;
    /** Spans that a person chose to compare with, by subject. */
    byHand?: Readonly<Record<string, readonly Span[]>>;
}

export const speakerOf = (of: Subject): string | null =>
    of.startsWith("speaker:") ? of.slice("speaker:".length) : null;

/** The seconds in which this speaker speaks and nobody else does. */
export function ownTurns(turns: readonly Turn[], speaker: string): Span[] {
    return cutOut(
        turns.filter((turn) => turn.speaker === speaker),
        turns.filter((turn) => turn.speaker !== speaker)
    );
}

/** One camera: the shot with the judged moment, else the longest one. */
function shotOf(channel: Channel, moment: Span | undefined): Span | null {
    if (channel.clock.kind === "steps") {
        return null;
    }

    const { shots } = channel.clock;
    return (
        (moment && shots.find((shot) => isInside(shot, moment.fromSec))) ??
        [...shots].sort((a, b) => lengthOf(b) - lengthOf(a))[0] ??
        null
    );
}

export function gatherEvidence({
    channels,
    words = null,
    turns = null,
    length = null,
    cuts = null,
    absent = {},
    faceOf = {},
    byHand = {},
}: Gathered): Evidence {
    const masked = new Map<string, Channel>();

    /** Whose numbers these are: a speaker has his own pitch, the face that was joined to him, and the one sound of all. */
    const sourceOf = (name: ChannelName, of: Subject): Subject | Missing => {
        const { sensor } = CHANNELS[name];
        const speaker = speakerOf(of);

        if (sensor === "voice" || sensor === "heard") {
            return "sound";
        }

        if (sensor === "face" && speaker !== null) {
            return faceOf[speaker] ?? { missing: "the face of this voice was not seen" };
        }

        return of;
    };

    const channel = (name: ChannelName, of: Subject): Channel | Missing => {
        const source = sourceOf(name, of);

        if (typeof source === "object") {
            return source;
        }

        const read = channels.find((entry) => entry.name === name && entry.of === source);

        if (!read) {
            return { missing: absent[`${name}/${source}`] ?? `the ${CHANNELS[name].say} was not read` };
        }

        const speaker = speakerOf(of);

        // The level belongs to the room, and a silence before an answer is nobody's: only the pitch is cut to one voice.
        if (speaker === null || CHANNELS[name].sensor !== "voice" || name === "sound.level") {
            return read;
        }

        if (!turns) {
            return { missing: "nobody said who speaks when" };
        }

        const key = `${name}/${of}`;
        // A laugh has a pitch far over the voice, and it is no speech.
        const laughs = channels.find((entry) => entry.name === "sound.laugh");
        const spoken = cutOut(ownTurns(turns, speaker), laughs ? spansOver(laughs, LAUGH_SCORE) : []);
        const own = masked.get(key) ?? onlyIn(read, spoken, of);
        masked.set(key, own);
        return own;
    };

    return {
        words,
        turns,
        length,
        cuts,
        channel,
        usual(given, of, without) {
            const hand = byHand[of];
            const speaker = speakerOf(of);
            const shot = shotOf(given, without);
            const whole = [{ fromSec: Number.NEGATIVE_INFINITY, toSec: Number.POSITIVE_INFINITY }];
            const own = hand ? joined(hand) : speaker !== null && turns ? ownTurns(turns, speaker) : whole;
            const spans = shot ? inside(own, shot) : own;
            return baselineOf({ ...given, of }, { spans, without, chosen: hand ? "by-hand" : "all-own" });
        },
    };
}
