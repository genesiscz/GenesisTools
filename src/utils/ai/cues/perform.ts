import { joinSpeech, roomOf, shortenPauses, withoutEdges } from "@genesiscz/utils/audio/pauses";
import { pcm16, readWav, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { voiceSyntaxCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { logger } from "@genesiscz/utils/logger";
import type { AITextToSpeechProvider, SpokenWord, TTSOptions, TTSResult } from "../types";
import type { CueId } from "./catalog";
import { type CuedText, type CuePiece, plainWords, readCues, type SpokenPiece } from "./read";
import type { CuePerformer, MarkedCues } from "./types";

/** Every engine that speaks in takes has them, because they are made here. */
const OURS: readonly CueId[] = ["pause", "tight"];
/** Where a cue changes in the middle of a text and nobody asked for a pause: the breath that the writing asks for. */
const BREATH_SEC = { sentence: 0.4, comma: 0.18, none: 0.05 };

/** The cues that an engine performs. One that names none still has the pauses. */
export function cuesOf({ cues }: Pick<AITextToSpeechProvider, "cues">): readonly CueId[] {
    return cues?.by === "marks" ? cues.can : [...OURS, ...(cues?.can ?? [])];
}

const listed = (names: readonly string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
const written = (cue: CueId) => (cue === "emphasis" ? "*stress*" : `[${cue}]`);

/** What the listener does not get, in words for whoever wrote the text. Null: everything is there. */
export function cueNote(script: CuedText, engine: Pick<AITextToSpeechProvider, "cues">): string | null {
    const can = cuesOf(engine);
    const left = script.cues.filter((cue) => !can.includes(cue));
    const readsAll = engine.cues?.by === "marks" && engine.cues.readsBrackets === true;
    const strange = readsAll ? [] : [...new Set(script.strange)];
    const notes = [
        left.length > 0 ? `This voice does not do ${listed(left.map(written))}, so the text was spoken without.` : "",
        strange.length > 0
            ? `${listed(strange)} ${strange.length > 1 ? "are no cues" : "is no cue"}, so the voice read it aloud. The cues: ${voiceSyntaxCommand()}`
            : "",
    ].filter(Boolean);
    return notes.length > 0 ? notes.join(" ") : null;
}

const breathAfter = (text: string): number =>
    /[.!?…]["”“»)]*$/.test(text)
        ? BREATH_SEC.sentence
        : /[,;:–—-]["”“»)]*$/.test(text)
          ? BREATH_SEC.comma
          : BREATH_SEC.none;

async function inTakes(
    script: CuedText,
    speak: (piece: SpokenPiece) => Promise<TTSResult>
): Promise<Pick<TTSResult, "audio" | "contentType"> & { notes: string[] }> {
    const takes: Array<{ samples: Float32Array; beforeSec: number }> = [];
    const notes: string[] = [];
    let rate = 0;
    let asked: number | null = null;
    let before = "";

    for (const piece of script.pieces) {
        if (piece.is === "pause") {
            asked = (asked ?? 0) + piece.seconds;
            continue;
        }

        if (piece.is === "sound") {
            continue;
        }

        const { audio, note } = await speak(piece);
        const heard = readWav(audio);

        if (!heard || (rate > 0 && heard.rate !== rate)) {
            throw new Error(
                "This voice gave a sound that cannot be put together with a pause. Speak the text without cues."
            );
        }

        rate = heard.rate;
        const voiced = withoutEdges(heard.samples, rate);
        takes.push({
            samples: piece.tight === null ? voiced : shortenPauses(voiced, rate, piece.tight),
            beforeSec: asked ?? (before ? breathAfter(before) : 0),
        });
        notes.push(...(note ? [note] : []));
        asked = null;
        before = piece.text;
    }

    const rooms = takes.map(({ samples }) => roomOf(samples, rate)).filter((room) => room !== null);
    const room = rooms.toSorted((a, b) => b.length - a.length)[0] ?? null;
    const joined = joinSpeech(takes, rate, { afterSec: asked ?? 0, room });
    return { audio: wavOfPcm16(pcm16([joined]), rate), contentType: "audio/wav", notes };
}

const CLOSED_BY: Readonly<Record<string, string>> = { "[": "]", "<": ">" };

/** Without the marks that the engine was given, such as "[very", "sad]". A bracket of the text itself stays. */
function withoutMarks(words: readonly SpokenWord[], plain: string): SpokenWord[] {
    const kept: SpokenWord[] = [];
    let open: SpokenWord[] = [];
    let end: string | undefined;

    for (const word of words) {
        end ??= CLOSED_BY[word.word[0] ?? ""];

        if (!end) {
            kept.push(word);
            continue;
        }

        open.push(word);
        const at = word.word.indexOf(end);

        if (at === -1) {
            continue;
        }

        const mark = open.map((part) => part.word).join(" ");
        const isText = plain.includes(mark.slice(0, mark.indexOf(end) + 1));
        kept.push(...(isText ? open : [{ ...word, word: word.word.slice(at + 1) }]));
        open = [];
        end = undefined;
    }

    return [...kept, ...open];
}

const letters = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * The times of the words that somebody hears. An engine names the times of its own marks too. Nothing, when a word of the
 * text is missing in them: then the times are guessed from the sound, as for an engine that names none.
 */
function spokenOnly(words: readonly SpokenWord[], text: string): SpokenWord[] | undefined {
    const plain = plainWords(text);
    const said = plain.split(/\s+/).filter((word) => letters(word) !== "");
    let next = 0;
    const found = withoutMarks(words, plain).flatMap((word) => {
        const wanted = said[next];

        if (wanted === undefined || letters(word.word) !== letters(wanted)) {
            return [];
        }

        next++;
        return [{ ...word, word: wanted }];
    });
    return found.length === said.length ? found : undefined;
}

async function withMarks(
    engine: AITextToSpeechProvider,
    cues: MarkedCues,
    { script, text, options }: { script: CuedText; text: string; options?: TTSOptions }
): Promise<TTSResult> {
    const { words, ...result } = await engine.synthesize(cues.write(script), options);
    return { ...result, ...(words ? { words: spokenOnly(words, text) } : {}) };
}

/**
 * The same engine, which also reads the cues of a text. A text without any goes to the engine as it is, so nothing changes
 * for it. All speech goes through here: `speechEngineFor` gives out no other engine.
 */
export function withCues(engine: AITextToSpeechProvider): AITextToSpeechProvider {
    const performer: CuePerformer | undefined = engine.cues;
    const makes = performer?.by === "marks" ? performer.can : [];

    /** Cues alone would cost a request and say nothing. A laugh is something to say for a voice that laughs. */
    const read = (text: string): CuedText => {
        const script = readCues(text);
        const isSaid = (piece: CuePiece) =>
            piece.is === "speech" || (piece.is === "sound" && makes.includes(piece.cue));

        if (!script.isPlain && !script.pieces.some(isSaid)) {
            throw new Error("There are only cues in this text and no words.");
        }

        return script;
    };

    const synthesize = async (text: string, options?: TTSOptions): Promise<TTSResult> => {
        const script = read(text);
        const missed = cueNote(script, engine);

        if (script.isPlain) {
            const result = await engine.synthesize(text, options);
            const note = [result.note, missed].filter(Boolean).join(" ");
            return note ? { ...result, note } : result;
        }

        const { notes, ...result } =
            performer?.by === "marks"
                ? { ...(await withMarks(engine, performer, { script, text, options })), notes: [] as string[] }
                : await inTakes(script, (piece) => {
                      const asked: TTSOptions = { ...options, format: "wav" };
                      return performer
                          ? performer.speak(piece, plainWords(text), asked)
                          : engine.synthesize(piece.text, asked);
                  });
        const note = [...new Set(notes), missed].filter(Boolean).join(" ");
        return { ...result, ...(note ? { note } : {}) };
    };

    /** Nobody reads an answer of these two, so what is left out goes to the log. */
    const told = (script: CuedText) => {
        const note = cueNote(script, engine);

        if (note) {
            logger.info({ provider: engine.type, note }, "[cues] a text asked for more than its voice does");
        }
    };

    const stream = engine.synthesizeStream?.bind(engine);
    const speak = engine.speak?.bind(engine);

    return {
        type: engine.type,
        loudnessOffsetDb: engine.loudnessOffsetDb,
        cues: performer,
        isAvailable: () => engine.isAvailable(),
        supports: (task) => engine.supports(task),
        listVoices: engine.listVoices?.bind(engine),
        dispose: engine.dispose?.bind(engine),
        synthesize,

        speak:
            speak &&
            (async (text, options) => {
                const script = read(text);
                told(script);
                const words = script.isPlain
                    ? text
                    : performer?.by === "marks"
                      ? performer.write(script)
                      : plainWords(text);
                await speak(words, options);
            }),

        synthesizeStream:
            stream &&
            ((text, options) => {
                const script = read(text);
                told(script);

                if (script.isPlain) {
                    return stream(text, options);
                }

                if (performer?.by === "marks") {
                    return stream(performer.write(script), options);
                }

                // The takes are put together before anybody hears them, so this stream has one part.
                const whole = async function* () {
                    yield new Uint8Array((await synthesize(text, options)).audio);
                };
                return { audio: whole(), contentType: "audio/wav" };
            }),
    };
}
