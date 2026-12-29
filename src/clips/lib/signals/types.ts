import type { ViewerClip } from "@app/video/clips/viewer-clips";
import type { Box } from "../facts";
import type { Reason } from "../reasons";
import type { PictureTrack } from "./picture-track";
import type { Tracks } from "./tracks";

export const SIGNAL_GROUPS = ["face", "body", "voice", "game", "chat", "together"] as const;
export type SignalGroup = (typeof SIGNAL_GROUPS)[number];

/** What a signal reads. Without one of its needs it is missing with a reason, never quiet. */
export const SIGNAL_NEEDS = [
    "sound",
    "webcam",
    /** Any picture: the key frames or the smallest rendition. */
    "picture",
    /** The smallest rendition, looked at frame by frame. */
    "glance",
    /** The large words that stood on the screen. */
    "screen",
    /** What he said. */
    "words",
    "chat",
    "viewers",
] as const;
export type SignalNeed = (typeof SIGNAL_NEEDS)[number];

/** One moment that a signal found. Times count from the start of the recording, or of the clip when only that was read. */
export interface SignalSpan {
    fromSec: number;
    toSec: number;
    /** Where it is strongest. */
    peakSec: number;
    /** How far above this streamer's own usual it is, 0..1. Weak ones are answered too: "the strongest laugh has 0.4". */
    score: number;
    /** How sure it is that this really happened, 0..1: a laugh that is heard and seen is surer than one that is only heard. */
    sure: number;
    /** For a person: "laughs for 9 s, hand on the face". */
    say: string;
    /** The number that a card shows: 24 viewers, 67 people in chat. */
    count?: number;
    /** What it counts, when that is not clear: a site that does not name them gives clips and no viewers. */
    counts?: "viewers" | "clips";
    /** Of a voice: his face was seen, and it did the same. Without it nobody knows whose voice it was. */
    isHis?: boolean;
}

export interface SpokenWord {
    fromSec: number;
    toSec: number;
    text: string;
}

/** One message of the chat at the time it was written. */
export interface ChatLine {
    atSec: number;
    /** Tells two people apart and names nobody. */
    who: string;
    text: string;
    /** The kinds of reaction it shows (words.ts): "laugh", "shock", "hype", "clip". */
    kinds: readonly string[];
}

export type { ViewerClip };

export interface SignalInput {
    durationSec: number;
    /** The numbers of the sound, and of the smallest picture, over the whole recording, twice a second. */
    tracks: Tracks | null;
    /** What was read in key frames of the whole recording and in the stretches that were looked at closely. */
    picture: PictureTrack | null;
    words: readonly SpokenWord[] | null;
    chat: readonly ChatLine[] | null;
    viewers: readonly ViewerClip[] | null;
    /** What a person added for this streamer: other ways in which he or his chat asks for a clip. */
    clipPhrases?: readonly string[];
    /** The moments of another signal; the registry runs that one first (`after`). */
    of(id: string): readonly SignalSpan[];
}

/** A part of the game that a signal wants to have read, 0..1 from the top left of the GAME and not of the recording. */
export interface ScreenZone {
    /** A name for what is read there, the same in every signal that reads it: "money". */
    id: string;
    box: Box;
    /**
     * "look": light and colour over the whole recording, twice a second. "text": its words as well, on a key frame every
     * ten seconds and once a second in the stretches that are looked at closely.
     */
    reads: "look" | "text";
    /**
     * For a text that stands there only for a moment: read it this often, 2 at least. That loads the whole picture and not
     * one frame in ten seconds, so say with `during` where the game is played.
     */
    everySec?: number;
    /** The stretches of the recording in which `everySec` counts, which is where the game is played; else all of it. */
    during?: ReadonlyArray<{ fromSec: number; toSec: number }>;
    /**
     * Of these stretches only the places where he screams, shouts or laughs, at most a tenth: for a text that is worth a
     * clip only with him. Everywhere else it stays in the look every ten seconds.
     */
    beside?: "reactions";
}

/** A sound that a game always plays the same way. */
export interface KnownSound {
    /** A name for it: "wasted". */
    id: string;
    /** What it sounds like, as `tools clips measure --learn-sound` writes it. It cannot be played back. */
    print: string;
}

/** One thing that a streamer does or that happens in the game. One file and one row in the registry each. */
export abstract class ClipSignal {
    /** Short and stable, because effects, settings and saved files name it: "laugh". */
    abstract readonly id: string;
    /** For a lane and a switch: "Laughs". */
    abstract readonly title: string;
    abstract readonly group: SignalGroup;
    /** What a person reads and what a colour stands for (reasons.ts). A signal without one of its own takes the nearest. */
    abstract readonly reason: Reason;
    abstract readonly needs: readonly SignalNeed[];
    /** How a condition talks about it: "the strongest LAUGH has 40%", "SOMEBODY LAUGHS for 1.2 s", "NOBODY LAUGHS". */
    abstract readonly words: { noun: string; phrase: string; none: string };
    /** A higher number computes it again for a recording that an older one has read. */
    readonly version: number = 1;
    /**
     * How much one full score counts for a candidate of `find`, on the scale of the chat score. 0 is shown and used by
     * effects, and opens no candidate: it was measured to say nothing about what viewers clip.
     */
    readonly weight: number = 0;
    /** The signals whose moments it reads; the registry runs them first. */
    readonly after: readonly string[] = [];
    /** Why it is off until a person switches it on, or null. */
    readonly offBecause: string | null = null;
    /** What the pass has to read for it beside its own numbers. */
    get zones(): readonly ScreenZone[] {
        return [];
    }

    get sounds(): readonly KnownSound[] {
        return [];
    }

    abstract measure(input: SignalInput): SignalSpan[];
}
