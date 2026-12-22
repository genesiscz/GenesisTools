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

test("an answer may be longer than one million characters when the caller says so, and a longer one ends the child", async () => {
    const talker = `for await (const line of console) console.log(JSON.stringify("x".repeat(JSON.parse(line).size)));`;
    const command = [process.execPath, "-e", talker];
    const large = new JsonLineProcess({ command, maxAnswer: 3_000_000 });
    const small = new JsonLineProcess({ command });
    try {
        expect(await large.request({ input: { size: 2_000_000 } })).toHaveLength(2_000_000);
        expect(await large.request({ input: { size: 3 } })).toBe("xxx");
        await expect(small.request({ input: { size: 2_000_000 } })).rejects.toThrow("more than 1000000 characters");
    } finally {
        large.close();
        small.close();
    }
});

test("a closed child is known to be gone only when it has ended", async () => {
    const lingers = `for await (const _ of console) {} await Bun.sleep(150);`;
    const child = new JsonLineProcess({ command: [process.execPath, "-e", lingers] });
    let gone = false;
    void child.ended.then(() => {
        gone = true;
    });
    child.close();
    await Bun.sleep(1);
    expect(gone).toBe(false);
    await child.ended;
    expect(gone).toBe(true);
});
