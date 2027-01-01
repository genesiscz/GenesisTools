/** The work store behind the messages of the bot: the owner writes, at the surface "telegram". */
import { callWorkDoor } from "@app/work/doors";
import { boundStores, LOCAL_STORE, loadStores } from "@app/work/lib/stores";
import { workMethods } from "@genesiscz/utils/work/api";
import { z } from "zod";
import { loadTelegramConfig } from "./config";
import type { ItemsPort } from "./handlers/items";

const at = (project: string) => ({ kind: "surface", project, surface: "telegram" }) as const;

/** What the bot reads of an answer of `add`, whose result the method table does not type. */
const addedSchema = z.object({ items: z.tuple([z.object({ id: z.string() })], z.unknown()) });

/** The projects of this Mac's store, and the ones that `stores.json` binds to a server, as it spells them. */
export async function workProjects(): Promise<string[]> {
    const reply = await callWorkDoor("projects", {}, { caller: at(""), store: LOCAL_STORE });

    if (!reply.ok) {
        throw new Error(reply.diagnostics[0]?.message ?? "The work store did not answer.");
    }

    const loaded = loadStores();
    // A binding decides where an item goes by its exact name, so the bound spelling wins.
    const bound = loaded.kind === "ok" ? [...boundStores(loaded.file).values()].flat() : [];
    const taken = new Set(bound.map((name) => name.toLowerCase()));
    const local = workMethods.projects.result.parse(reply.data).filter((name) => !taken.has(name.toLowerCase()));
    return [...local, ...bound].sort((a, b) => a.localeCompare(b));
}

export function itemsPort(): ItemsPort {
    return {
        project: async () => (await loadTelegramConfig())?.items?.project ?? null,
        projects: workProjects,
        async add({ title, body, project, request }) {
            const params = { title, type: "task", ...(body === undefined ? {} : { body }) };
            const reply = await callWorkDoor("add", params, { caller: at(project), request });
            const added = reply.ok ? addedSchema.safeParse(reply.data) : null;
            return added?.success
                ? { ref: added.data.items[0].id }
                : { error: reply.diagnostics[0]?.message ?? "the work store gave no reason" };
        },
    };
}
