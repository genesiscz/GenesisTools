/** One call of the brain for the actions service: a refusal is a reply, never a throw. */
import type { BrainDoorReply } from "@genesiscz/utils/brain/door";
import type { BrainMethodName } from "./api";
import { Brain, type BrainDeps } from "./service";
import { BrainRefusal, type Reader } from "./types";

export async function callBrain(
    method: BrainMethodName,
    params: unknown,
    reader: Reader,
    deps: Omit<BrainDeps, "reader"> = {}
): Promise<BrainDoorReply> {
    try {
        return { ok: true, data: await new Brain({ ...deps, reader }).call(method, params) };
    } catch (error) {
        if (error instanceof BrainRefusal) {
            return { ok: false, error: error.message, ...(error.fix === null ? {} : { fix: error.fix }) };
        }

        throw error;
    }
}
