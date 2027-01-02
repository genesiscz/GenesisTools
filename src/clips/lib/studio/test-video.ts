import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MediaOffer } from "@genesiscz/utils/ai/catalog/media/types";
import { type MediaOrder, recipeOf, type Wish } from "@genesiscz/utils/ai/media/order";
import { fileRefOf } from "@genesiscz/utils/ai/media/store";
import { testSpeech } from "@genesiscz/utils/audio/test-speech";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { proofOf } from "./check";
import type { OrderDoor } from "./needs";
import { proofKey } from "./proof";
import { SCIENCE } from "./science";
import { giveVerdict } from "./script";
import { readVideo } from "./store";
import type { StudioScene, StudioVideo } from "./types";

/** A door, sentences and voices for tests. No engine speaks, nothing is sent, and nothing costs. */

export const PAGE_ONE =
    "<html><title>How heavy is a cloud?</title><p>A cloud of one cubic kilometer holds water. That is about <b>500,000</b> kilograms or 1.1 million pounds. Clouds float on air because the moist air in clouds is less dense than dry air.</p><p>The air below it is even heavier, so the cloud stays where it is until its drops have grown.</p></html>";
export const PAGE_TWO =
    "<html><title>Training page</title><p>The average cloud droplet has a terminal fall velocity of 1.3 cm per second in still air. In rising air it stays up for a long time.</p><p>From a low cloud it would take more than 10 hours to reach the ground, and that is why a calm cloud seems to hang there.</p></html>";

const RATE = 16_000;

/** A quiet edge, a tone and a quiet edge, as an engine writes a sentence. */
export function toneFile(path: string, seconds: number, pitch = 220): string {
    const samples = Float32Array.from({ length: Math.round((seconds + 0.4) * RATE) }, (_, index) => {
        const at = index / RATE - 0.2;
        return at < 0 || at > seconds ? 0 : 0.3 * Math.sin(2 * Math.PI * pitch * at);
    });
    writeFileSync(path, wavOfPcm16(pcm16([samples]), RATE));
    return path;
}

/** A sound as uneven as a voice, which can be known again after it was changed. */
export function speechFile(path: string, seconds: number, seed = 1): string {
    const quiet = new Float32Array(Math.round(0.2 * RATE));
    const samples = Float32Array.from([...quiet, ...testSpeech(seed, seconds, RATE), ...quiet]);
    writeFileSync(path, wavOfPcm16(pcm16([samples]), RATE));
    return path;
}

export const VOICE_ROW: MediaOffer = {
    provider: "macos",
    model: "system",
    kind: "speech",
    title: "Voice of this Mac",
    shape: {},
    voice: { publish: false, why: "Not for a post." },
    price: [{ per: "1k-chars", usd: 0 }],
    readAt: "2026-12-28",
};

/** Answers a wish with a tone as long as its words need, and remembers what it was asked. */
export function fakeDoor(
    dir: string,
    offers: readonly MediaOffer[] = [VOICE_ROW],
    soundFile = toneFile
): OrderDoor & { asked: Wish[]; list: MediaOrder[] } {
    const asked: Wish[] = [];
    const list: MediaOrder[] = [];
    mkdirSync(dir, { recursive: true });
    return {
        offers,
        asked,
        list,
        orders: () => list,
        costsOf: ({ accountId }) => (accountId === "this-mac" ? "free" : "money"),
        refusal: () => null,
        hasFile: () => true,
        missing: () => null,
        make: async (wish) => {
            asked.push(wish);
            const seconds = 0.5 + wish.ask.prompt.split(" ").length * 0.12;
            const recipe = recipeOf(wish);
            const take = wish.take ?? 1;
            // Another provider is another voice, so its file has other bytes.
            const pitch = 160 + 20 * wish.provider.length;
            const path = soundFile(join(dir, `${recipe}-${take}.wav`), seconds, pitch);
            const order: MediaOrder = {
                ...wish,
                version: 1,
                id: `mo_${list.length + 1}`,
                recipe,
                take,
                state: "ready",
                key: "key",
                keySentAt: null,
                operation: null,
                notBefore: null,
                yesId: null,
                stoppedAt: null,
                uploads: {},
                cost: null,
                why: null,
                file: { ...fileRefOf(path), bytes: 1, mediaType: "audio/wav", seconds: seconds + 0.4 },
                words: null,
                booked: true,
                askedAt: new Date(2026, 0, 1, 0, 0, list.length).toISOString(),
                sentAt: null,
                endedAt: null,
            };
            list.push(order);
            return order;
        },
    };
}

/** A person reads the sentence as it stands now and says yes to it. */
export async function yesTo(videoId: string, scene: string): Promise<StudioVideo> {
    const video = readVideo(videoId);
    const row = video.scenes.find(({ id }) => id === scene);

    if (!row) {
        throw new Error(`The video has no sentence ${scene}`);
    }

    return giveVerdict({ videoId, scene, key: proofKey(proofOf(video, row)), holds: true, by: "person" });
}

export const sentence = (id: string, say: string, more: Partial<StudioScene> = {}): StudioScene => ({
    id,
    say,
    sayAs: null,
    spoken: null,
    claims: [],
    picked: {},
    verdict: null,
    shots: [{ id: "a", fromWord: 0, see: { from: "drawing", drawing: "counter", values: { to: 5, unit: "t" } } }],
    ...more,
});

export const videoWith = (scenes: StudioScene[], more: Partial<StudioVideo> = {}): StudioVideo => ({
    version: 1,
    id: "test",
    revision: 1,
    question: "Why?",
    series: SCIENCE,
    sources: [],
    facts: [],
    found: [],
    music: null,
    built: null,
    accepted: [],
    building: null,
    ...more,
    scenes,
});
