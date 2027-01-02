import { SafeJSON } from "@genesiscz/utils/json";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";

// Calls each method that needs a person, from a process of its own that says it is an agent. Prints the answers.
const [socket, described] = process.argv.slice(2);
const calls: Array<{ method: string; params: unknown }> = SafeJSON.parse(described, { strict: true });
const client = await RpcSocketClient.connect({ socket, logScope: "clips-test", label: "clips service" });
const answers: Record<string, string> = {};

for (const { method, params } of calls) {
    try {
        await client.call(method, params);
        answers[method] = "accepted";
    } catch (error) {
        answers[method] = error instanceof Error ? error.message : String(error);
    }
}

client.close();
process.stdout.write(SafeJSON.stringify(answers));
