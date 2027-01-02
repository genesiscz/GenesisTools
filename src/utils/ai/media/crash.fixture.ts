/**
 * One process that drives one order, for crash.test.ts: it can be killed or put to sleep while the paid request is on
 * its way. It talks only to the fake service of the test. Run: bun crash.fixture.ts <address> <order> <repeat>
 */
import type { JSONValue } from "@ai-sdk/provider";
import { SafeJSON } from "@genesiscz/utils/json";
import { type DriveDeps, driveOrder, type Made } from "./drive";
import type { Repeat } from "./gate";

const [base = "", id = "", how = "ask", quoteUsd] = process.argv.slice(2);
const REPEATS: Record<string, Repeat> = {
    ask: { how: "ask" },
    search: { how: "search" },
    "same-key": { how: "same-key", hours: 24 },
};

if (!base.startsWith("http://localhost:")) {
    throw new Error("The fixture talks only to a service on this Mac");
}

const read = async (path: string) => SafeJSON.parse(await (await fetch(base + path)).text(), { strict: true });
const made = async (): Promise<Made> => ({
    repeat: REPEATS[how] ?? { how: "ask" },
    ...(quoteUsd ? { quote: { usd: Number(quoteUsd), maxUsd: Number(quoteUsd), credits: null } } : {}),
    async find({ ask }) {
        const jobs: Array<{ id: string; prompt: string }> = await read("/list");
        const mine = jobs.filter((job) => job.prompt === ask.prompt);
        return mine.length === 1 && mine[0] ? { id: mine[0].id } : null;
    },
    bind: async () => ({
        async start({ order: { key, ask } }) {
            let answer: Response;

            try {
                const headers = { "idempotency-key": key };
                answer = await fetch(`${base}/make`, { method: "POST", headers, body: ask.prompt });
            } catch (error) {
                return { is: "unknown", text: String(error) };
            }

            if (answer.status === 429) {
                return {
                    is: "failed",
                    failure: { code: "busy", text: "too many requests", retryAt: new Date().toISOString() },
                };
            }

            const operation: JSONValue = SafeJSON.parse(await answer.text(), { strict: true });
            return { is: "running", operation };
        },
        async check({ operation }) {
            const job = await read(`/job/${SafeJSON.parse(SafeJSON.stringify(operation), { strict: true }).id}`);
            const bytes = new TextEncoder().encode(id);
            return job.done
                ? { is: "landed", piece: { data: { bytes }, mediaType: "video/mp4", seconds: 5, usd: 0.5 } }
                : { is: "running" };
        },
    }),
});
const deps: DriveDeps = { app: "test", signal: new AbortController().signal, checkEveryMs: 30, made };
const order = await driveOrder(id, deps);
process.stdout.write(order?.state ?? "locked");
process.exit(0);
