import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { cueExample, cueRules, cuesFor } from "@genesiscz/utils/ai/cues/guide";
import { readCues } from "@genesiscz/utils/ai/cues/read";
import { out } from "@genesiscz/utils/logger";
import { voicesInList } from "@genesiscz/utils/macos/tts";
import { Command } from "commander";
import { hasNothingToSay, registerSyntaxCommand, tellAboutCues } from "./syntax";

const LONG = "Dneska jsme na streamu zažili něco, co jsem ještě nikdy neviděl. ".repeat(4);
const println = spyOn(out, "println").mockImplementation(() => {});
afterEach(() => println.mockClear());
const said = () => println.mock.calls.flat().join("\n");

describe("the guide of one voice", () => {
    it("shows no rule and no example with a cue that this voice leaves out", () => {
        for (const provider of ["macos", "openai", "zonos3", "xai"]) {
            const can = cuesFor(provider, null).map(({ id }) => id);
            const { cues, strange } = readCues(cueExample(can));
            expect({ provider, left: cues.filter((cue) => !can.includes(cue)), strange }).toEqual({
                provider,
                left: [],
                strange: [],
            });
            expect(cueRules(can).some((rule) => rule.includes("Two stars"))).toBe(can.includes("emphasis"));
        }
    });
});

describe("the page of one voice", () => {
    it("ends with a command that speaks with the same voice", async () => {
        const program = new Command();
        registerSyntaxCommand(program, async () => ({
            name: "eve",
            provider: "xai",
            model: null,
            typed: ["--provider", "xai", "--voice", "eve"],
        }));
        await program.parseAsync(["syntax"], { from: "user" });
        expect(said()).toContain("eve (xai) performs:");
        expect(said()).toEndWith("--output take.wav --provider xai --voice eve");
    });
});

describe("the voices of this Mac", () => {
    it("are all there, also the ones with spaces in their name", () => {
        const lines = [
            "Zuzana              cs_CZ    # Ahoj! Já jsem Zuzana.",
            "Eddy (English (US)) en_US    # Hello! My name is Eddy.",
            "Bad News            en_US    # Hello! My name is Bad News.",
            "Majed               ar_001   # Hello",
            "Zuzana              cs_CZ    # Ahoj! Já jsem Zuzana.",
            "no voice at all",
        ];
        expect(voicesInList(lines).map(({ name, lang }) => `${name}: ${lang}`)).toEqual([
            "Zuzana: cs",
            "Eddy (English (US)): en",
            "Bad News: en",
            "Majed: ar",
        ]);
    });
});

describe("a text without a word", () => {
    it("has nothing to say, and a laugh or a word has", () => {
        expect(["[pause]", "[slow] [pause 2s]", " [whisper] "].map(hasNothingToSay)).toEqual([true, true, true]);
        expect(["Ahoj", "[slow] Ahoj", "[laugh]", "[ahoj]", ""].map(hasNothingToSay)).toEqual(Array(5).fill(false));
    });
});

describe("what stands under a written voice-over", () => {
    it("is what the voice left out", () => {
        tellAboutCues({ text: LONG, note: "This voice does not do [sad].", provider: "zonos3", agent: () => "claude" });
        expect(said()).toBe("[say] This voice does not do [sad].");
    });

    it("tells an agent which cues this voice reads, once the text is long and has none", () => {
        tellAboutCues({ text: LONG, provider: "zonos3", agent: () => "claude" });
        expect(said()).toContain("FOR AGENTS");
        expect(said()).toContain("[whisper]");
        expect(said()).not.toContain("[laugh]");
        expect(said()).toContain("tools say syntax");
    });

    it("is nothing for a person, a message or a text that has cues", () => {
        tellAboutCues({ text: LONG, provider: "zonos3", agent: () => null });
        tellAboutCues({ text: "Build done.", provider: "zonos3", agent: () => "claude" });
        tellAboutCues({ text: `[sad] ${LONG}`, provider: "zonos3", agent: () => "claude" });
        expect(println).not.toHaveBeenCalled();
    });
});
