import { describe, expect, it } from "bun:test";
import { silencesOf } from "@genesiscz/utils/audio/pauses";
import { pcm16, readWav, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { elevenLabsCues } from "../providers/elevenlabs/cues";
import { MACOS_CUES } from "../providers/macos-cues";
import { XAI_CUES } from "../providers/xai/cues";
import { ZYPHRA_CUES } from "../providers/zyphra/cues";
import type { AITextToSpeechProvider, TTSOptions, TTSResult } from "../types";
import { cuesOf, withCues } from "./perform";
import type { CuePerformer } from "./types";

const RATE = 16_000;
/** One second of a tone with 0.6 s of silence in its middle and a silent edge on both sides. */
const TAKE = wavOfPcm16(
    pcm16([
        Float32Array.from({ length: 2 * RATE }, (_, at) => {
            const second = at / RATE;
            const speaks = (second > 0.2 && second < 0.7) || (second > 1.3 && second < 1.8);
            return speaks ? 0.5 * Math.sin(at / 11) : 0;
        }),
    ]),
    RATE
);

function engine(cues?: CuePerformer, more: Partial<AITextToSpeechProvider> = {}) {
    const asked: Array<{ text: string; options?: TTSOptions }> = [];
    const fake: AITextToSpeechProvider = {
        type: "openai",
        isAvailable: async () => true,
        supports: () => true,
        synthesize: async (text, options): Promise<TTSResult> => {
            asked.push({ text, options });
            return { audio: TAKE, contentType: "audio/wav" };
        },
        cues,
        ...more,
    };
    return { asked, voice: withCues(fake) };
}

function silences(audio: Buffer): number[] {
    const sound = readWav(audio);
    return sound
        ? silencesOf(sound.samples, sound.rate)
              .map(({ fromSec, toSec }) => Number((toSec - fromSec).toFixed(1)))
              .filter((seconds) => seconds > 0)
        : [];
}

describe("an engine that reads cues", () => {
    it("gets a text without cues word for word, with the same options", async () => {
        const { asked, voice } = engine();
        const options: TTSOptions = { voice: "a", format: "mp3" };
        const { audio, note } = await voice.synthesize("[INFO] 2 * 3 done", options);
        expect(asked).toEqual([{ text: "[INFO] 2 * 3 done", options }]);
        expect(audio).toBe(TAKE);
        expect(note).toBeUndefined();
    });

    it("makes the pauses itself where the engine has no marks", async () => {
        const { asked, voice } = engine();
        const { audio, contentType, note } = await voice.synthesize("One, [pause 2s] two. [pause 1s]", {
            format: "mp3",
        });
        expect(asked.map(({ text, options }) => [text, options?.format])).toEqual([
            ["One,", "wav"],
            ["two.", "wav"],
        ]);
        expect(contentType).toBe("audio/wav");
        // The edges of a take keep 0.03 s each, and the pause stands between them.
        expect(silences(audio)).toEqual([0.6, 2.1, 0.6, 1]);
        expect(note).toBeUndefined();
    });

    it("cuts the long silences of a take, and never a pause that was asked", async () => {
        const { audio } = await engine().voice.synthesize("[tight] One. [pause 2s] Two.");
        expect(silences(audio)).toEqual([0.3, 2.1, 0.3]);
    });

    it("says which cue the voice does not do and which one is none", async () => {
        const { asked, voice } = engine();
        const { note } = await voice.synthesize("[sad] One. [laugh] [sarcastic] *Two*.");
        expect(asked.map(({ text }) => text)).toEqual(["One.", "[sarcastic] Two."]);
        expect(note).toContain("does not do [sad], [laugh] and *stress*");
        expect(note).toContain("[sarcastic] is no cue");
    });

    it("refuses a text that has only cues", async () => {
        await expect(engine().voice.synthesize("[whisper] [pause]")).rejects.toThrow("only cues");

        // An engine with marks of its own would take the money for it.
        const spoken: string[] = [];
        const { asked, voice } = engine(XAI_CUES, { speak: async (text) => void spoken.push(text) });
        await expect(voice.synthesize("[whisper] [pause]")).rejects.toThrow("only cues");
        await expect(voice.speak?.("[whisper] [pause]")).rejects.toThrow("only cues");
        expect([asked, spoken]).toEqual([[], []]);
        await voice.synthesize("[laugh]");
        expect(asked.map(({ text }) => text)).toEqual(["[laugh]"]);
        await expect(engine(MACOS_CUES).voice.synthesize("[laugh]")).rejects.toThrow("only cues");
    });

    it("gives an engine with takes the manner of each one", async () => {
        const manners: unknown[] = [];
        const { voice } = engine({
            by: "takes",
            can: ["whisper"],
            speak: async ({ text, manner }) => {
                manners.push([text, manner.volume?.cue]);
                return { audio: TAKE, contentType: "audio/wav", note: "Listen to it." };
            },
        });
        const { note } = await voice.synthesize("[whisper] One. [normal] Two.");
        expect(manners).toEqual([
            ["One.", "whisper"],
            ["Two.", undefined],
        ]);
        expect(note).toBe("Listen to it.");
        expect(cuesOf(voice)).toEqual(["pause", "tight", "whisper"]);
    });

    it("streams a text with cues as the whole sound, and another one as before", async () => {
        const { voice } = engine(undefined, {
            synthesizeStream: () => ({
                contentType: "audio/mpeg",
                audio: (async function* () {
                    yield new Uint8Array([1]);
                })(),
            }),
        });
        expect(voice.synthesizeStream?.("One.").contentType).toBe("audio/mpeg");
        const cued = voice.synthesizeStream?.("One. [pause] Two.");
        const parts = await Array.fromAsync(cued?.audio ?? []);
        expect(cued?.contentType).toBe("audio/wav");
        expect(readWav(parts[0] ?? new Uint8Array())?.rate).toBe(RATE);
    });

    it("drops the times of its own marks", async () => {
        const at = (word: string, start: number) => ({ word, start, end: start + 0.1 });
        const { voice } = engine(elevenLabsCues("eleven_v4"), {
            synthesize: async () => ({
                audio: TAKE,
                contentType: "audio/wav",
                words: [at("[very", 0), at("sad]", 0), at("One", 1), at("[pause]", 2), at("TWO.", 3)],
            }),
        });
        const { words } = await voice.synthesize("[very sad] One [pause] *two*.", { words: true });
        expect(words).toEqual([at("One", 1), at("two.", 3)]);
    });

    it("never takes a mark for the word that it is named after", async () => {
        const at = (word: string, start: number) => ({ word, start, end: start + 0.1 });
        const timed = async (text: string, words: TTSResult["words"], model = "eleven_v4") => {
            const { voice } = engine(elevenLabsCues(model), {
                synthesize: async () => ({ audio: TAKE, contentType: "audio/wav", words }),
            });
            return (await voice.synthesize(text, { words: true })).words;
        };
        expect(await timed("[sad] sad day", [at("[sad]", 0), at("sad", 1), at("day", 2)])).toEqual([
            at("sad", 1),
            at("day", 2),
        ]);
        const breaks = [at("<break", 0), at('time="0.5s"', 0), at("/>", 0), at("Break", 1), at("[a]", 2)];
        expect(await timed("[pause] Break [a]", breaks, "eleven_multilingual_v2")).toEqual([
            at("Break", 1),
            at("[a]", 2),
        ]);
    });
});

describe("the marks of each engine", () => {
    const TEXT = "[slow, sad] It was *late*. [pause 1s] [normal] [laugh] Go! [very whisper] Now. [sarcastic] Yes.";
    const written = async (cues: CuePerformer) => {
        const { asked, voice } = engine(cues);
        await voice.synthesize(TEXT);
        return asked.map(({ text }) => text).join("|");
    };

    it("writes no pause shorter than ZONOS3-Small reads", async () => {
        const { asked, voice } = engine(ZYPHRA_CUES);
        await voice.synthesize("One. [pause 0.2s] Two.");
        expect(asked.map(({ text }) => text)).toEqual(["One. [pause:0.35] Two."]);
    });

    it("writes them as its documents say", async () => {
        expect(await written(XAI_CUES)).toBe(
            "<slow>It was <emphasis>late</emphasis>.</slow> [long-pause] [laugh] Go! <whisper>Now. [sarcastic] Yes.</whisper>"
        );
        expect(await written(elevenLabsCues("eleven_v4"))).toBe(
            "[slowly] [sad] It was LATE. [long pause] [laughs] [normal] Go! [very whispers] Now. [sarcastic] Yes."
        );
        expect(await written(elevenLabsCues("eleven_multilingual_v2"))).toBe(
            'It was LATE. <break time="1s" /> Go! Now. [sarcastic] Yes.'
        );
        expect(await written(ZYPHRA_CUES)).toBe(
            "[slowly] [sad] It was late. [pause:1] [laughs] [normal] Go! [very whispering] Now. [sarcastic] Yes."
        );
        expect(await written(MACOS_CUES)).toBe(
            "[[rate -45]]It was late.[[rate +45]] [[slnc 1000]] Go! Now. [sarcastic] Yes."
        );
    });
});
