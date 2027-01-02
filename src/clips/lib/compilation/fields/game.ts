import { recordingIdOf } from "../../clip-name";
import { packOfCategory } from "../../games";
import { readRecording } from "../../recording";
import type { NoteField } from "./types";

export const ORDER = 30;

/** "Just Chatting" is a category of the sites and no game. */
const TALK = "just-talking";

export const ROW: NoteField = {
    id: "game",
    title: "Game",
    read: (clip) => {
        const recording = recordingIdOf(clip);
        const { chapters = [], games = [] } = (recording && readRecording(recording)) || {};
        const middle = (clip.source.fromSec + clip.source.toSec) / 2;
        const now = chapters.filter(({ fromSec, toSec }) => middle >= fromSec && middle < toSec);
        const named = new Set(chapters.length > 0 ? now.map(({ category }) => category) : games);
        const [only] = named;
        const isTalk = only !== undefined && packOfCategory(only)?.id === TALK;
        // With two of them nobody knows which one was on at this second, and a guess would stand in the video.
        return clip.game ?? (named.size === 1 && !isTalk ? (only ?? null) : null);
    },
};
