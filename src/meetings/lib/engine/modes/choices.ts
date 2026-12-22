import { MEETINGS_MODES, type MeetingsModeName } from "@genesiscz/utils/meetings/config";

/** How a person picks a mode: a short title and one sentence on what it does. */
export interface ModeChoice {
    readonly id: MeetingsModeName;
    readonly title: string;
    readonly description: string;
}

/**
 * The words of each mode, for every door that offers a choice (the window's pickers, the CLI's project prompt). The
 * mode table (`index.ts`) and this one must both name every saved name, or the type check fails, so a new mode reaches
 * the window through the service answer with no Swift change. Kept apart from `index.ts` so a read of a mode loads no
 * engine code.
 */
const MODE_WORDS = {
    legacy: {
        title: "Legacy",
        description:
            "The rules from before the engine: the recorder's own speaker turns and whole-line voice samples. Finish refuses it; its notes come from polish build.",
    },
    guarded: {
        title: "Guarded",
        description:
            "Like Legacy, but speaker naming asks instead of guessing when a voice match is weak. Finish refuses it too.",
    },
    automatic: {
        title: "Automatic",
        description:
            "Decodes the recording again: speaker turns per channel, voices matched as groups, screen text read, and the notes drawn from the transcript.",
    },
    "three-pass": {
        title: "Three-pass",
        description:
            "Like Automatic, but finish first hands a blind review packet to an agent and takes its observations before it writes the notes.",
    },
} as const satisfies Record<MeetingsModeName, Omit<ModeChoice, "id">>;

/** Every mode a project or a meeting can save, in the order of `MEETINGS_MODES`. */
export function modeChoices(): ModeChoice[] {
    return MEETINGS_MODES.map((id) => ({ id, ...MODE_WORDS[id] }));
}
