import { speechEngineFor } from "../providers/speech-engines";
import { type CueId, HELD_CUES, HELD_IDS, MANNERS, OTHER_CUES, SOUND_CUES, SOUND_IDS } from "./catalog";
import { cuesOf } from "./perform";

/** The cues as somebody reads and writes them: the terminal prints these rows, and the windows make a button of each. */

export const CUE_GROUPS = ["pause", "word", ...MANNERS, "sound"] as const;
export type CueGroup = (typeof CUE_GROUPS)[number];

export const CUE_GROUP_TITLES: Record<CueGroup, string> = {
    pause: "Pauses",
    word: "Words",
    pace: "Pace",
    volume: "Volume",
    mood: "Mood",
    sound: "Sounds",
};

export interface CueShown {
    id: CueId;
    group: CueGroup;
    title: string;
    about: string;
    /** What a button writes at the cursor, or before the chosen words. */
    before: string;
    /** What goes behind the chosen words, or behind the cursor. */
    after: string;
}

const shown = (
    id: CueId,
    group: CueGroup,
    { title, about }: { title: string; about: string },
    before = `[${id}] `,
    after = ""
): CueShown => ({ id, group, title, about, before, after });

export const CUES_SHOWN: readonly CueShown[] = [
    shown("pause", "pause", OTHER_CUES.pause, "[pause 0.5s] "),
    shown("tight", "pause", OTHER_CUES.tight, "[tight] ", " [/tight]"),
    shown("emphasis", "word", OTHER_CUES.emphasis, "*", "*"),
    ...HELD_IDS.map((id) => shown(id, HELD_CUES[id].kind, HELD_CUES[id], `[${id}] `, ` [/${id}]`)),
    ...SOUND_IDS.map((id) => shown(id, "sound", SOUND_CUES[id])),
];

/** What this voice performs. An engine that nobody knows here has none. */
export function cuesFor(provider: string, model: string | null): CueShown[] {
    const engine = speechEngineFor(provider, model ? { modelId: model } : {});
    const can = engine ? cuesOf(engine) : [];
    return CUES_SHOWN.filter(({ id }) => can.includes(id));
}

/** The rules, one sentence each. An agent that writes a voice-over gets them with the table. */
export const CUE_RULES = [
    "A cue stands in square brackets where the delivery changes: [whisper] Nobody knows it. [normal] But I do.",
    "Pace, volume and mood hold until another cue of the same kind, or until [normal]. Two at once: [slow, sad].",
    "[slightly sad] and [very sad] change how strong a cue is.",
    "[pause] is half a second, and [pause 1.2s] any length up to 10 s. [tight] cuts the long silences that a voice makes by itself.",
    "Two stars stress a word: I *never* said that.",
    "Signs come first: a comma, a full stop and a question mark shape most of the speech. One cue for one or two sentences is enough.",
    "Change the mood between sentences. In the middle of one it sounds as if two people speak.",
    "Captions and the search never show a cue. A word in brackets that is no cue is read aloud, and the tool says so.",
];

export const CUE_EXAMPLE =
    "[excited] Dneska se to fakt povedlo! [pause 0.8s] [whisper] Ale nikomu to neříkej. [normal] Uvidíme se zítra.";

/** What a voice-over that is written by an agent should know before its first sentence. */
export function cueLines(can?: readonly CueId[]): string[] {
    const known = can ? CUES_SHOWN.filter(({ id }) => can.includes(id)) : CUES_SHOWN;
    return CUE_GROUPS.flatMap((group) => {
        const rows = known.filter((row) => row.group === group);
        const line = rows.map(({ id }) => (id === "emphasis" ? "*word*" : `[${id}]`)).join(" ");
        return rows.length > 0 ? [`${CUE_GROUP_TITLES[group]}: ${line}`] : [];
    });
}
