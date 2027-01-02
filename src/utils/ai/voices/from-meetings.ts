import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nameKey, type PersonRef, samePerson } from "@genesiscz/utils/meetings/people";
import { MeetingStore, participantsForUser } from "@genesiscz/utils/meetings/record";
import { readVoiceLibrary, type VoiceLibrarySnapshot, voicesIn } from "@genesiscz/utils/meetings/voice-library";
import { atOneLoudness, GAP_SEC, joinPieces, rmsOf, wavOfSamples } from "./fit";
import { RECORDING_RATE } from "./recording";
import { saveRecording, type VoiceRecording } from "./recordings";

/**
 * The voice of the owner out of the confirmed voice samples of meetings. The meetings store is only read. Nobody else
 * of a meeting can be taken, because nobody asked them.
 */

export const NOT_ASKED = "Nobody asked this person.";
export const PIECE_AT_LEAST_SEC = 2;
export const PIECE_AT_MOST_SEC = 12;
export const TOGETHER_AT_MOST_SEC = 180;
/** More are not decoded: the best are among them, and each one costs a run of ffmpeg. */
const READ_AT_MOST = 150;
const CLIPPED_AT = 0.999;
const CLIPPED_SHARE = 0.001;
const QUIETEST_RMS = 0.015;
const LOUDEST_RMS = 0.5;
/** Slow speech has about two. With less, the line misses words that are in its sound, and a voice learns from both. */
const WORDS_A_SECOND_AT_LEAST = 1.2;

/** A confirmed sample as meetings reads it. `audio` decodes it: mono at the rate of a recording. */
export interface MeetingSample {
    meeting: string;
    line: string;
    fromSec: number;
    toSec: number;
    seat: "mic" | "call";
    words: string;
    /** Meetings itself does not trust it: it sounds like somebody else, or several people speak. */
    doubtful: boolean;
    spokenAt: string;
    audio(): Promise<Float32Array | null>;
}

export interface MeetingSampleReader {
    samples(names: readonly PersonRef[]): Promise<MeetingSample[]>;
}

let provided: (() => Promise<MeetingSampleReader>) | null = null;

/** Meetings gives the sound of a sample. The tool that runs says how, because this package cannot import a tool. */
export function provideMeetingSamples(load: () => Promise<MeetingSampleReader>): void {
    provided = load;
}

export async function meetingSampleReader(): Promise<MeetingSampleReader> {
    if (!provided) {
        throw new Error("This process cannot read the sound of meetings. Use the Voices window or the voice commands.");
    }

    return provided();
}

/** The names that meetings marks as "me", in the meetings that the owner recorded. */
export function ownerNames(store = new MeetingStore()): PersonRef[] {
    const names = new Map<string, PersonRef>();

    for (const record of store.list()) {
        for (const { name, self } of participantsForUser(record)) {
            if (self) {
                names.set(nameKey(name), { name, self: true });
            }
        }
    }

    return [...names.values()];
}

export interface MeetingPerson {
    name: string;
    samples: number;
    seconds: number;
    owner: boolean;
    /** Why this voice cannot be taken, or null. */
    closed: string | null;
}

/** Each person with a confirmed voice sample. Only the owner is open. */
export function meetingPeople({
    view = readVoiceLibrary(),
    selves = ownerNames(),
}: {
    view?: VoiceLibrarySnapshot;
    selves?: readonly PersonRef[];
} = {}): MeetingPerson[] {
    return voicesIn(view, { kind: "all" })
        .map((row): MeetingPerson => {
            const names = [row.owner, ...row.samples.map(({ owner }) => owner)];
            const owner = selves.some((self) => names.some((name) => samePerson(self, name)));
            return {
                name: row.owner.name,
                samples: row.samples.length,
                seconds: row.samples.reduce((sum, { fromSec, toSec }) => sum + (toSec - fromSec), 0),
                owner,
                closed: owner ? null : NOT_ASKED,
            };
        })
        .sort((a, b) => Number(b.owner) - Number(a.owner) || b.seconds - a.seconds);
}

export interface Piece {
    meeting: string;
    line: string;
    fromSec: number;
    toSec: number;
    seat: "mic" | "call";
    words: string;
    spokenAt: string;
    samples: Float32Array;
}

/** Long enough to learn from, short enough for one breath, and its text says what its sound says. */
function fits({ fromSec, toSec, words }: Pick<Piece, "fromSec" | "toSec" | "words">): boolean {
    const seconds = toSec - fromSec;
    const spoken = words.split(/\s+/).filter((word) => /\p{L}|\d/u.test(word)).length;
    return seconds >= PIECE_AT_LEAST_SEC && seconds <= PIECE_AT_MOST_SEC && spoken / seconds >= WORDS_A_SECOND_AT_LEAST;
}

const clippedShare = (samples: Float32Array) =>
    samples.reduce((count, value) => count + (Math.abs(value) >= CLIPPED_AT ? 1 : 0), 0) / Math.max(1, samples.length);

/** Higher is better: near the loudness of clear speech, and longer up to 8 s. */
function scoreOf({ samples, fromSec, toSec }: Piece): number {
    return Math.min(toSec - fromSec, 8) - Math.abs(20 * Math.log10(rmsOf(samples) / 0.1)) / 3;
}

/**
 * The clean pieces, best first and spread over the meetings: one of each meeting, then the second one of each, and so
 * on, up to `atMostSec` with the silence between them. A meeting with a piece from the own microphone gives no piece
 * from the side of the call.
 */
export function pickPieces(pieces: readonly Piece[], atMostSec = TOGETHER_AT_MOST_SEC): Piece[] {
    const clean = pieces.filter((piece) => {
        const rms = rmsOf(piece.samples);
        return fits(piece) && rms >= QUIETEST_RMS && rms <= LOUDEST_RMS && clippedShare(piece.samples) < CLIPPED_SHARE;
    });
    const withMic = new Set(clean.filter(({ seat }) => seat === "mic").map(({ meeting }) => meeting));
    const meetings = Map.groupBy(
        clean
            .filter(({ seat, meeting }) => seat === "mic" || !withMic.has(meeting))
            .sort((a, b) => scoreOf(b) - scoreOf(a)),
        ({ meeting }) => meeting
    );
    const queues = [...meetings.values()];
    const chosen: Piece[] = [];
    let total = 0;

    for (let round = 0; queues.some((queue) => round < queue.length); round++) {
        for (const queue of queues) {
            const piece = queue[round];

            if (!piece) {
                continue;
            }

            const next = total + (piece.toSec - piece.fromSec) + (chosen.length > 0 ? GAP_SEC : 0);

            if (next <= atMostSec) {
                chosen.push(piece);
                total = next;
            }
        }
    }

    return chosen;
}

/** Reads the owner's confirmed samples and picks the pieces of them. */
export async function ownerPieces({
    reader,
    selves = ownerNames(),
}: {
    reader: MeetingSampleReader;
    selves?: readonly PersonRef[];
}): Promise<Piece[]> {
    if (selves.length === 0) {
        throw new Error("Meetings does not know yet which person you are.");
    }

    const usable = (await reader.samples(selves)).filter((sample) => !sample.doubtful && fits(sample));
    // One of each meeting first, so the limit of what is decoded does not take all of one meeting.
    const byMeeting = [...Map.groupBy(usable, ({ meeting }) => meeting).values()];
    const inTurns: MeetingSample[] = [];

    for (let round = 0; byMeeting.some((queue) => round < queue.length); round++) {
        inTurns.push(...byMeeting.flatMap((queue) => queue.slice(round, round + 1)));
    }

    const pieces: Piece[] = [];

    for (const { audio, doubtful: _doubtful, ...sample } of inTurns.slice(0, READ_AT_MOST)) {
        const samples = await audio();

        if (samples) {
            pieces.push({ ...sample, samples });
        }
    }

    return pickPieces(pieces);
}

/** Saves the picked pieces as one recording of the library, all at one loudness. */
export async function recordingFromPieces({
    pieces,
    person,
    language,
    consent,
}: {
    pieces: readonly Piece[];
    person: string;
    language: string;
    consent: VoiceRecording["consent"];
}): Promise<{ recording: VoiceRecording; isNew: boolean }> {
    if (pieces.length === 0) {
        throw new Error("No confirmed sample of yours is clean enough to be learned from.");
    }

    const { samples, spans } = joinPieces(pieces.map((piece) => atOneLoudness(piece.samples)));
    const folder = mkdtempSync(join(tmpdir(), "gt-voice-"));

    try {
        const file = join(folder, "meetings.wav");
        writeFileSync(file, wavOfSamples(samples), { mode: 0o600 });
        const said = pieces.map(({ words }, at) => ({ ...spans[at], text: words.trim() }));
        return await saveRecording({
            file,
            person,
            owner: true,
            language,
            text: { full: said.map(({ text }) => text).join(" "), from: "transcript", pieces: said },
            recordedAt: pieces.map(({ spokenAt }) => spokenAt).sort()[0],
            consent,
            source: {
                kind: "meetings",
                pieces: pieces.map(({ meeting, line, fromSec, toSec }) => ({ meeting, line, fromSec, toSec })),
            },
        });
    } finally {
        // It holds lines of meetings. The one that is kept is in the library.
        rmSync(folder, { recursive: true, force: true });
    }
}

export const piecesSeconds = (pieces: readonly Piece[]): number =>
    pieces.reduce((sum, { samples }) => sum + samples.length / RECORDING_RATE, 0);
