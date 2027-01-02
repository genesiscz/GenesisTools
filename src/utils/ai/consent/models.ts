/** The chat models a question about an AI account offers beside the ones a use recommends, from the model catalog. */
import { catalogKeysFor } from "@genesiscz/utils/ai/catalog/keys";
import { byProvider } from "@genesiscz/utils/ai/catalog/static";
import type { ModelChoice } from "./types";

/**
 * The models of a provider that are current: the ones that carry a family name ("opus", "astra"). A provider whose list
 * names no family offers its newest one. Mythos is only for accounts that Anthropic approved, so it is left out.
 */
export function currentChatModels(provider: string): ModelChoice[] {
    const entries = catalogKeysFor(provider)
        .map(byProvider)
        .find((found) => found.length > 0);
    const chat = (entries ?? []).filter(
        (model) => model.capabilities.has("chat") && !model.flags?.hidden && model.family !== "mythos"
    );
    const families = chat.filter((model) => model.aliases?.length);

    return (families.length ? families : chat.slice(0, 1)).map(({ id, displayName }) => ({
        id,
        title: displayName,
    }));
}
