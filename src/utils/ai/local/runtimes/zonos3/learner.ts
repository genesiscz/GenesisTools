import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import type { VoiceLearner, VoiceNeeds, VoiceWay } from "../../../voices/types";
import { CODES_FILE, FINGERPRINT_FILE } from "./engine";
import {
    ZONOS3_BUILD_SCRIPT,
    ZONOS3_FILES,
    ZONOS3_MODEL,
    type Zonos3Program,
    type Zonos3Set,
    type Zonos3Store,
    zonos3Store,
} from "./files";
import { checkFingerprint, codeRows } from "./npy";

/** Minutes of every core on a loaded Mac. */
const ENCODE_TIMEOUT_MS = 20 * 60_000;

interface Way extends VoiceWay {
    set: Exclude<Zonos3Set, "speak">;
    program: Zonos3Program;
    models: readonly string[];
    output: string;
    check: (bytes: Uint8Array) => void;
}

/** The first one is taken when none is named, until the owner has heard both. */
const WAYS: readonly Way[] = [
    {
        id: "codes",
        title: "Exact codes of the recording",
        set: "codes",
        program: "zac-encoder-cli",
        models: ZONOS3_FILES.codes.map(({ path }) => path),
        output: CODES_FILE,
        check: (bytes) => void codeRows(bytes),
    },
    {
        id: "fingerprint",
        title: "Voice fingerprint",
        set: "fingerprint",
        program: "spk-encoder-cli",
        models: ZONOS3_FILES.fingerprint.map(({ path }) => path),
        output: FINGERPRINT_FILE,
        check: checkFingerprint,
    },
];

function wayOf(id: string | undefined): Way {
    const way = id === undefined ? WAYS[0] : WAYS.find((known) => known.id === id);

    if (!way) {
        throw new Error(
            `ZONOS3-Mini does not learn in the way "${id}". It has ${WAYS.map((known) => known.id).join(" and ")}.`
        );
    }

    return way;
}

export function createZonos3Learner(store: Zonos3Store = zonos3Store): VoiceLearner {
    const needs = async (id?: string): Promise<VoiceNeeds> => {
        const way = wayOf(id);
        const bytes = store.missingBytes(way.set);
        // The encoder learns a voice and the server speaks with it.
        const blocked = !store.command(way.program) || !store.command("zonos3-server");
        const why = blocked
            ? `ZONOS3-Mini has no program on this Mac yet. It is built with ${ZONOS3_BUILD_SCRIPT}.`
            : bytes > 0
              ? "The files that ZONOS3-Mini learns with are not on this Mac yet."
              : null;
        return { missing: bytes > 0 ? { bytes } : null, costs: "free", ready: why === null, blocked, why };
    };

    return {
        provider: "zonos3",
        title: "ZONOS3-Mini",
        ways: WAYS.map(({ id, title }) => ({ id, title })),
        needs,

        files: {
            load: (way, input) => store.load(wayOf(way).set, input),
            remove: async (way) => store.removeLearningFiles(way === undefined ? undefined : [wayOf(way).set]),
        },

        async learn({ recording, way: id, signal, progress }) {
            const way = wayOf(id);
            const state = await needs(way.id);
            const command = store.command(way.program);

            if (!state.ready || !command) {
                throw new Error(state.why ?? "ZONOS3-Mini is not ready to learn a voice");
            }

            progress?.(null, `Learning the voice (${way.title.toLowerCase()})`);
            const out = join(dirname(recording), way.output);
            const ffmpeg = Bun.which("ffmpeg");
            const result = await boundedCommand({
                command: [
                    ...command,
                    ...way.models.map((model) => store.path(model)),
                    "--audio",
                    recording,
                    out,
                    // The processor gives the same numbers for a fingerprint in 96 s that the GPU gives in 2 s.
                    "--gpu",
                ],
                timeoutMs: ENCODE_TIMEOUT_MS,
                signal,
                environment: { ...env.getProcessEnv(), ...(ffmpeg ? { ZONOS3_FFMPEG: ffmpeg } : {}) },
            });

            if (result.status !== 0) {
                const why = (result.error?.message ?? (result.stderr || result.stdout)).trim().slice(-400);
                throw new Error(
                    `ZONOS3-Mini could not learn this voice (${way.program}, exit ${result.status}): ${why}`
                );
            }

            const bytes = readFileSync(out);
            way.check(bytes);
            return { model: ZONOS3_MODEL, way: way.id, files: [{ name: way.output, bytes }] };
        },
    };
}

export const zonos3Learner = createZonos3Learner();
