import { adoOrganizationOf } from "@app/azure-devops/lib/comments";
import type { AzureConfig } from "@app/azure-devops/types";
import { logger } from "@genesiscz/utils/logger";
import { shellWord } from "@genesiscz/utils/shell/quote";

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch (error) {
        logger.debug({ error, value }, "[ado] a URL path segment is not valid percent-encoding; it is used as written");
        return value;
    }
}

/**
 * The project a pasted Azure DevOps URL lives in (percent-decoded), or null for a bare id, a path,
 * or a URL with no project segment (an organization page, `/_apis/…`). Both hosts are read:
 * `dev.azure.com/<org>/<project>/…` and `<org>.visualstudio.com[/DefaultCollection]/<project>/…`.
 */
export function projectOfUrl(input: string): string | null {
    const trimmed = input.trim();

    if (!/^https?:\/\//i.test(trimmed) || !URL.canParse(trimmed)) {
        return null;
    }

    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    const segments = url.pathname.split("/").filter(Boolean).map(safeDecode);
    let rest: string[];

    if (host === "dev.azure.com") {
        rest = segments.slice(1);
    } else if (host.endsWith(".visualstudio.com")) {
        rest = segments;
    } else {
        return null;
    }

    if (rest[0]?.toLowerCase() === "defaultcollection") {
        rest = rest.slice(1);
    }

    const project = rest[0]?.trim();

    if (!project || project.startsWith("_")) {
        return null;
    }

    return project;
}

function sameProject(a: string, b: string): boolean {
    return a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
}

/**
 * The config a command runs with when its input may belong to another project of the same
 * organization: an explicit `--project` wins, then the project in a pasted URL, then the configured
 * project. Another project gets its name in `projectId` too (every project route of the REST API
 * takes a name or an id) and no team, because the configured team belongs to the configured project.
 * A URL of another organization is refused: the configured sign-in and ids are for this one.
 */
export function scopeConfigToProject<T extends AzureConfig>(
    config: T,
    { input, project }: { input?: string; project?: string }
): T {
    if (input) {
        const inputOrg = adoOrganizationOf(input.trim());
        const configuredOrg = adoOrganizationOf(config.org);

        if (inputOrg !== null && configuredOrg !== null && inputOrg !== configuredOrg) {
            throw new Error(
                `The URL is in organization '${inputOrg}', but the configured organization is '${configuredOrg}'`
            );
        }
    }

    const wanted = project?.trim() || (input ? projectOfUrl(input) : null);

    if (!wanted || sameProject(wanted, config.project)) {
        return config;
    }

    logger.debug(`[ado] project '${wanted}' instead of the configured '${config.project}'`);

    return { ...config, project: wanted, projectId: wanted, team: undefined };
}

/** ` --project "<name>"` when the config was scoped away from the configured project, else "". */
export function projectFlagHint(scoped: AzureConfig, configured: AzureConfig): string {
    return sameProject(scoped.project, configured.project) ? "" : ` --project ${shellWord(scoped.project)}`;
}

/**
 * A cache key for something whose answer depends on the project it runs in (a saved query's `@project`): the id
 * alone in the configured project, so its existing cache stays, and `<id>@<project>` in any other project.
 */
export function projectScopedKey(id: string, scoped: AzureConfig, configured: AzureConfig): string {
    return sameProject(scoped.project, configured.project) ? id : `${id}@${encodeURIComponent(scoped.project)}`;
}
