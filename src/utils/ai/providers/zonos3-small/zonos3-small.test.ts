import { describe, expect, test } from "bun:test";
import { readWav, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { SafeJSON } from "@genesiscz/utils/json";
import { splitAtSentences } from "@genesiscz/utils/text/sentences";
import { withCues } from "../../cues/perform";
import { Zonos3SmallSpeech } from "./engine";
import { rentedDialect } from "./rented";

const RATE = 1000;
const CODES = [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]];
const sound = (seconds: number) => wavOfPcm16(Buffer.alloc(Math.round(seconds * RATE) * 2, 1), RATE);
const LONG = "The build is done and every test passed on this machine.";

function fakeSite(answers: Array<() => Response>) {
    const asked: Array<{ path: string; body: Record<string, unknown> }> = [];
    let seeds = 0;
    const engine = withCues(
        new Zonos3SmallSpeech(
            {
                fetch: async (path, init) => {
                    asked.push({ path, body: SafeJSON.parse(String(init?.body), { strict: true }) });
                    return (answers.shift() ?? (() => new Response(new Uint8Array(sound(3)))))();
                },
            },
            rentedDialect({ codes: CODES, seed: () => ++seeds }),
            { modelId: "zonos3-small" }
        )
    );
    return { asked, engine };
}

const answer = (seconds: number) => () => new Response(new Uint8Array(sound(seconds)));

describe("ZONOS3-Small on a rented GPU", () => {
    test("sends the codes of the voice and asks for a whole WAV", async () => {
        const { asked, engine } = fakeSite([]);
        const result = await engine.synthesize("Dobrý den.", { voice: "ignored", language: "cs-CZ" });
        expect(asked).toEqual([
            {
                path: "/v1/audio/speech",
                body: {
                    input: "Dobrý den.",
                    ref_audio_codes: CODES,
                    language: "cs",
                    response_format: "wav",
                    stream: false,
                    seed: 1,
                },
            },
        ]);
        expect(readWav(result.audio)?.samples.length).toBe(3 * RATE);
    });

    test("leaves the language to the server when it is not one of three", async () => {
        const { asked, engine } = fakeSite([]);
        await engine.synthesize("Hello.", { language: "auto" });
        expect(asked[0].body.language).toBeUndefined();
    });

    test("offers only the cues that were heard", async () => {
        const { asked, engine } = fakeSite([]);
        const result = await engine.synthesize("[sad] It is done. [pause 1s] [whisper] Go. [laugh] [normal] Bye.");
        expect(asked[0].body.input).toBe("It is done. [pause:1] [whispering] Go. [laughs] [normal] Bye.");
        expect(result.note).toContain("sad");
    });

    test("asks once more with another seed for a sound that is too short", async () => {
        const { asked, engine } = fakeSite([answer(0.5), answer(3)]);
        const result = await engine.synthesize(LONG);
        expect(asked.map((one) => one.body.seed)).toEqual([1, 2]);
        expect(readWav(result.audio)?.samples.length).toBe(3 * RATE);
    });

    test("fails when no whole sound is made", async () => {
        const { asked, engine } = fakeSite([answer(0), answer(0.5)]);
        await expect(engine.synthesize(LONG)).rejects.toThrow("also with another seed");
        expect(asked).toHaveLength(2);
    });

    test("does not send a refused request again, and says why", async () => {
        const { asked, engine } = fakeSite([
            () => new Response('{"error":{"message":"ref_audio_codes.0: too_short"}}', { status: 400 }),
        ]);
        await expect(engine.synthesize("Hi.")).rejects.toThrow("(400: ref_audio_codes.0: too_short)");
        expect(asked).toHaveLength(1);
    });

    test("speaks a long text in parts of at most 1000 characters", async () => {
        const { asked, engine } = fakeSite([]);
        const text = Array.from({ length: 40 }, (_, at) => `This is sentence number ${at} of a long text.`).join(" ");
        const result = await engine.synthesize(text);
        expect(asked.length).toBe(2);
        expect(asked.every((one) => String(one.body.input).length <= 1000)).toBe(true);
        expect(asked.map((one) => one.body.input).join(" ")).toBe(text);
        expect(readWav(result.audio)?.samples.length).toBe(6 * RATE);
    });

    test("cuts a sentence that is longer than the limit at spaces", () => {
        expect(splitAtSentences("one two three four", 9)).toEqual(["one two", "three", "four"]);
    });
});
