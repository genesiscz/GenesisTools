import { afterEach, describe, expect, it, mock } from "bun:test";
import { type AgentsCommandDeps, printAgentsTree } from "./agents";

describe("printAgentsTree", () => {
    afterEach(() => {
        process.exitCode = 0;
    });

    it("refuses --workers without --session also when --agent is given", async () => {
        const tree = mock(async () => {
            throw new Error("not reached");
        });
        const agent = mock(async () => {
            throw new Error("not reached");
        });
        const deps = { tree, agent } as unknown as AgentsCommandDeps;

        await printAgentsTree({ since: 1, limit: 1, workers: true, agent: "someone" }, deps);

        expect(process.exitCode).toBe(1);
        expect(agent).not.toHaveBeenCalled();
        expect(tree).not.toHaveBeenCalled();
    });

    it("refuses --workers with --agent instead of dropping one", async () => {
        const agent = mock(async () => {
            throw new Error("not reached");
        });
        const deps = { agent } as unknown as AgentsCommandDeps;

        await printAgentsTree({ since: 1, limit: 1, session: "s", workers: true, agent: "someone" }, deps);

        expect(process.exitCode).toBe(1);
        expect(agent).not.toHaveBeenCalled();
    });
});
