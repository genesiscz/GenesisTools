/**
 * The part of a connector that belongs to the machine that runs the store: its HTTP API door (an address, and a token
 * kept in the vault). It is not a method of the table, because a method's parameters reach logs and transcripts, and
 * a token must not; the token enters through a deposit (`src/work/doors/deposit.ts`).
 */
import { errorDiagnostic, failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import { secrets } from "@genesiscz/utils/security";
import { setWorkConfigValue, workConfigPath } from "@genesiscz/utils/work/rules/load";
import { CONNECTORS } from "../connectors";

export interface ApiDoorSaved {
    connector: string;
    project: string;
    baseUrl: string;
    /** The vault path of the token. */
    secret: string;
    /** True when this call wrote a token; false when the saved one stays. */
    tokenSaved: boolean;
    /** True when the API is now the way in use. */
    inUse: boolean;
    file: string;
}

/** The vault path of a connector's API token: one for each connector and host, so the projects of one tracker share it. */
export function apiTokenPath(connector: string, baseUrl: string): string {
    return `work/connectors/${connector}/${new URL(baseUrl).host.replaceAll(":", "-")}`;
}

function settingsPath(project: string, connector: string, key: string): string {
    return `projects.${project}.rules.connectors.${connector}.settings.${key}`;
}

/**
 * Saves a connector's API door for one project: the token goes into the vault, and the machine file gets the
 * address with a pointer to the token. Without a token the saved one stays; without a saved one that is refused.
 */
export async function saveApiDoor({
    connector,
    project,
    baseUrl,
    token,
    use = false,
    configPath = workConfigPath(),
}: {
    connector: string;
    project: string;
    baseUrl: string;
    token?: string;
    use?: boolean;
    configPath?: string;
}): Promise<Reply<ApiDoorSaved>> {
    const fail = (code: string, message: string) => failReply("connector api", [errorDiagnostic(code, message)]);

    if (!Object.hasOwn(CONNECTORS, connector)) {
        return fail(
            "NO_CONNECTOR",
            `No connector is named ${connector}. The connectors: ${Object.keys(CONNECTORS).join(", ")}.`
        );
    }

    if (!URL.canParse(baseUrl) || !["http:", "https:"].includes(new URL(baseUrl).protocol)) {
        return fail("BAD_ADDRESS", `The address must be an http or https URL, not ${baseUrl}.`);
    }

    // The machine file is addressed by a dotted path, so a project with a dot in its name has no path there.
    if (project.includes(".")) {
        return fail("BAD_PROJECT", `The project name ${project} has a dot; write its connector section by hand.`);
    }

    const path = apiTokenPath(connector, baseUrl);
    const vault = await secrets();
    const tokenSaved = token !== undefined && token.trim() !== "";

    if (!tokenSaved && !(await vault.has(path))) {
        return fail("NO_TOKEN", `No token was given and the vault has none at ${path}.`);
    }

    const ref = tokenSaved ? await vault.set(path, token.trim()) : { type: "secure" as const, path };
    const writes: [string, unknown][] = [
        [settingsPath(project, connector, "api"), { baseUrl, token: ref }],
        ...(use ? [[settingsPath(project, connector, "transport"), "api"] satisfies [string, unknown]] : []),
    ];

    for (const [key, value] of writes) {
        const result = await setWorkConfigValue({ path: key, value, configPath });

        if (!result.ok) {
            return fail("CONFIG_REFUSED", result.problem);
        }
    }

    return okReply("connector api", {
        connector,
        project,
        baseUrl,
        secret: path,
        tokenSaved,
        inUse: use,
        file: configPath,
    });
}
