import { MODEL_ROLES } from "@genesiscz/utils/ai/catalog/roles";
import { OPENAI_FAMILY_MODELS } from "@genesiscz/utils/ai/openai/sub-models-static";
import type { AiUse } from "./types";

/** The subscriptions that a question about a text offers, best first, with the model for each. */
export const TEXT_OFFERS: AiUse["offers"] = [
    { provider: "anthropic-sub", model: MODEL_ROLES.anthropic.workIntake, modelTitle: "Claude Sonnet 5.6" },
    { provider: "openai-sub", model: OPENAI_FAMILY_MODELS.astra, modelTitle: "GPT-6.3 Astra" },
    { provider: "grok-sub", model: MODEL_ROLES.xai.default, modelTitle: "Grok" },
];
