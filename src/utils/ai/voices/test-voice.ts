import { writeFileSync } from "node:fs";
import type { ModelLoad } from "@genesiscz/utils/ai/local/artifacts/model-files";
import { createElevenLabsLearner } from "@genesiscz/utils/ai/providers/elevenlabs/learner";
import { RECORDING_RATE } from "@genesiscz/utils/ai/voices/recording";
import type { VoiceLearner } from "@genesiscz/utils/ai/voices/types";
import { testSpeech } from "@genesiscz/utils/audio/test-speech";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";

/** Somebody speaks. It has the form that needs no ffmpeg, because the machine of the CI has none. */
export function recordingFile(path: string, seconds: number): string {
    writeFileSync(path, wavOfPcm16(pcm16([testSpeech(1, seconds, RECORDING_RATE)]), RECORDING_RATE));
    return path;
}

/** The real driver of ElevenLabs with a site that is played here. It writes down each request, and none leaves this Mac. */
export function playedElevenLabs() {
    const asked: string[] = [];
    const answers: Record<string, unknown> = {
        "GET /v1/user/subscription": { can_use_instant_voice_cloning: true, voice_slots_used: 1, voice_limit: 10 },
        "POST /v1/voices/add": { voice_id: "v_new", requires_verification: false },
        "DELETE /v1/voices/v_new": { status: "ok" },
    };
    const learner = createElevenLabsLearner({
        accounts: async () => [
            {
                id: "acc_voice",
                name: "voice",
                provider: "elevenlabs",
                enabled: true,
                billing: { mode: "metered" },
                useEnvApiKey: false,
                credentials: {},
            },
        ],
        site: async () => ({
            fetch: async (path, init) => {
                const request = `${init?.method ?? "GET"} ${path}`;
                asked.push(request);

                if (!(request in answers)) {
                    throw new Error(`The played site has no answer for ${request}`);
                }

                return Response.json(answers[request]);
            },
        }),
        mp3: async () => new Uint8Array([1]),
    });
    return { learner, asked };
}

/**
 * A learner for tests: it loads nothing and runs no program. A real recording is prepared before it gets here, as in the
 * product. `gate` holds the learning until a test lets it go or stops it.
 */
export function fakeLearner({ quick = 45_000_000, exact = 5_600_000_000 } = {}) {
    const state = {
        loaded: new Set<string>(),
        /** The ways that were loaded, in order. */
        loads: [] as string[],
        learned: 0,
        blocked: false,
        gate: null as ((signal: AbortSignal | undefined) => Promise<void>) | null,
        fail: null as string | null,
    };
    const learner: VoiceLearner = {
        provider: "zonos3",
        title: "ZONOS3-Mini",
        ways: [
            { id: "codes", title: "Codes" },
            { id: "fingerprint", title: "Fingerprint" },
        ],
        async needs(way = "codes") {
            const bytes = state.loaded.has(way) ? 0 : way === "codes" ? exact : quick;
            const why = state.blocked ? "Build it with scripts/x.sh" : bytes > 0 ? "Not loaded yet." : null;
            return {
                missing: bytes > 0 ? { bytes } : null,
                costs: "free",
                ready: why === null,
                blocked: state.blocked,
                why,
            };
        },
        files: {
            async load(way = "codes", { onBytes }: ModelLoad = {}) {
                state.loads.push(way);
                onBytes?.(1, 2);
                state.loaded.add(way);
            },
            bytesHere: () => (state.loaded.has("codes") ? exact : 0) + (state.loaded.has("fingerprint") ? quick : 0),
            async remove() {
                state.loaded.clear();
            },
        },
        async learn({ recording, way = "codes", signal }) {
            await state.gate?.(signal);

            if (state.fail) {
                throw new Error(`${state.fail} ${recording}`);
            }

            state.learned++;
            return { model: "zonos3-mini", way, files: [{ name: "embedding.npy", bytes: new Uint8Array([1]) }] };
        },
    };
    return { learner, state };
}
