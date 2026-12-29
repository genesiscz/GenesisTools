import { readCandidates } from "./candidates";
import { evenHill, hillsOf } from "./hills";
import { matcherFor, ownWords, reasonRows, type Speaker } from "./moment-taste";
import { goodChat, readRecording } from "./recording";
import { savedSound } from "./recording-near";
import { chatBook, type KnownVod, spokenBook } from "./recording-words";
import type { Moments } from "./service/areas/moments/protocol";
import { streamTitle } from "./stream-title";
import { knownVods } from "./streamer-pages";
import { countIn } from "./strong-words";
import { foldChat } from "./words";

const HILL = 240;
const WORD_HILL = 120;
/** The words of his chat that the page offers, beside the ones that he added. */
const MOST_FOUND = 8;
/** What the picture of the sound shows around the last peak. */
const NEAR_SEC = 60;

const startOf = ({ id }: KnownVod) => readRecording(id)?.startedAt ?? readCandidates(id)?.foundAt ?? "";
const newest = (vods: readonly KnownVod[]) => [...vods].sort((a, b) => startOf(b).localeCompare(startOf(a)));
const ofStreamer = (streamer: string) => newest(knownVods().filter((vod) => vod.streamer === streamer));

const lastChat = (streamer: string) => ofStreamer(streamer).find((vod) => goodChat(vod)) ?? null;

/** Where a word stands in the last recording: in the chat, or in what he said when that has captions. */
function countWord(streamer: string | null, word: string, who: Speaker) {
    if (!streamer) {
        return { peaks: 0, curve: null };
    }

    const vod = who === "chat" ? lastChat(streamer) : (ofStreamer(streamer).find(({ id }) => spokenBook(id)) ?? null);
    const book = vod && (who === "chat" ? chatBook(vod)?.book : spokenBook(vod.id));

    if (!vod || !book) {
        return { peaks: 0, curve: null };
    }

    const peaks = book.peaksOf(word);
    const counts = countIn(peaks, vod.durationSec / WORD_HILL, WORD_HILL);
    return { peaks: peaks.length, curve: evenHill(counts, WORD_HILL) };
}

/** How loud it was around the strongest moment of the last chat, so that he sees where his seconds would cut. */
function nearOf(vod: KnownVod): Moments["near"] {
    const [best] = [...(readCandidates(vod.id)?.candidates ?? [])].sort((a, b) => b.score - a.score);

    if (!best) {
        return null;
    }

    const peakSec = best.peakSec ?? (best.fromSec + best.toSec) / 2;
    const part = { fromSec: Math.max(0, peakSec - NEAR_SEC), toSec: Math.min(vod.durationSec, peakSec + NEAR_SEC) };
    const sound = savedSound(vod, part);
    return sound && { sound, fromSec: part.fromSec - peakSec, toSec: part.toSec - peakSec };
}

/** The page "What counts as a moment". `streamer` null: what counts for everybody. */
export function readMoments(streamer: string | null): Moments {
    const vod = streamer ? lastChat(streamer) : null;
    const chat = vod && chatBook(vod);
    const matcher = matcherFor(streamer);
    const own = ownWords(streamer);
    const isOwn = (word: string) => own.some((item) => item.who === "chat" && foldChat(item.word) === foldChat(word));
    const found = (chat?.book.strongest(MOST_FOUND, chat.isName) ?? []).filter(({ word }) => !isOwn(word));
    return {
        from: vod && { recordingId: vod.id, title: streamTitle(readCandidates(vod.id)?.vod.title ?? vod.id) },
        chat: vod ? hillsOf(vod, HILL).chat : null,
        reasons: reasonRows(streamer),
        words: [
            ...found.map(({ word }) => ({
                ...{ word, who: "chat" as const, picture: chat?.pictureOf(word) ?? null, own: false },
                on: matcher.kindsOf(word, []).length > 0,
                ...countWord(streamer, word, "chat"),
            })),
            ...own.map(({ word, who, on }) => ({
                ...{ word, who, on, own: true, picture: who === "chat" ? (chat?.pictureOf(word) ?? null) : null },
                ...countWord(streamer, word, who),
            })),
        ],
        near: vod && nearOf(vod),
    };
}

/** Counts a word before he trusts it. Nothing is saved. */
export const tryWord = (streamer: string, word: string, who: Speaker) => countWord(streamer, word, who);
