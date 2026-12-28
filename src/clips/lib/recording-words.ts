import { readActivity } from "./activity";
import { readCandidates } from "./candidates";
import { countMessages, readChatEvents } from "./chat-signal";
import { savedEmote } from "./emote-art";
import { fileMemory } from "./file-memory";
import { matcherFor } from "./moment-taste";
import { clipsDir } from "./paths";
import { goodChat, readRecording } from "./recording";
import { MOST_WORDS, type RecordingWords } from "./service/areas/recording/protocol";
import { chatNames, countIn, WordBook } from "./strong-words";
import { foldChat } from "./words";
import { savedCaptions } from "./youtube";

/** The rows count in quarters of an hour. */
const STEP_SEC = 900;

export interface ChatBook {
    book: WordBook;
    messages: number;
    isName(word: string): boolean;
    /** The picture of a word that is an emote, when it is saved. */
    pictureOf(word: string): string | null;
}
const books = fileMemory<ChatBook>(4);

/** What is saved about a recording, whoever wrote it down. */
export function knownVod(id: string) {
    const rated = readCandidates(id)?.vod;
    const vod = rated ?? readActivity(id)?.vod;
    const header = readRecording(id);
    const durationSec = vod?.durationSec ?? header?.durationSec;
    return durationSec
        ? {
              id,
              url: vod?.url ?? header?.url ?? "",
              site: vod?.site ?? header?.site ?? "",
              streamer: vod?.streamer ?? header?.streamer ?? null,
              chat: rated?.chat ?? null,
              durationSec,
          }
        : null;
}
export type KnownVod = NonNullable<ReturnType<typeof knownVod>>;

/** The words of the saved chat, read once until the file changes. Null: there is no chat that can be trusted. */
export function chatBook(vod: Pick<KnownVod, "id" | "site" | "chat" | "streamer">): ChatBook | null {
    const chat = goodChat(vod);
    return (
        chat &&
        books(chat.path, () => {
            const matcher = matcherFor(vod.streamer);
            const events = readChatEvents(chat.path, matcher);
            const { names, emotes } = chatNames(chat.path);
            return {
                book: new WordBook(events),
                messages: countMessages(chat.path),
                // Somebody is always called like an emote or a laugh; those stay words.
                isName: (word) =>
                    names.has(foldChat(word)) && !emotes.has(word) && matcher.kindsOf(word, []).length === 0,
                pictureOf: (word) => {
                    const id = emotes.get(word);
                    return id ? savedEmote(vod.site, id) : null;
                },
            };
        })
    );
}

/** What he said, from the captions that are saved. */
export function spokenBook(vodId: string): WordBook | null {
    const lines = savedCaptions(clipsDir("vods", vodId))?.lines;
    return lines ? new WordBook(lines.map(({ startSec, text }) => ({ atSec: startSec, text }))) : null;
}

export function recordingWords(vod: KnownVod): RecordingWords {
    const steps = Math.max(1, Math.ceil(vod.durationSec / STEP_SEC));
    const chat = chatBook(vod);
    const words = chat?.book.strongest(MOST_WORDS, chat.isName) ?? [];
    return {
        stepSec: STEP_SEC,
        messages: chat?.messages ?? null,
        words: words.map(({ word, peaks }) => ({
            word,
            who: "chat",
            picture: chat?.pictureOf(word) ?? null,
            counts: countIn(peaks, STEP_SEC, steps),
        })),
    };
}
