/**
 * What a text can ask of the voice that speaks it, written in the text itself: "[whisper] Nobody knows. [pause 1s]".
 * Square brackets, because Suno and ElevenLabs write it so and every language model knows them. The terminal, the window,
 * the agents and the engines read this one table.
 */

/** A voice has one pace, one volume and one mood at a time. A new cue takes the place of the last one of its kind. */
export const MANNERS = ["pace", "volume", "mood"] as const;
export type MannerKind = (typeof MANNERS)[number];

interface CueRow {
    /** For a button and a table. */
    title: string;
    about: string;
    /** Other ways to write it, as the documents of other systems do. */
    also: readonly string[];
}

/** They hold until another one of their kind, or until [normal]. */
export const HELD_CUES = {
    slow: { kind: "pace", title: "Slow", about: "Speaks slowly", also: ["slowly", "slower"] },
    fast: { kind: "pace", title: "Fast", about: "Speaks fast", also: ["quickly", "faster", "rushed"] },
    whisper: {
        kind: "volume",
        title: "Whisper",
        about: "Whispers",
        also: ["whispers", "whispering", "whispered", "quietly"],
    },
    loud: {
        kind: "volume",
        title: "Loud",
        about: "Speaks up, as over a crowd",
        also: ["loudly", "shouting", "shouts"],
    },
    happy: { kind: "mood", title: "Happy", about: "Glad, with a smile", also: ["happily", "cheerful", "cheerfully"] },
    excited: { kind: "mood", title: "Excited", about: "High and quick", also: ["excitedly", "hyped"] },
    sad: { kind: "mood", title: "Sad", about: "Slow and low", also: ["sadly", "sorrowful"] },
    angry: { kind: "mood", title: "Angry", about: "Sharp, near to a shout", also: ["angrily", "annoyed"] },
    serious: {
        kind: "mood",
        title: "Serious",
        about: "Low and slow, as in a report",
        also: ["seriously", "deep", "dramatic", "dramatically"],
    },
    calm: { kind: "mood", title: "Calm", about: "Quiet and slow", also: ["calmly", "gently"] },
    scared: { kind: "mood", title: "Scared", about: "High and tense", also: ["fearful", "nervous", "nervously"] },
    surprised: { kind: "mood", title: "Surprised", about: "As if it had not expected it", also: ["amazed", "shocked"] },
    unsure: {
        kind: "mood",
        title: "Unsure",
        about: "Hesitates",
        also: ["confused", "hesitant", "hesitantly", "hesitates"],
    },
    casual: { kind: "mood", title: "Casual", about: "Talks, and does not read", also: ["conversational", "relaxed"] },
} as const satisfies Record<string, CueRow & { kind: MannerKind }>;
export type HeldCue = keyof typeof HELD_CUES;

/** A sound at one place, that is no word. */
export const SOUND_CUES = {
    laugh: { title: "Laugh", about: "Laughs", also: ["laughs", "laughing", "laughter", "chuckles"] },
    sigh: { title: "Sigh", about: "Sighs", also: ["sighs", "sighing"] },
} as const satisfies Record<string, CueRow>;
export type SoundCue = keyof typeof SOUND_CUES;

/** What else a text can ask for: how long nobody speaks, and which word counts. */
export const OTHER_CUES = {
    pause: {
        title: "Pause",
        about: "A silence of half a second, or as long as you write, up to 10 s: [pause 1.2s]",
        also: [],
    },
    tight: { title: "Tight", about: "Cuts each longer silence of the voice down to a quarter of a second", also: [] },
    emphasis: { title: "Stress", about: "Leans on the word or the words between the stars", also: [] },
} as const satisfies Record<string, CueRow>;

export type CueId = HeldCue | SoundCue | keyof typeof OTHER_CUES;

export const isHeldCue = (id: string): id is HeldCue => Object.hasOwn(HELD_CUES, id);
export const isSoundCue = (id: string): id is SoundCue => Object.hasOwn(SOUND_CUES, id);
export const HELD_IDS = Object.keys(HELD_CUES).filter(isHeldCue);
export const SOUND_IDS = Object.keys(SOUND_CUES).filter(isSoundCue);

/** "[slightly sad]", "[very sad]". */
export const STRENGTHS = ["slightly", "plain", "very"] as const;
export type Strength = (typeof STRENGTHS)[number];

export const PAUSE_SEC = { short: 0.25, plain: 0.5, long: 1, most: 10 };
export const TIGHT_SEC = 0.25;
