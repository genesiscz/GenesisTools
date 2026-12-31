import { speechEngineFor } from "@genesiscz/utils/ai/providers/speech-engines";
import { levenshteinDistance } from "@genesiscz/utils/fuzzy-match";
import { logger } from "@genesiscz/utils/logger";
import { LOCAL_PROVIDERS } from "@genesiscz/utils/macos/SayConfigManager";
import { listLearnedVoices } from "./store";

/** Their list costs nothing. Supertonic speaks in videos only, so `tools say` does not count it. */
const ON_THIS_MAC: ReadonlySet<string> = new Set([...LOCAL_PROVIDERS, "supertonic"]);
/** So many letters are a typing error. More are another name. */
const TYPING_ERROR = 2;

/** macOS takes "Eddy" for "Eddy (English (US))", and the long id of a voice for its name. */
const isNameOf = (wanted: string, name: string) => name === wanted || name.startsWith(`${wanted} (`);
const isLongId = (name: string) => name.startsWith("com.apple.");

/**
 * What is wrong with the name of a voice that somebody typed, or null. The engine of this Mac takes every name in silence
 * and speaks with another voice. A service says it by itself, and its list costs a request, so it is not asked.
 */
export async function typedVoiceProblem({
    provider,
    name,
}: {
    provider: string;
    name: string;
}): Promise<string | null> {
    if (isLongId(name) || !ON_THIS_MAC.has(provider)) {
        return null;
    }

    const listed = await speechEngineFor(provider)
        ?.listVoices?.()
        .catch((error) => logger.debug({ error, provider }, "the voices could not be listed, so no name is checked"));
    const wanted = name.trim().toLowerCase();

    if (
        !listed?.length ||
        listed.some((voice) => [voice.id, voice.name].some((is) => isNameOf(wanted, is.toLowerCase())))
    ) {
        return null;
    }

    const near = [...listLearnedVoices(), ...listed]
        .map((voice) => ({ name: voice.name, away: levenshteinDistance(wanted, voice.name) }))
        .toSorted((a, b) => a.away - b.away)[0];
    return `No voice is named "${name}".${near && near.away <= TYPING_ERROR ? ` Did you mean "${near.name}"?` : ""}`;
}
