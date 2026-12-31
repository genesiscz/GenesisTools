/** The work store behind the messages of the bot: the owner writes, at the surface "telegram". */
import { callWorkDoor } from "@app/work/doors";
import { loadTelegramConfig } from "./config";
import type { ItemsPort } from "./handlers/items";

const at = (project: string) => ({ kind: "surface", project, surface: "telegram" }) as const;

export async function workProjects(): Promise<string[]> {
    const reply = await callWorkDoor("projects", {}, { caller: at("") });

    if (!reply.ok) {
        throw new Error(reply.diagnostics[0]?.message ?? "The work store did not answer.");
    }

    return reply.data as string[];
}

export function itemsPort(): ItemsPort {
    return {
        project: async () => (await loadTelegramConfig())?.items?.project ?? null,
        projects: workProjects,
        async add({ title, body, project, request }) {
            const params = { title, type: "task", ...(body === undefined ? {} : { body }) };
            const reply = await callWorkDoor("add", params, { caller: at(project), request });
            const ref = reply.ok ? (reply.data as { items: { id: string }[] }).items[0]?.id : undefined;
            return ref === undefined
                ? { error: reply.diagnostics[0]?.message ?? "the work store gave no reason" }
                : { ref };
        },
    };
}
