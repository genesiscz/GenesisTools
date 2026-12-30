import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import type { MediaOffer } from "@genesiscz/utils/ai/catalog/media/types";
import type { MediaFeatures } from "@genesiscz/utils/ai/providers/plugin-types";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { formatBytes } from "@genesiscz/utils/format";
import { clipsVoiceModelCommand } from "@genesiscz/utils/genesis-tools/tools/system";

/** A voice whose model has to be on this Mac first. Nothing loads it without a yes. */

export const offersWithModel = (): MediaOffer[] => mediaOffers().filter(({ voice }) => voice?.downloadBytes);

export type VoiceDownload = NonNullable<MediaFeatures["download"]>;

/** The model of a provider that has to be on this Mac first, when it has one. */
export const downloadOf = (provider: string): VoiceDownload | undefined => providerPlugin(provider).media?.download;

export interface MissingModel {
    bytes: number;
    size: string;
    /** One sentence for a window: it names no command. */
    say: string;
    /** The same for the terminal, with the command that loads it. */
    inTerminal: string;
}

/** The model that is not here yet, or null when nothing has to be loaded. */
export function missingModel(offer: MediaOffer, find: typeof downloadOf = downloadOf): MissingModel | null {
    const bytes = offer.voice?.downloadBytes;
    const download = bytes ? find(offer.provider) : undefined;

    if (!bytes || !download || download.present()) {
        return null;
    }

    const size = formatBytes(bytes);
    const say = `The voice model ${offer.title} is not on this Mac yet. It is ${size}.`;
    return { bytes, size, say, inTerminal: `${say} Load it with: ${clipsVoiceModelCommand()}` };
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
