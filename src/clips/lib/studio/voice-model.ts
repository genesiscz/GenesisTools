import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import type { MediaOffer } from "@genesiscz/utils/ai/catalog/media/types";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { formatBytes } from "@genesiscz/utils/format";
import { clipsVoiceModelCommand } from "@genesiscz/utils/genesis-tools/tools/system";

/** A voice whose model has to be on this Mac first. Nothing loads it without a yes. */

export const offersWithModel = (): MediaOffer[] => mediaOffers().filter(({ voice }) => voice?.downloadBytes);

/** How large the model is that is not here yet, or null when nothing has to be loaded. */
export function missingModel(offer: MediaOffer): { size: string; say: string } | null {
    const bytes = offer.voice?.downloadBytes;
    const download = bytes ? providerPlugin(offer.provider).media?.download : undefined;

    if (!bytes || !download || download.present()) {
        return null;
    }

    const size = formatBytes(bytes);
    return {
        size,
        say: `The voice model ${offer.title} is not on this Mac yet. It is ${size}. Load it with: ${clipsVoiceModelCommand()}`,
    };
}

/**
 * Who says yes to a download. An agent and a program need the flag, which an agent gives only after the person said yes.
 */
export function downloadAnswer({ yes, isAgent, isTty }: { yes: boolean; isAgent: boolean; isTty: boolean }) {
    if (yes) {
        return "load" as const;
    }

    return isAgent || !isTty ? ("refuse" as const) : ("ask" as const);
}
