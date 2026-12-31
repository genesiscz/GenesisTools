/** The integrations of this Mac. A new one is a folder beside this file and one row here. */
import { defineIntegrations } from "@genesiscz/utils/work/integrations/define";
import { meetingsIntegration } from "./meetings";

export const INTEGRATIONS = defineIntegrations({
    meetings: meetingsIntegration(),
});
