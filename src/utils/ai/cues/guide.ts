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

/** `needs`: the cue that the sentence is about. A voice without it does not get the sentence. */
const RULES: readonly { text: string; needs?: CueId }[] = [
    {
        text: "A cue stands in square brackets where the delivery changes: [slow] Nobody knows it. [normal] But I do.",
        needs: "slow",
    },
    { text: "Pace, volume and mood hold until another cue of the same kind, or until [normal].", needs: "slow" },
    {
        text: "A comma joins two cues, as in [slow, sad]. [slightly sad] and [very sad] change how strong one is.",
        needs: "sad",
    },
    { text: "[pause] is half a second, and [pause 1.2s] any length up to 10 s.", needs: "pause" },
    { text: "[tight] cuts the long silences that a voice makes by itself.", needs: "tight" },
    { text: "Two stars stress a word: I *never* said that.", needs: "emphasis" },
    {
        text: "Signs come first: a comma, a full stop and a question mark shape most of the speech. One cue for one or two sentences is enough.",
    },
    { text: "Change the mood between sentences. In the middle of one it sounds as if two people speak.", needs: "sad" },
    {
        text: "Captions and the search never show a cue. A word in brackets that is no cue is read aloud, and the tool says so.",
    },
];

/** The rules, one sentence each, for a voice that performs `can`. An agent that writes a voice-over gets them with the table. */
export function cueRules(can: readonly CueId[]): string[] {
    return RULES.filter(({ needs }) => !needs || can.includes(needs)).map(({ text }) => text);
}

/** One text that this voice performs in full. */
export function cueExample(can: readonly CueId[]): string {
    const cue = (id: CueId) => (can.includes(id) ? `[${id}] ` : "");
    const back = can.includes("whisper") ? "[normal] " : "";
    return `${cue("excited")}Dneska se to fakt povedlo! [pause 0.8s] ${cue("whisper")}Ale nikomu to neříkej. ${back}Uvidíme se zítra.`;
}

/** What a voice-over that is written by an agent should know before its first sentence. */
export function cueLines(can?: readonly CueId[]): string[] {
    const known = can ? CUES_SHOWN.filter(({ id }) => can.includes(id)) : CUES_SHOWN;
    return CUE_GROUPS.flatMap((group) => {
        const rows = known.filter((row) => row.group === group);
        const line = rows.map(({ id }) => (id === "emphasis" ? "*word*" : `[${id}]`)).join(" ");
        return rows.length > 0 ? [`${CUE_GROUP_TITLES[group]}: ${line}`] : [];
    });
}
