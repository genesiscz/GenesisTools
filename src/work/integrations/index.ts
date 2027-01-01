/** The integrations of this Mac. A new one is a folder beside this file and one row here. */
import { defineIntegrations } from "@genesiscz/utils/work/integrations/define";
import { azureDevopsIntegration } from "./azure-devops";
import { githubIntegration } from "./github";
import { gitlabIntegration } from "./gitlab";
import { imessageIntegration } from "./imessage";
import { mailIntegration } from "./mail";
import { meetingsIntegration } from "./meetings";
import { teamsIntegration } from "./teams";
import { telegramIntegration } from "./telegram";

export const INTEGRATIONS = defineIntegrations({
    meetings: meetingsIntegration(),
    teams: teamsIntegration(),
    mail: mailIntegration(),
    imessage: imessageIntegration(),
    telegram: telegramIntegration(),
    github: githubIntegration(),
    gitlab: gitlabIntegration(),
    "azure-devops": azureDevopsIntegration(),
});
