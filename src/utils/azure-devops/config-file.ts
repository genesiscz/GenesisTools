/** The Azure DevOps config file (`.claude/azure/config.json` or the one --config or AZURE_DEVOPS_CONFIG names). */
import { readFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { ConfigPathError, type ConfigPathInput, configPathSourceLabel, resolveConfigPath } from "./config-path";

/** Where the search starts: the --config value when a command has one, AZURE_DEVOPS_CONFIG, then the folder. */
export function azureConfigInput(flag?: string): ConfigPathInput {
    return {
        flag,
        envValue: env.paths.getAzureDevopsConfig(),
        searchFrom: env.paths.getClarityProjectCwd(),
        cwd: process.cwd(),
    };
}

/**
 * The parsed config file the input finds, or null without one. A searched file that does not parse is logged and
 * read as none; a file the flag or the variable names throws a ConfigPathError.
 */
export function readAzureConfigFile<T>(input: ConfigPathInput): T | null {
    const found = resolveConfigPath(input);

    if (!found) {
        return null;
    }

    try {
        return SafeJSON.parse(readFileSync(found.path, "utf-8"));
    } catch (error) {
        if (found.source === "search") {
            // A searched file is optional, so it falls through to "no configuration", but the reason must not vanish.
            logger.warn({ err: error, path: found.path }, "azure-devops: found config cannot be parsed, ignoring it");
            return null;
        }

        const reason = error instanceof Error ? error.message : String(error);

        throw new ConfigPathError(
            `Azure DevOps config cannot be parsed: ${found.path} (from ${configPathSourceLabel(found.source)}): ${reason}`
        );
    }
}
