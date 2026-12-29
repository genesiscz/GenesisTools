// lint-rules-ignore: the x toolset lives in its tool; the table loads this module only when a REPL asks for it
import { xApi, xCalls } from "@app/x/lib/api";
import { ReplToolset } from "@genesiscz/utils/repl/toolset";

export class XToolset extends ReplToolset {
    readonly api = xApi;

    async bootstrap(): Promise<Record<string, unknown>> {
        // The toolset hands an AbortSignal back beside the parameters; the calls take it in their context.
        const call = (method: string) => (params: unknown) => {
            const { signal, ...rest } = Object(params);
            return xCalls.call(method, rest, signal instanceof AbortSignal ? { signal } : {});
        };
        return { x: Object.fromEntries(xApi.methods.map(({ name }) => [name, call(name)])) };
    }
}
