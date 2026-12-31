/** Azure DevOps: a work item that is assigned to the owner. */
import type { AdoReads } from "@app/azure-devops/lib/my-work";
import type { AzureConfig } from "@app/azure-devops/types";
import { azureConfigInput, readAzureConfigFile } from "@genesiscz/utils/azure-devops/config-file";
import { workIntegrationUseCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { expandTilde } from "@genesiscz/utils/paths";
import { assignedCursor, assignedPage, findAssigned, noAnswer } from "@genesiscz/utils/work/integrations/assigned";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Blocked, Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { adoItemKind } from "../../triggers/ado-item";

const settingsSchema = z.strictObject({
    /** The config.json that `tools azure-devops configure` wrote. The daemon has no folder of a project to find it in. */
    config: z.string().min(1).optional(),
});

const noConfig = (reason: string): Blocked => ({
    kind: "blocked",
    code: "bad-settings",
    reason,
    fix: {
        command: workIntegrationUseCommand(
            "azure-devops",
            `--settings '{"config":"<project>/.claude/azure/config.json"}'`
        ),
        sentence: "Name the config file that `tools azure-devops configure` wrote.",
    },
});

export function azureDevopsIntegration(reads?: AdoReads): Integration<"azure-devops"> {
    return defineIntegration({
        id: "azure-devops",
        label: "Azure DevOps",
        glyph: "tracker",
        privacy: "work",
        settings: settingsSchema,
        evidence: { item: adoItemKind() },
        reads: {
            everyMinutes: 10,
            scopes: "named",
            cursor: assignedCursor,
            async read({ settings, cursor, from, limit, signal }) {
                if (settings.config === undefined) {
                    return noConfig("Nobody named the Azure DevOps config file.");
                }

                let config: AzureConfig | null;

                try {
                    config = readAzureConfigFile<AzureConfig>(azureConfigInput(expandTilde(settings.config)));
                } catch (error) {
                    return noConfig(error instanceof Error ? error.message : String(error));
                }

                if (config === null) {
                    return noConfig(`There is no config in ${settings.config}.`);
                }

                // The Azure DevOps tool loads on the first read only.
                const [{ adoWork }, { isAuthError }] = await Promise.all([
                    import("@app/azure-devops/lib/my-work"),
                    import("@app/azure-devops/cli.utils"),
                ]);

                try {
                    const since = cursor === null ? from : new Date(cursor.at);
                    const list = await adoWork({ config, reads, since, signal });
                    return await assignedPage({ lists: [list], cursor, limit });
                } catch (error) {
                    if (error instanceof Error && (error.name === "AzAuthError" || isAuthError(error.message))) {
                        return {
                            kind: "blocked",
                            code: "grant-missing",
                            reason: error.message,
                            fix: { command: "az login", sentence: "Sign in to Azure on this Mac." },
                        };
                    }

                    const blocked = noAnswer(error, config.org);

                    if (blocked !== null) {
                        return blocked;
                    }

                    throw error;
                }
            },
            find: (work) => findAssigned(work, { kind: "item", target: work.url, on: "closed", effect: "finish" }),
        },
    });
}
