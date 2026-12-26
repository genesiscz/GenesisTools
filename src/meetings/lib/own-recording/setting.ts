import { type MeetingsConfig, OWN_WORDS_AFTER_RECORDING } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { configValueAt } from "../config-edit";
import { chooseSetting, type Resolved } from "../settings/levels";
import { readAudioRows } from "../sound";
import { sourceRefOf } from "../sources";

export type OwnWordsAfterRecording = (typeof OWN_WORDS_AFTER_RECORDING)[number];
export const OWN_WORDS_AFTER_RECORDING_DEFAULT: OwnWordsAfterRecording = "when-missing";

/** What the job after a recording does about a missing transcript (`sources.recorder.words.afterRecording`). */
export function resolveOwnWordsAfterRecording(
    config: Pick<MeetingsConfig, "sources">
): Resolved<OwnWordsAfterRecording> {
    return chooseSetting(
        "sources.recorder.words.afterRecording",
        { global: config.sources.recorder.words?.afterRecording },
        { values: OWN_WORDS_AFTER_RECORDING, fallback: OWN_WORDS_AFTER_RECORDING_DEFAULT, whenUnknown: "off" }
    );
}

/** Whether a recording keeps masked trees of the call window (`sources.recorder.observe.keepShape`): on by default. */
export function keepsCallShape(config: Pick<MeetingsConfig, "sources">): boolean {
    return config.sources.recorder.observe.keepShape ?? true;
}

/**
 * The language that somebody set for our own recording: its own setting, else the language of the meetings when it is
 * written in the config. Undefined when nobody set one: then the sound decides (`language.ts`), because the `cs` that the
 * config fills in is no choice of anybody.
 */
export function ownWordsLanguage(config: MeetingsConfig, saved: Record<string, unknown>): string | undefined {
    const written = configValueAt(saved, ["global", "language"]) !== undefined;
    return config.sources.recorder.words?.language ?? (written ? config.global.language : undefined);
}

/** A recording with sound of ours that no source wrote down, while the setting lets the job do it. */
export function wantsOwnWords(store: MeetingStore, record: MeetingRecord, config: MeetingsConfig): boolean {
    return (
        !sourceRefOf(record) &&
        !record.join &&
        resolveOwnWordsAfterRecording(config).value === "when-missing" &&
        readAudioRows(store.folder(record.id)).some((row) => row.durationMs > 0)
    );
}
