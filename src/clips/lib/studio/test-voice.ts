import type { VoiceLearner } from "@genesiscz/utils/ai/voices/types";

/**
 * A learner for tests: it loads nothing and runs no program. A real recording goes through ffmpeg before it gets here, as
 * in the product. `gate` holds the learning until a test lets it go or stops it.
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
            async load(way = "codes") {
                state.loads.push(way);
                state.loaded.add(way);
            },
            async remove() {},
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
