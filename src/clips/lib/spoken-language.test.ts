import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { saveEntry } from "./archive";
import { saveClip } from "./clip";
import { saveFacts } from "./facts";
import { transcriptPathFor } from "./paths";
import { spokenLanguage } from "./spoken-language";
import { factsWith, speech } from "./test-facts";

let folder = "";
let movie = "";
let before: ReturnType<typeof env.testing.snapshot>;

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-language-"));
    mkdirSync(join(folder, "home"));
    before = env.testing.snapshot();
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    movie = join(folder, "streamer-a.mp4");
    writeFileSync(movie, "");
});

afterEach(() => {
    env.testing.restore(before);
    rmSync(folder, { recursive: true, force: true });
});

const url = "https://example.com/streamer-a/1";
const clip = (language: string | null = null) =>
    saveClip({
        version: 1,
        id: "streamer-a-one",
        title: "One",
        streamer: "streamer-a",
        language,
        movie,
        durationSec: 30,
        source: { site: "kick", url, fromSec: 0, toSec: 30, startedAt: null, chat: null },
        candidateId: null,
        createdAt: "2027-01-01T00:00:00.000Z",
    });
const transcript = (data: object) => writeFileSync(transcriptPathFor(movie), SafeJSON.stringify(data));

describe("what a clip is spoken in", () => {
    test("the clip says it, else its transcript does", () => {
        transcript({ language: "sk", segments: [] });
        expect(spokenLanguage(movie, clip("cs"))).toBe("cs");
        expect(spokenLanguage(movie, clip())).toBe("sk");
    });

    test("without a name in the transcript the words and the captions tell", () => {
        saveFacts({ ...factsWith(speech(0, "jsem tady a je to v pořádku")), movie });
        expect(spokenLanguage(movie, clip())).toBe("cs");
        saveFacts({ ...factsWith([]), movie });
        transcript({ segments: [{ text: "this is the part that was said" }] });
        expect(spokenLanguage(movie, clip())).toBe("en");
    });

    test("with no words at all the recording it was cut from tells", () => {
        const one = clip();
        expect(spokenLanguage(movie, one)).toBeNull();
        saveEntry({
            version: 1,
            id: "recording-one",
            streamer: "streamer-a",
            url,
            title: null,
            date: null,
            dateOf: null,
            language: "cs",
            segments: [],
        });
        expect(spokenLanguage(movie, one)).toBe("cs");
    });
});
