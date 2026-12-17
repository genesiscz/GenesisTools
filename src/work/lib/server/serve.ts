/**
 * `tools work serve`: one Bun process that runs this home's store for people. It answers `/api/work` with the handler the
 * loopback dashboard runs, behind the people entry and on the server host, and serves the files of a client build with
 * a fallback to `index.html`. With no admin that has a device it prints one code bound to the first admin.
 */
import type { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { envKeyProvider, fileKeyProvider } from "@genesiscz/utils/security/keyring/headless";
import type { WorkDoor } from "@genesiscz/utils/work/door";
import { addPerson, listPeople, PeopleError } from "@genesiscz/utils/work/people/store";
import type { Person } from "@genesiscz/utils/work/people/types";
import { WORK_API_PREFIX } from "@genesiscz/utils/work/remote/routes";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { connectorPort } from "../../connectors";
import { callWorkHere, depositWorkHere } from "../../doors/service";
import type { StoreHost } from "../../hosts";
import { serverHost, WORK_DEVICE_TOKEN_PREFIX, workServerDevicesPath } from "../../hosts/server";
import { publicUrlOf, type WorkServerConfig } from "./config";
import { createWorkHttpHandler } from "./http";
import { IDENTITY_PROVIDER_IDS, IDENTITY_PROVIDERS, type IdentityProvider, type IdentityProviderId } from "./identity";
import type { InviteProvider } from "./identity/invite";
import { peopleEntry } from "./people-entry";

export type { WorkServerConfig } from "./config";

const log = logger.child({ component: "work:serve" });

/** The file of a client build that names its server; a build without one gets the answer of this server. */
const CLIENT_FILE = "/work-client.json";
const FIRST_ADMIN_HANDLES = ["admin", "admin-1", "admin-2", "admin-3"];

export interface WorkServer {
    /** The address people reach the server at (the public address, else the listen address). */
    url: string;
    /** A one-time code bound to the first admin, while no admin has a device; never logged. */
    firstAdminCode: string | null;
    stop(): Promise<void>;
}

export interface WorkServerDeps {
    /** Whether this host can open its vault; read from the environment variable and the opt-in key file when absent. */
    vault?: boolean;
}

/**
 * The vault key of a host comes from the environment variable or the opt-in key file; a server has no keychain and no
 * window to approve one. Reading either never prompts.
 */
function vaultKeyHere(): boolean {
    try {
        return envKeyProvider.getSync?.() !== undefined || fileKeyProvider.getSync?.() !== undefined;
    } catch (error) {
        log.warn({ err: error }, "work serve: the vault key does not read; the host has no vault");
        return false;
    }
}

/** The server host of this store; without a vault key it lacks the capability, so `about` and the gate say so. */
function hostOf(devices: DeviceStore, url: string, vault: boolean): StoreHost {
    const base = serverHost({ devices, url });

    if (vault) {
        return base;
    }

    const has = new Set([...base.facts.has].filter((capability) => capability !== "vault"));
    return {
        ...base,
        facts: { ...base.facts, has },
        ports: (db, loadRules) => ({ ...base.ports(db, loadRules), connectors: connectorPort(db, loadRules, { has }) }),
    };
}

function providerOf<K extends IdentityProviderId>(
    id: K,
    config: WorkServerConfig,
    devices: DeviceStore
): IdentityProvider | null {
    const own: WorkServerConfig["identity"]["providers"][K] = config.identity.providers[id];

    if ("enabled" in own && own.enabled === false) {
        return null;
    }

    return IDENTITY_PROVIDERS[id](own, { devices });
}

function isInvite(provider: IdentityProvider): provider is InviteProvider {
    return provider.id === "invite" && "codeFor" in provider;
}

/** The first admin of the store, added when there is none. */
function firstAdmin(db: Database): Person {
    const admin = listPeople(db).find((person) => person.access === "admin" && person.revokedTs === null);

    if (admin !== undefined) {
        return admin;
    }

    const now = new Date().toISOString();

    for (const handle of FIRST_ADMIN_HANDLES) {
        try {
            const added = addPerson(db, { handle, name: "Owner", access: "admin", now });
            log.info({ person: added.id }, "work serve: the store had no admin; the first admin was added");
            return added;
        } catch (error) {
            if (!(error instanceof PeopleError) || error.code !== "HANDLE_TAKEN") {
                throw error;
            }
        }
    }

    throw new Error(
        `Every first-admin handle (${FIRST_ADMIN_HANDLES.join(", ")}) is taken by a person without access.`
    );
}

/** A code bound to the first admin while no admin has a device; null once one has. */
async function firstAdminCode(
    db: Database,
    devices: DeviceStore,
    invite: InviteProvider | null
): Promise<string | null> {
    const admin = firstAdmin(db);
    const admins = new Set<string>(
        listPeople(db)
            .filter((person) => person.access === "admin" && person.revokedTs === null)
            .map((person) => person.id)
    );
    const signedIn = (await devices.list()).some(
        (device) => device.subject !== undefined && admins.has(device.subject)
    );

    if (signedIn) {
        return null;
    }

    if (invite === null) {
        log.warn("work serve: no admin has a device and the invite provider is off; nobody can join");
        return null;
    }

    log.info({ person: admin.id }, "work serve: a code for the first admin was made");
    return invite.codeFor(admin.id).code;
}

/** A path of the client build, or null when it leaves the folder or names no file. */
function fileIn(dir: string, pathname: string): string | null {
    let decoded: string;

    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return null;
    }

    const path = resolve(dir, `.${decoded}`);

    if (path !== dir && !path.startsWith(`${dir}${sep}`)) {
        return null;
    }

    for (const candidate of [path, resolve(path, "index.html")]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
            return candidate;
        }
    }

    return null;
}

/** The files of a client build: a file, else `index.html` for an address without an extension (a route of the app). */
function staticAnswer(request: Request, url: URL, ask: { dir: string | null; publicUrl: string }): Response {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405 });
    }

    const found = ask.dir === null ? null : fileIn(ask.dir, url.pathname);

    if (found !== null) {
        return new Response(Bun.file(found));
    }

    if (url.pathname === CLIENT_FILE) {
        return new Response(SafeJSON.stringify({ server: ask.publicUrl }, { strict: true }), {
            headers: { "content-type": "application/json", "cache-control": "no-cache" },
        });
    }

    const index = ask.dir === null ? null : fileIn(ask.dir, "/index.html");

    if (index !== null && extname(url.pathname) === "") {
        return new Response(Bun.file(index), { headers: { "cache-control": "no-cache" } });
    }

    return new Response("Not found", { status: 404 });
}

/** Starts the server of this home's store. A test passes port 0 and a temp home. */
export async function startWorkServer(config: WorkServerConfig, deps: WorkServerDeps = {}): Promise<WorkServer> {
    let handle: ((request: Request) => Promise<Response>) | null = null;
    const server = Bun.serve({
        hostname: config.listen.host,
        port: config.listen.port,
        fetch: (request) => (handle === null ? new Response("Starting", { status: 503 }) : handle(request)),
    });
    let db: Database | null = null;

    try {
        const port = server.port ?? config.listen.port;
        const url = publicUrlOf(config, { host: config.listen.host, port });
        const devices = new DeviceStore({ file: workServerDevicesPath(), tokenPrefix: WORK_DEVICE_TOKEN_PREFIX });
        const host = hostOf(devices, url, deps.vault ?? vaultKeyHere());
        const store = openWorkDb();
        db = store;
        const providers = IDENTITY_PROVIDER_IDS.map((id) => providerOf(id, config, devices)).filter(
            (provider) => provider !== null
        );
        const door: WorkDoor = {
            call: (method, params, options) => callWorkHere(method, params, { ...options, host }),
            deposit: (slot, secret, options) => depositWorkHere(slot, secret, { ...options, host }),
        };
        const entry = peopleEntry({
            db: () => store,
            devices,
            providers,
            clientOrigins: config.clientOrigins,
            publicUrl: url,
            trustProxy: config.trustProxy,
        });
        const api = createWorkHttpHandler({ entry, door });
        const client = { dir: config.client.dir === null ? null : resolve(config.client.dir), publicUrl: url };
        const code = await firstAdminCode(store, devices, providers.find(isInvite) ?? null);

        handle = async (request) => {
            const at = new URL(request.url);

            if (at.pathname === WORK_API_PREFIX || at.pathname.startsWith(`${WORK_API_PREFIX}/`)) {
                return (await api(request)) ?? new Response("Not found", { status: 404 });
            }

            return staticAnswer(request, at, client);
        };
        log.info(
            { listen: `${config.listen.host}:${port}`, url, vault: host.facts.has.has("vault"), client: client.dir },
            "work serve: the server listens"
        );

        return {
            url,
            firstAdminCode: code,
            stop: async () => {
                await server.stop(true);
                store.close();
                log.info({ url }, "work serve: the server stopped");
            },
        };
    } catch (error) {
        await server.stop(true);
        db?.close();
        throw error;
    }
}
