/** What the caller knows about one physical channel before any sound is grouped. */
export interface VoiceBounds {
    /** The most voices this channel can hold. A cap, never a forced count: absent when the roster is unknown. */
    readonly maxVoices?: number;
}

/** Joins the local voice groups of one channel of one recording into recording-wide groups. Single use. */
export interface VoiceLinker {
    /** These groups were heard in the same window, so they are different voices. */
    separate(groups: readonly string[]): void;
    add(group: string, embedding: readonly number[], samples: number): void;
    /** Local group id to final group id. A group that is absent keeps its own id. */
    assign(): Map<string, string>;
}
