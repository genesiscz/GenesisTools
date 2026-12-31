import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { out } from "@genesiscz/utils/logger";
import { tellAboutCues } from "./syntax";

const LONG = "Dneska jsme na streamu zažili něco, co jsem ještě nikdy neviděl. ".repeat(4);
const println = spyOn(out, "println").mockImplementation(() => {});
afterEach(() => println.mockClear());
const said = () => println.mock.calls.flat().join("\n");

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
