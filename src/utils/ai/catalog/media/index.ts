import { registerBuiltInPlugins } from "@genesiscz/utils/ai/providers/plugins";
import { allProviderPlugins } from "@genesiscz/utils/ai/providers/registry";
import type { MediaAsk, MediaOffer } from "./types";

/** Every row of every registered provider. No list of providers stands anywhere: a plugin names its own rows. */
export function mediaOffers(): MediaOffer[] {
    registerBuiltInPlugins();
    return allProviderPlugins().flatMap(({ media }) => media?.offers ?? []);
}

export const mediaOffer = (want: {
    provider: string;
    model: string;
    ask: Pick<MediaAsk, "kind">;
}): MediaOffer | undefined =>
    mediaOffers().find(
        ({ provider, model, kind }) => provider === want.provider && model === want.model && kind === want.ask.kind
    );
