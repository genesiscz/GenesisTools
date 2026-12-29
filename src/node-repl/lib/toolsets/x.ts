// lint-rules-ignore: the x toolset lives in its tool; the table loads this module only when a REPL asks for it
import { xApi, xCalls } from "@app/x/lib/api";
import { ReplToolset } from "@genesiscz/utils/repl/toolset";

export class XToolset extends ReplToolset {
    readonly api = xApi;

    async bootstrap(): Promise<Record<string, unknown>> {
        const call = (method: string) => (params: unknown) => xCalls.call(method, params, {});
        return { x: Object.fromEntries(xApi.methods.map(({ name }) => [name, call(name)])) };
    }
}
