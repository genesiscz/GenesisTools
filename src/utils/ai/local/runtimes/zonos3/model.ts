import { fileURLToPath } from "node:url";
import type { VoiceModel, VoiceModelPart } from "../../../voices/types";
import { ZONOS3_BUILD_SCRIPT, ZONOS3_MODEL, type Zonos3Set, type Zonos3Store, zonos3Store } from "./files";

/** What a person reads about ZONOS3-Mini before he loads a part of it. Read on its page on 2026-12-31. */

const PARTS: Readonly<Record<Zonos3Set, Omit<VoiceModelPart, "id">>> = {
    speak: {
        title: "Speaks",
        about: "Every voice that it learned speaks with this part.",
        role: "speaks",
    },
    delivery: {
        title: "Follows the cues in a text",
        about: "Whispers, speaks slowly or sounds sad where the text says so. It is loaded by itself at the first cue.",
        role: "speaks",
    },
    "full-sound": {
        title: "Speaks with the full-size sound",
        about: "Turns the voice into sound with a file that is five times larger. The same voices speak with it.",
        role: "choice",
    },
    fingerprint: {
        title: "Learns a voice the quick way",
        about: "Takes the sound of the voice from the recording.",
        role: "learns",
    },
    codes: {
        title: "Learns a voice the exact way",
        about: "Takes the voice as it speaks in the recording.",
        role: "learns",
    },
};
const SETS = Object.keys(PARTS) as Zonos3Set[];

function setOf(id: string): Zonos3Set {
    const set = SETS.find((known) => known === id);

    if (!set) {
        throw new Error(`ZONOS3-Mini has no part "${id}". It has ${SETS.join(", ")}.`);
    }

    return set;
}

export const createZonos3Model = (store: Zonos3Store = zonos3Store): VoiceModel => ({
    id: ZONOS3_MODEL,
    maker: "Zyphra",
    licence: "Apache 2.0",
    parameters: "800 million",
    languages: "43, with Czech, Slovak and English",
    page: "https://huggingface.co/Zyphra/ZONOS3-Mini",
    about: "Learns a voice from one recording and speaks with it. Nothing leaves this Mac.",
    build: {
        script: fileURLToPath(new URL(`../../../../../../${ZONOS3_BUILD_SCRIPT}`, import.meta.url)),
        about: "It is built once on each Mac, in about 9 minutes. That needs git, cmake and Rust.",
    },
    parts: SETS.map((id) => ({ id, ...PARTS[id] })),
    dir: () => store.dir(),
    size: (part) => {
        const set = setOf(part);
        return {
            whole: store.wholeBytes(set),
            here: store.bytesHere(set),
            missing: store.missingBytes(set),
        };
    },
    load: (part, input) => store.load(setOf(part), input),
    remove: async (part) => store.remove(setOf(part)),
});
