import type { ClipSignal } from "./types";

/** What the tool knows about one game. A new game is one folder below `games/` and one row in its table. */
export interface GamePack {
    /** "gta6" */
    id: string;
    title: string;
    /** The names that Twitch and Kick give the category, as they write them: "Grand Theft Auto VI (GTA)". */
    categories: readonly string[];
    /**
     * Its own signals. They extend `ZoneTextSignal`, `ZoneNumberSignal`, `ZoneLookSignal`, `KnownSoundSignal` or
     * `ClipSignal` itself. The ids start with the id of the pack ("gta6-wasted"), and the pass reads the zones and the
     * sounds that they name.
     */
    signals: readonly ClipSignal[];
    /** Words of the chat that mean something in this game only, by the kinds of words.ts. */
    chatWords?: Readonly<Partial<Record<"laugh" | "shock" | "hype" | "clip", readonly string[]>>>;
}
