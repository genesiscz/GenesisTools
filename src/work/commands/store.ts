/**
 * `tools work store`: the work servers this machine joined, and which project's store is which (`stores.json`). The
 * invite code comes from standard input or a hidden prompt, never from a flag, and the device token goes into the vault.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { isInteractive } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { defineFormatter, emit } from "@genesiscz/utils/output/formatter";
import { errorDiagnostic, failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import * as p from "@genesiscz/utils/prompts/p";
import { secrets } from "@genesiscz/utils/security";
import { WorkCallError, WorkOfflineError, workServerClient } from "@genesiscz/utils/work/remote/client";
import type { Command } from "commander";
import { z } from "zod";
import { actorHere } from "../adapters/actor";
import { carriesTokenSafely } from "../connectors/tracker/vitrinka-api";
import {
    LOCAL_STORE,
    loadStores,
    STORE_NAME,
    storesPath,
    storeTokenPath,
    updateStores,
    withStoreNameLock,
} from "../lib/stores";
import { cliDoor } from "./emit";

const log = logger.child({ component: "work:store" });

const redeemedSchema = z.object({
    person: z.object({ handle: z.string() }),
    access: z.string(),
    device: z.string(),
    token: z.string().min(1),
});

export interface JoinedStore {
    name: string;
    url: string;
    person: string;
    access: string;
}

function refuse(verb: string, code: string, message: string): Reply<never> {
    return failReply(verb, [errorDiagnostic(code, message)]);
}

/** A client that sends this machine's device token, for the requests about the device itself. */
function deviceClient(url: string, token: () => Promise<string>) {
    return workServerClient({ base: url, auth: { kind: "bearer", token } });
}

/** Trades a one-time code for a device of this machine, and keeps the server under `name`. */
export async function joinStore(input: { url: string; name: string; code: string }): Promise<Reply<JoinedStore>> {
    const verb = "store join";
    const url = input.url.replace(/\/+$/, "");
    const { name } = input;

    if (!STORE_NAME.test(name) || name === LOCAL_STORE) {
        return refuse(verb, "BAD_NAME", `A store name is letters, digits, "-" and "_", and not "${LOCAL_STORE}".`);
    }

    if (!carriesTokenSafely(url)) {
        return refuse(verb, "BAD_ADDRESS", `The address must be https, or http to this machine; not ${input.url}.`);
    }

    // One join of a name at a time: the second sees the entry of the first, and keeps its invite code.
    return withStoreNameLock(name, () => redeemAndSave({ url, name, code: input.code }));
}

async function redeemAndSave(input: { url: string; name: string; code: string }): Promise<Reply<JoinedStore>> {
    const verb = "store join";
    const { url, name } = input;
    const loaded = loadStores();

    if (loaded.kind === "broken") {
        return refuse(verb, "STORES_BROKEN", `${storesPath()} does not read: ${loaded.reason}`);
    }

    if (Object.hasOwn(loaded.file.stores, name)) {
        return refuse(
            verb,
            "STORE_EXISTS",
            `A store is named ${name} already. Leave it first: ${toolCommand("work store leave", name)}`
        );
    }

    if (input.code.trim() === "") {
        return refuse(verb, "NO_CODE", "No invite code was given.");
    }

    let joined: z.infer<typeof redeemedSchema>;

    try {
        const answer = await workServerClient({ base: url, auth: { kind: "none" } }).auth<unknown>("invite", "redeem", {
            code: input.code.trim(),
            deviceName: hostname().slice(0, 80) || "a machine",
            keep: "token",
        });
        joined = redeemedSchema.parse(answer);
    } catch (error) {
        if (error instanceof WorkCallError) {
            return failReply(verb, error.diagnostics);
        }

        if (error instanceof WorkOfflineError) {
            return refuse(
                verb,
                "STORE_OFFLINE",
                `No answer from ${url}. If the code no longer works, a device was made: remove it there under Account.`
            );
        }

        // The parse error of an answer can quote it, token included; only its kind is logged.
        log.warn({ url, kind: error instanceof Error ? error.name : typeof error }, "work store join: bad answer");
        return refuse(verb, "NOT_A_WORK_SERVER", `${url} did not answer as a work server.`);
    }

    const { token } = joined;
    const tokenPath = storeTokenPath(name, randomUUID());

    try {
        const ref = await (await secrets()).set(tokenPath, token);
        await updateStores((file) => {
            file.stores[name] = {
                url,
                token: ref,
                device: joined.device,
                person: joined.person.handle,
                joinedTs: new Date().toISOString(),
            };
        });
    } catch (error) {
        // A device that this machine cannot keep must not stay live on the server.
        let undone = true;

        try {
            await deviceClient(url, async () => token).leave();
        } catch (leaveError) {
            undone = false;
            log.warn({ err: leaveError }, "work store join: the device stays live");
        }

        try {
            await (await secrets()).delete(tokenPath);
        } catch (vaultError) {
            log.warn({ err: vaultError, store: name }, "work store join: the token stays in the vault");
        }

        const reason = error instanceof Error ? error.message : String(error);
        const outcome = undone
            ? "so the join was undone"
            : "and the server did not end the new device; remove it there under Account";
        return refuse(verb, "NOT_SAVED", `Joined, but this machine could not save it, ${outcome}: ${reason}`);
    }

    return okReply(verb, { name, url, person: joined.person.handle, access: joined.access });
}

export async function useStore(input: {
    name: string;
    project: string;
}): Promise<Reply<{ name: string; project: string }>> {
    const verb = "store use";
    const loaded = loadStores();

    if (loaded.kind === "broken") {
        return refuse(verb, "STORES_BROKEN", `${storesPath()} does not read: ${loaded.reason}`);
    }

    if (input.name !== LOCAL_STORE && !Object.hasOwn(loaded.file.stores, input.name)) {
        return refuse(
            verb,
            "STORE_UNKNOWN",
            `No joined store is named ${input.name}. See ${toolCommand("work store list")}.`
        );
    }

    await updateStores((file) => {
        if (input.name === LOCAL_STORE) {
            delete file.projects[input.project];
            return;
        }

        file.projects[input.project] = { store: input.name };
    });
    return okReply(verb, { name: input.name, project: input.project });
}

export interface ListedStore {
    name: string;
    url: string;
    person: string;
    joinedTs: string;
    projects: string[];
}

/** Reads `stores.json` only: no vault and no server. A binding to a store that is not joined is listed too. */
export function listStores(): Reply<{ stores: ListedStore[]; unbound: { project: string; store: string }[] }> {
    const loaded = loadStores();

    if (loaded.kind === "broken") {
        return refuse("store list", "STORES_BROKEN", `${storesPath()} does not read: ${loaded.reason}`);
    }

    const bindings = Object.entries(loaded.file.projects);
    const stores = Object.entries(loaded.file.stores).map(([name, entry]) => ({
        name,
        url: entry.url,
        person: entry.person,
        joinedTs: entry.joinedTs,
        projects: bindings.filter(([, binding]) => binding.store === name).map(([project]) => project),
    }));
    const unbound = bindings
        .filter(([, binding]) => !Object.hasOwn(loaded.file.stores, binding.store))
        .map(([project, binding]) => ({ project, store: binding.store }));
    return okReply("store list", { stores, unbound });
}

export interface LeftStore {
    name: string;
    /** False: the server did not answer, so the device of this machine stays live there. */
    revoked: boolean;
    /** Projects still bound to the store; their calls are refused until `store use`. */
    projects: string[];
}

/** Ends this machine's device on the server and forgets the store. The bindings stay, so nothing turns local. */
export async function leaveStore(name: string): Promise<Reply<LeftStore>> {
    // Under the name's lock, so a join of the same name cannot lose its new token to this leave.
    return withStoreNameLock(name, () => endAndForget(name));
}

async function endAndForget(name: string): Promise<Reply<LeftStore>> {
    const verb = "store leave";
    const loaded = loadStores();

    if (loaded.kind === "broken") {
        return refuse(verb, "STORES_BROKEN", `${storesPath()} does not read: ${loaded.reason}`);
    }

    const entry = Object.hasOwn(loaded.file.stores, name) ? loaded.file.stores[name] : undefined;

    if (entry === undefined) {
        return refuse(verb, "STORE_UNKNOWN", `No joined store is named ${name}.`);
    }

    const vault = await secrets();
    let revoked = false;

    try {
        const token = await vault.get(entry.token.path);

        if (token !== undefined) {
            await deviceClient(entry.url, async () => token).leave();
            revoked = true;
        }
    } catch (error) {
        log.warn({ err: error, store: name }, "work store leave: the server did not end the device");
    }

    await updateStores((file) => {
        delete file.stores[name];
    });
    await vault.delete(entry.token.path);
    const projects = Object.entries(loaded.file.projects)
        .filter(([, binding]) => binding.store === name)
        .map(([project]) => project);
    return okReply(verb, { name, revoked, projects });
}

const joinedFormatter = defineFormatter<JoinedStore>({
    text: (d) => [
        `joined ${d.name} (${d.url}) as ${d.person}, ${d.access}`,
        `bind a project to it: ${toolCommand("work store use", d.name, "--project", "<name>")}`,
    ],
});

const usedFormatter = defineFormatter<{ name: string; project: string }>({
    text: (d) => [`the project ${d.project} uses the ${d.name === LOCAL_STORE ? "local store" : `store ${d.name}`}`],
});

export const listFormatter = defineFormatter<{ stores: ListedStore[]; unbound: { project: string; store: string }[] }>({
    text: (d) => [
        ...(d.stores.length > 0
            ? []
            : [d.unbound.length === 0 ? "no joined store; every project is local" : "no joined store"]),
        ...d.stores.map((s) => `${s.name}  ${s.url}  as ${s.person}  projects: ${s.projects.join(", ") || "none"}`),
        ...d.unbound.map((u) => `${u.project} is bound to ${u.store}, which is not joined: its calls are refused`),
    ],
});

const leftFormatter = defineFormatter<LeftStore>({
    text: (d) => [
        `left ${d.name}`,
        ...(d.revoked ? [] : ["the server did not end this device; remove it there under Account"]),
        ...d.projects.map(
            (project) =>
                `${project} is still bound to it; make it local: ${toolCommand("work store use", LOCAL_STORE, "--project", project)}`
        ),
    ],
});

async function readCode(): Promise<string> {
    if (!isInteractive()) {
        return (await Bun.stdin.text()).trim();
    }

    const typed = await p.password({ message: "The invite code" });
    return typeof typed === "string" ? typed.trim() : "";
}

export function registerStoreCommand(program: Command): void {
    const store = program
        .command("store")
        .description("The work servers this machine joined, and which project's store is which");

    store
        .command("join")
        .description("Join a work server with an invite code (piped on standard input, or typed at a hidden prompt)")
        .argument("<url>", "the address of the server")
        .requiredOption("--name <name>", "the name this machine gives the store")
        .option("--json", "print the reply object as JSON")
        .action(async (url: string, opts: { name: string; json?: boolean }) => {
            emit(await joinStore({ url, name: opts.name, code: await readCode() }), joinedFormatter, opts, cliDoor);
        });

    store
        .command("use")
        .description(`Bind a project to a joined store, or back to this machine's store ("${LOCAL_STORE}")`)
        .argument("<name>", `a joined store, or ${LOCAL_STORE}`)
        .option("--project <name>", "the project (default: the project here)")
        .option("--json", "print the reply object as JSON")
        .action(async (name: string, opts: { project?: string; json?: boolean }) => {
            const project = opts.project ?? actorHere({ model: false }).project;
            emit(await useStore({ name, project }), usedFormatter, opts, cliDoor);
        });

    store
        .command("list")
        .description("The joined stores and their projects; it changes nothing")
        .option("--json", "print the reply object as JSON")
        .action((opts: { json?: boolean }) => {
            emit(listStores(), listFormatter, opts, cliDoor);
        });

    store
        .command("leave")
        .description("End this machine's device on a server and forget the store")
        .argument("<name>", "a joined store")
        .option("--json", "print the reply object as JSON")
        .action(async (name: string, opts: { json?: boolean }) => {
            emit(await leaveStore(name), leftFormatter, opts, cliDoor);
        });
}
