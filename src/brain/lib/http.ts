/** `POST /api/brain/call/<method>` with the params as JSON: one call of the method table, as the owner at a page. */
import { SafeJSON } from "@genesiscz/utils/json";
import { type BrainMethodName, brainMethods } from "./api";
import { Brain, type BrainDeps } from "./service";
import { BrainRefusal } from "./types";

const PATH = /^\/api\/brain\/call\/([a-z]+)$/;

/** The host of the page says who may call; a Response is its refusal. */
export type Admit = (request: Request) => Promise<Response | null>;

const isMethod = (name: string): name is BrainMethodName => Object.hasOwn(brainMethods, name);
const answer = (status: number, body: unknown) =>
    new Response(SafeJSON.stringify(body, { strict: true }), {
        status,
        headers: { "content-type": "application/json" },
    });

export function createBrainHttpHandler(admit: Admit, deps: Omit<BrainDeps, "reader"> = {}) {
    return async (request: Request): Promise<Response> => {
        const method = PATH.exec(new URL(request.url).pathname)?.[1] ?? "";

        if (request.method !== "POST" || !isMethod(method)) {
            return answer(404, { error: "No such call." });
        }

        const refused = await admit(request);

        if (refused !== null) {
            return refused;
        }

        try {
            const params: unknown = SafeJSON.parse((await request.text()) || "{}", { strict: true });
            return answer(200, { data: await new Brain({ ...deps, reader: "owner" }).call(method, params) });
        } catch (error) {
            if (error instanceof BrainRefusal) {
                return answer(422, { error: error.message, fix: error.fix });
            }

            throw error;
        }
    };
}
