import { mediaOffers } from "./index";

/**
 * Dollars for 1,000 characters of the voice models that `tools say` can name and the Studio does not offer.
 * elevenlabs.io/pricing/api, read 2027-01-01. A model that is not here has no price, which is never "free".
 */
const OTHER_MODELS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
    elevenlabs: {
        eleven_v3: 0.08,
        eleven_multilingual_v2: 0.08,
        eleven_flash_v2_5: 0.04,
        eleven_flash_v2: 0.04,
        eleven_turbo_v2_5: 0.04,
        eleven_turbo_v2: 0.04,
    },
};

/** The list price of a spoken text, or undefined when nobody has read one. */
export function speechListUsd({
    provider,
    model,
    characters,
}: {
    provider: string;
    model: string;
    characters: number;
}): number | undefined {
    const offer = mediaOffers().find(
        (row) => row.kind === "speech" && row.provider === provider && row.model === model
    );
    const listed = offer?.price?.find(({ per }) => per === "1k-chars")?.usd;
    const usd = listed ?? OTHER_MODELS[provider]?.[model];
    return usd === undefined ? undefined : (characters / 1000) * usd;
}
