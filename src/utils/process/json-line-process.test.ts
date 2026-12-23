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

test("a child that never answers the cancel is ended, also when no next request comes", async () => {
    const deaf = `for await (const _ of console) {}`;
    const child = new JsonLineProcess({ command: [process.execPath, "-e", deaf] });
    try {
        const stop = new AbortController();
        const slow = child.request({
            input: { slow: true },
            cancelInput: { cancel: 1 },
            signal: stop.signal,
            timeoutMs: 300,
        });
        stop.abort();
        await expect(slow).rejects.toThrow("Request cancelled");
        expect(await Promise.race([child.ended.then(() => "ended"), Bun.sleep(3000).then(() => "alive")])).toBe(
            "ended"
        );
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

test("a whole line that is too long is refused, also when it arrives with its newline", async () => {
    const talker = `for await (const _ of console) console.log(JSON.stringify("x".repeat(100)));`;
    const child = new JsonLineProcess({ command: [process.execPath, "-e", talker], maxAnswer: 10 });
    try {
        await expect(child.request({ input: {} })).rejects.toThrow("more than 10 characters");
    } finally {
        child.close();
    }
});

test("an abort while the earlier answer is still to come ends the wait at once, and the late answer is dropped", async () => {
    const tardy = `
        for await (const line of console) {
            const request = JSON.parse(line);
            if ("cancel" in request) {
                setTimeout(() => console.log(JSON.stringify({ cancelled: true })), 600);
            } else if (!request.slow) {
                console.log(JSON.stringify({ echo: request.text }));
            }
        }
    `;
    const child = new JsonLineProcess({ command: [process.execPath, "-e", tardy] });
    try {
        const first = new AbortController();
        const slow = child.request({ input: { slow: true }, cancelInput: { cancel: 1 }, signal: first.signal });
        first.abort();
        await expect(slow).rejects.toThrow("Request cancelled");
        const second = new AbortController();
        const waiting = child.request({ input: { text: "two" }, signal: second.signal }).then(
            () => "answered",
            () => "aborted"
        );
        second.abort();
        expect(await Promise.race([waiting, Bun.sleep(200).then(() => "still waiting")])).toBe("aborted");
        expect(await child.request({ input: { text: "three" } })).toEqual({ echo: "three" });
    } finally {
        child.close();
    }
});
