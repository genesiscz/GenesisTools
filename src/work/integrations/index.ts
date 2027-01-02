/** The integrations of this Mac. A new one is a folder beside this file and one row here. */
import { defineIntegrations } from "@genesiscz/utils/work/integrations/define";
import { azureDevopsIntegration } from "./azure-devops";
import { githubIntegration } from "./github";
import { gitlabIntegration } from "./gitlab";
import { mailIntegration } from "./mail";
import { meetingsIntegration } from "./meetings";
import { teamsIntegration } from "./teams";

export const INTEGRATIONS = defineIntegrations({
    meetings: meetingsIntegration(),
    teams: teamsIntegration(),
    mail: mailIntegration(),
    github: githubIntegration(),
    gitlab: gitlabIntegration(),
    "azure-devops": azureDevopsIntegration(),
});
