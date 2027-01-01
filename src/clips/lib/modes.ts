/**
 * How careful, normal and wild differ, as data and in this one file. The numbers come from the note
 * "When does an effect come by itself" of 2026-12-28 and from the owner's word that the normal mode has to feel calm. They are first guesses: nobody has measured them on
 * Czech streams, so each one can be moved by a person.
 */
export const MODES = ["careful", "normal", "wild"] as const;
export type Mode = (typeof MODES)[number];
/** One number for all modes, or one for each. */
export type ByMode = number | Readonly<Record<Mode, number>>;

export const inMode = (value: ByMode, mode: Mode): number => (typeof value === "number" ? value : value[mode]);

/** How strong a signal must be before an effect comes by itself. */
export const STRONG = { careful: 0.65, normal: 0.45, wild: 0.3 } as const;
/** The same, moved by a step for an effect that needs more, or that has a second reason and needs less. */
export const strong = (more: number): Readonly<Record<Mode, number>> => ({
    careful: STRONG.careful + more,
    normal: STRONG.normal + more,
    wild: STRONG.wild + more,
});
/**
 * How sure the measuring must be. A clip that is compared with itself alone is never surer than 0.68 (clip-signals.ts), and
 * with 0.7 the careful mode heard no laugh at all in seven real clips.
 */
export const SURE = { careful: 0.61, normal: 0.5, wild: 0.4 } as const;

/**
 * How strong a shout must be to count as his while his face shows nothing. It can come from the game or from a friend
 * in the call, and an effect on a face that does nothing looks like a mistake. A voice that is only louder is never
 * enough, and the wild mode does not ask.
 */
export const QUIET_FACE = { careful: 0.85, normal: 0.75, wild: 0 } as const;

/** How many signals must show one reaction: a laugh that the voice does not follow can be a sound of the game. */
export const AGREE = { careful: 2, normal: 1, wild: 1 } as const;

/** What the director lets into one clip. "Strong" is an effect that takes the eye: large or star. */
export const BUDGET = {
    strongPerClip: { careful: 2, normal: 5, wild: 10 },
    strongPer30Sec: { careful: 1, normal: 2, wild: 4 },
    strongApartSec: { careful: 10, normal: 5, wild: 2.5 },
    starsPerClip: { careful: 1, normal: 1, wild: 2 },
    /** After a star effect nothing strong follows for this long. */
    quietAfterStarSec: 2,
    /** The picture is still at the start and at the end, except for a hook. */
    quietStartSec: { careful: 2, normal: 1, wild: 0.5 },
    quietEndSec: { careful: 1.5, normal: 1, wild: 0.5 },
    /** A clip shorter than this carries half of every limit. */
    shortClipSec: 15,
} as const;

/** What a draft that nobody has looked at takes by itself. A person who chooses sees weaker proposals too. */
export const DRAFT = {
    /** The score below which a proposal waits for a person. */
    sure: { small: 0.4, large: 0.4, star: 0.6 },
    large: { most: { careful: 1, normal: 3, wild: 6 }, apartSec: { careful: 12, normal: 9, wild: 4 } },
    small: { careful: 1, normal: 2, wild: 4 },
} as const;

/** Zooms on a face. In the normal mode one, and it is soft: the owner did not like movement without a reason. */
export const ZOOM = {
    perClip: { careful: 1, normal: 1, wild: 4 },
    apartSec: { careful: 18, normal: 8, wild: 4 },
    least: { careful: 1.08, normal: 1.12, wild: 1.15 },
    most: { careful: 1.1, normal: 1.18, wild: 1.3 },
    notBeforeSec: 2,
} as const;

/** What stays around the best moment when the rest of a clip is quiet, in seconds, and what a cut must be worth. */
export const GOOD_PART = {
    lead: { careful: 8, normal: 5, wild: 4 },
    tail: { careful: 3, normal: 1.5, wild: 1 },
    leastCutSec: 4,
    leastLeftSec: 8,
    /** The game says the punchline itself: a clip ends on it when it comes so soon after the moment. */
    endWord: { withinSec: 12, showSec: 3.5 },
    /** Nothing moves, nobody speaks and nobody is there to see: so long a hole is cut out. Not in the careful mode. */
    holeSec: { careful: Number.POSITIVE_INFINITY, normal: 1.8, wild: 1.2 },
} as const;

export const CHAT = { perClip: { careful: 1, normal: 1, wild: 2 }, apartSec: 8 } as const;

/** A text that the tool adds stays long enough to be read: Netflix asks for 17 Czech characters a second at most. */
export const READ_CHARS_PER_SEC = 17;
export const readingSec = (text: string, least = 1) => Math.max(least, text.length / READ_CHARS_PER_SEC);
