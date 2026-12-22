import { expect, test } from "bun:test";
import { JsonLineProcess } from "./json-line-process";

const worker = `
    let slow;
    for await (const line of console) {
        const request = JSON.parse(line);
        if ("cancel" in request) {
            clearTimeout(slow);
            console.log(JSON.stringify({ cancelled: request.cancel }));
        } else if (request.slow) {
            slow = setTimeout(() => console.log(JSON.stringify({ late: true })), 60000);
        } else {
            console.log(JSON.stringify({ echo: request.text }));
        }
    }
`;

test("a cancelled request with a cancel line keeps the child, and its late answer never reaches the next request", async () => {
    const child = new JsonLineProcess({ command: [process.execPath, "-e", worker] });
    try {
        expect(await child.request({ input: { text: "one" } })).toEqual({ echo: "one" });
        const pid = child.pid;
        const stop = new AbortController();
        const slow = child.request({ input: { slow: true }, cancelInput: { cancel: 1 }, signal: stop.signal });
        stop.abort();
        await expect(slow).rejects.toThrow("Request cancelled");
        expect(await child.request({ input: { text: "two" } })).toEqual({ echo: "two" });
        expect(child.pid).toBe(pid);

        const end = new AbortController();
        const uncertain = child.request({ input: { slow: true }, signal: end.signal });
        end.abort();
        await expect(uncertain).rejects.toThrow("unknown outcome");
        await expect(child.request({ input: { text: "three" } })).rejects.toThrow("closed transport");
    } finally {
        child.close();
    }
});
