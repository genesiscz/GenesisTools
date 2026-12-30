import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import type { MediaOffer } from "@genesiscz/utils/ai/catalog/media/types";
import { THIS_MAC } from "@genesiscz/utils/ai/media/make";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { speechEngineFor } from "@genesiscz/utils/ai/providers/speech-engines";
import { z } from "zod";
import { downloadOf, missingModel } from "./voice-model";

/**
 * The voices of this Mac that a video can name, for the menu of the window. The system voices are not here: a post may not
 * use them, and the window reads them itself.
 */
export const studioVoiceSchema = z.object({
    /** What `studio.set` takes. */
    voice: z.object({ accountId: z.string(), provider: z.string(), model: z.string(), name: z.string() }),
    /** For a person: "Woman, Supertonic 3". */
    title: z.string(),
    /** "post": a post may use it. "own": made from a recording. */
    group: z.enum(["post", "own"]),
    /** One plain sentence about a post with it, or null. */
    note: z.string().nullable(),
    /** The model that is not on this Mac yet. */
    missing: z.object({ bytes: z.number(), size: z.string(), model: z.string() }).nullable(),
});
export type StudioVoiceRow = z.infer<typeof studioVoiceSchema>;

/** A row with named voices in the catalogue has them for every Mac. A row without lists what was learned here. */
const groupOf = ({ shape }: MediaOffer): StudioVoiceRow["group"] => (shape.voices ? "post" : "own");

/** "F1" and "M1" are the names of a model, and a person reads who speaks. */
function whoSpeaks(name: string): string {
    const kind = /^([FM])\d+$/.exec(name)?.[1];
    return kind ? (kind === "F" ? "Woman" : "Man") : name;
}

const speaksHere = (offer: MediaOffer, language: string) =>
    offer.kind === "speech" &&
    providerPlugin(offer.provider).kind === "local" &&
    offer.voice?.publish === true &&
    (offer.shape.languages?.includes(language) ?? true);

export async function studioVoices({
    language,
    find = downloadOf,
}: {
    language: string;
    find?: typeof downloadOf;
}): Promise<StudioVoiceRow[]> {
    // "cs-CZ" is "cs" for a row of the catalogue.
    const short = language.split("-")[0];
    const rows = await Promise.all(
        mediaOffers()
            .filter((offer) => speaksHere(offer, short))
            .map(async (offer): Promise<StudioVoiceRow[]> => {
                const listed = (await speechEngineFor(offer.provider)?.listVoices?.()) ?? [];
                const absent = missingModel(offer, find);
                return listed.map(({ id, name }) => ({
                    voice: { accountId: THIS_MAC, provider: offer.provider, model: offer.model, name: id },
                    // A learned voice has the name that the person gave it.
                    title: `${groupOf(offer) === "own" ? name : whoSpeaks(name)}, ${offer.title}`,
                    group: groupOf(offer),
                    note: offer.voice?.sayMadeByAi ? "A post says that the voice is made by AI." : null,
                    missing: absent ? { bytes: absent.bytes, size: absent.size, model: offer.title } : null,
                }));
            })
    );
    return rows.flat();
}
