import { ELEVENLABS_SAY_ONLY_USD } from "./elevenlabs";
import { mediaOffers } from "./index";

/** The rows of each provider that the Studio does not offer. A model in no row has no price, which is never "free". */
const OTHER_MODELS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
    elevenlabs: ELEVENLABS_SAY_ONLY_USD,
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
