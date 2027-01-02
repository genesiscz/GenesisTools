import { sayVoiceCopyCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import type { VoiceLearner } from "./types";

const HOW = `A copy of an exact voice is made with "${sayVoiceCopyCommand()}".`;

/** It learns nothing: a copy of an exact voice speaks on a rented GPU. It is here for the names in lists. */
export const rentedLearner: VoiceLearner = {
    provider: "gpu",
    title: "ZONOS3-Small on a rented GPU",
    ways: [{ id: "codes", title: "A copy of an exact voice" }],
    sendsTo: "modal.com",
    learns: false,
    needs: async () => ({ missing: null, costs: "money", ready: false, blocked: true, why: HOW }),
    learn: async () => {
        throw new Error(HOW);
    },
};
