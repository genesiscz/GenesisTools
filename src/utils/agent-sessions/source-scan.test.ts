import { expect, test } from "bun:test";
import {
    appendFileSync,
    existsSync,
    mkdtempSync,
    readdirSync,
    readlinkSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compressBytes } from "@genesiscz/utils/compress/zstd";
import { SafeJSON } from "@genesiscz/utils/json";
import { foldJsonlResumable } from "./jsonl-fold";
import { scanJsonlRecords } from "./source-scan";

function hasOpenDescriptor(path: string): boolean | undefined {
    if (process.platform === "linux") {
        for (const descriptor of readdirSync("/proc/self/fd")) {
            try {
                if (readlinkSync(`/proc/self/fd/${descriptor}`) === path) {
                    return true;
                }
            } catch {
                // File descriptors can close between directory enumeration and readlink.
            }
        }
        return false;
    }
}

/**
 * The descriptor closes a few milliseconds AFTER `reader.cancel()` resolves, on every bun
 * version, so an instant check races the runtime. Measured in Linux containers on the bare
 * `Bun.file().stream().getReader()` primitive, 30 trials per arm: still open the instant
 * cancel resolved in 3/30 and 6/30 on bun 1.3.13 and 1/30 and 0/30 on 1.4.2, closed within
 * 0-6 ms every single time, never left open. Through this file's real path the rate differs
 * by version: this test file, 15 runs per version in the same containers, failed 4/15 on bun
 * 1.4.2 and 0/15 on 1.3.13, which is why it first showed the day CI moved to 1.4.2. That race
 * is what turned these two tests red on CI (runs 35010398967, 35010407288: lines 80 and 99,
 * never the open-while-reading check).
 * A bounded wait keeps the leak detection: a descriptor that is never closed still fails here,
 * one second later.
 */
async function expectDescriptorClosed(path: string): Promise<void> {
    const deadline = Date.now() + 1000;

    while (hasOpenDescriptor(path) === true) {
        if (Date.now() >= deadline) {
            throw new Error(`descriptor for ${path} still open 1000 ms after the scanner released it`);
        }

        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

test("streams strict JSONL values with dense valid positions", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-source-scan-"));
    const path = join(directory, "records.jsonl");
    const unicode = `${"a".repeat(64 * 1024 - 20)}🙂tail`;
    const first = SafeJSON.stringify({ type: "first", unicode }, { strict: true });
    const final = SafeJSON.stringify({ type: "final", value: "EOF 🙂" }, { strict: true });
    writeFileSync(path, `${first}\r\n\r\n{"broken":\r\n"scalar"\n${final}`);
    const issues: Array<{ path: string; message: string }> = [];
    const records = [];
    for await (const record of scanJsonlRecords({
        path,
        onIssue: (entry) => issues.push(entry),
    })) {
        records.push(record);
    }

    expect(records.map((record) => [record.position, record.line, record.original])).toEqual([
        [0, 1, first],
        [1, 4, '"scalar"'],
        [2, 5, final],
    ]);
    expect(records[0]?.value).toEqual({ type: "first", unicode });
    expect(records[1]?.value).toBe("scalar");
    expect(records[2]?.value).toEqual({ type: "final", value: "EOF 🙂" });
    expect(issues).toEqual([{ path, message: "Malformed record at line 3" }]);
    expect(issues[0]?.message).not.toContain('{"broken"');
});

test("distinguishes malformed records from an incomplete final fragment", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-source-scan-partial-"));
    const path = join(directory, "partial.jsonl");
    writeFileSync(path, '{"malformed":\n{"partial":');
    const issues: string[] = [];
    const records = [];
    for await (const record of scanJsonlRecords({
        path,
        onIssue: (entry) => issues.push(entry.message),
    })) {
        records.push(record);
    }

    expect(records).toEqual([]);
    expect(issues).toEqual(["Malformed record at line 1", "Partial final record at line 2"]);
});

test.skipIf(process.platform !== "linux")("consumer early return closes the real source descriptor", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-source-scan-return-"));
    const path = join(directory, "large.jsonl");
    writeFileSync(path, `{"first":true}\n{"large":"${"x".repeat(8 * 1024 * 1024)}"}\n`);
    const iterator = scanJsonlRecords({ path });
    const first = await iterator.next();

    expect(first.value?.value).toEqual({ first: true });
    expect(hasOpenDescriptor(path)).not.toBe(false);

    await iterator.return(undefined);

    await expectDescriptorClosed(path);
    expect((await iterator.next()).done).toBe(true);
});

test.skipIf(process.platform !== "linux")("abort propagates without a source issue or leaked descriptor", async () => {
    const directory = mkdtempSync(join(tmpdir(), "gt-source-scan-abort-"));
    const path = join(directory, "abort.jsonl");
    writeFileSync(path, `{"large":"${"x".repeat(8 * 1024 * 1024)}"}\n`);
    const controller = new AbortController();
    const issues: string[] = [];
    const iterator = scanJsonlRecords({
        path,
        signal: controller.signal,
        onIssue: (entry) => issues.push(entry.message),
    });
    controller.abort();

    await expect(iterator.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(issues).toEqual([]);
    await expectDescriptorClosed(path);
});

async function fullScan(path: string): Promise<{ rows: unknown[]; issues: string[] }> {
    const rows: unknown[] = [];
    const issues: string[] = [];
    for await (const record of scanJsonlRecords({ path, onIssue: (issue) => issues.push(issue.message) })) {
        rows.push(record.value);
    }
    return { rows, issues };
}

function resumedFold(path: string, storePath: string): { rows: unknown[]; issues: string[] } {
    const issues: string[] = [];
    const rows =
        foldJsonlResumable<unknown[]>({
            path,
            storePath,
            parserVersion: "1",
            initial: () => [],
            validState: (state): state is unknown[] => Array.isArray(state),
            copy: (list) => [...list],
            apply: (list, row) => list.push(row),
            onIssue: (message) => issues.push(message),
            resumeMinBytes: 0,
        }) ?? [];
    return { rows, issues };
}

test("a resumed fold sees what a full scan sees after every append: rows, malformed and partial lines", async () => {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-fold-"));
    const path = join(root, "rollout.jsonl");
    const storePath = join(root, "store.json");
    const pieces = [
        '{"n":1}\n{"n":2}\n',
        "\n",
        '{"n":3,"t":"half',
        ' done"}\n{broken\n',
        '{"n":4}\r\n{"n":5}',
        "\n",
        '{"n":6,"text":"žluťoučký"}\n',
    ];
    writeFileSync(path, "");
    for (const piece of pieces) {
        appendFileSync(path, piece);
        expect(resumedFold(path, storePath)).toEqual(await fullScan(path));
    }

    // Rewritten in place, same inode: folded from the start, not from the stored end.
    writeFileSync(path, '{"n":9}\n{"n":10}\n{"n":11}\n{"n":12}\n{"n":13}\n{"n":14}\n{"n":15}\n');
    expect(resumedFold(path, storePath)).toEqual(await fullScan(path));
    expect(resumedFold(join(root, "missing.jsonl"), storePath)).toEqual({ rows: [], issues: ["Source missing"] });
});

test("a fold that read nothing new leaves its store file alone, and a grown file still rewrites it", async () => {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-fold-unchanged-"));
    const path = join(root, "rollout.jsonl");
    const storePath = join(root, "store.json");
    writeFileSync(path, '{"n":1}\n{"n":2}\n');
    resumedFold(path, storePath);
    const written = statSync(storePath);

    expect(resumedFold(path, storePath)).toEqual(await fullScan(path));
    expect(statSync(storePath).ino).toBe(written.ino);
    expect(statSync(storePath).mtimeMs).toBe(written.mtimeMs);

    appendFileSync(path, '{"n":3}\n');
    expect(resumedFold(path, storePath)).toEqual(await fullScan(path));
    expect(statSync(storePath).ino).not.toBe(written.ino);
});

test("a small file resumes in this process without writing the store, and starts over when rewritten", async () => {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-fold-small-"));
    const path = join(root, "rollout.jsonl");
    const storePath = join(root, "store.json");
    let applied = 0;
    const fold = (): { rows: unknown[]; issues: string[] } => {
        const issues: string[] = [];
        const rows =
            foldJsonlResumable<unknown[]>({
                path,
                storePath,
                parserVersion: "1",
                initial: () => [],
                validState: (state): state is unknown[] => Array.isArray(state),
                copy: (list) => [...list],
                apply: (list, row) => {
                    applied++;
                    list.push(row);
                },
                onIssue: (message) => issues.push(message),
            }) ?? [];
        return { rows, issues };
    };

    writeFileSync(path, '{"n":1}\n{bad\n{"n":2}\n');
    expect(fold()).toEqual(await fullScan(path));
    appendFileSync(path, '{"n":3}\n');
    applied = 0;
    expect(fold()).toEqual(await fullScan(path));
    expect(applied).toBe(1);
    expect(existsSync(storePath)).toBe(false);

    writeFileSync(path, '{"n":7}\n{"n":8}\n{"n":9}\n{"n":0}\n');
    applied = 0;
    expect(fold()).toEqual(await fullScan(path));
    expect(applied).toBe(4);
});

/** Folds a one-line file into a store, and changes the file while its first line is applied. */
function foldWhile(change: (path: string) => void) {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-changing-"));
    const path = join(root, "rollout.jsonl");
    const storePath = join(root, "store.json");
    writeFileSync(path, '{"n":1}\n');
    let changed = false;
    const read = () => {
        const issues: string[] = [];
        let applied = 0;
        const rows = foldJsonlResumable<unknown[]>({
            path,
            storePath,
            parserVersion: "1",
            initial: () => [],
            validState: (state): state is unknown[] => Array.isArray(state),
            copy: (list) => [...list],
            resumeMinBytes: 0,
            apply: (list, row) => {
                applied++;
                list.push(row);
                if (!changed) {
                    changed = true;
                    change(path);
                }
            },
            onIssue: (message) => issues.push(message),
        });
        return { rows, issues, applied };
    };
    read();
    return { path, stored: existsSync(storePath), read };
}

test("a file that grows during a fold keeps the lines before it, and the next read adds the new one", async () => {
    const { path, stored, read } = foldWhile((file) => appendFileSync(file, '{"n":2}\n'));
    expect(stored).toBe(true);
    const { applied, ...next } = read();
    expect(next).toEqual(await fullScan(path));
    // A long live session grows during every full read of it: thrown away, the read was paid again by each process.
    expect(applied).toBeLessThanOrEqual(1);
});

test("a file that is rewritten during a fold leaves no persisted snapshot", async () => {
    const { path, stored, read } = foldWhile((file) => writeFileSync(file, '{"n":7}\n{"n":8}\n'));
    expect(stored).toBe(false);
    const { applied, ...next } = read();
    expect(next).toEqual(await fullScan(path));
    expect(applied).toBe(2);
});

test("malformed fold stores and entries are cache misses, never source failures", async () => {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-corrupt-store-"));
    const path = join(root, "rollout.jsonl");
    const storePath = join(root, "store.json");
    writeFileSync(path, '{"n":1}\n{"n":2}\n');
    const expected = await fullScan(path);
    resumedFold(path, storePath);
    const stored = SafeJSON.parse(await Bun.file(storePath).text(), { strict: true }) as {
        files: Record<string, object>;
    };
    const original = stored.files[path];
    let aliasCount = 0;
    const uncachedPath = (): string => {
        const alias = join(root, `uncached-${aliasCount++}.jsonl`);
        symlinkSync(path, alias);
        return alias;
    };
    for (const damaged of [
        null,
        { ...original, issues: {} },
        { ...original, consumed: -1 },
        { ...original, state: null },
    ]) {
        const alias = uncachedPath();
        writeFileSync(storePath, SafeJSON.stringify({ version: 1, files: { [alias]: damaged } }, { strict: true }));
        expect(resumedFold(alias, storePath)).toEqual(expected);
    }
    for (const files of [[], "bad", null]) {
        writeFileSync(storePath, SafeJSON.stringify({ version: 1, files }, { strict: true }));
        expect(resumedFold(uncachedPath(), storePath)).toEqual(expected);
    }
});

test("a .jsonl.zst rollout scans and folds like its plain form, and a second fold is served from the kept fold", async () => {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-zst-"));
    const content = '{"n":1}\n\n{broken\n{"n":2,"text":"žluťoučký"}\r\n{"n":3,"t":"unfinished';
    const plain = join(root, "rollout.jsonl");
    const compressed = join(root, "rollout.jsonl.zst");
    writeFileSync(plain, content);
    writeFileSync(compressed, compressBytes(content));

    const expected = await fullScan(plain);
    expect(expected.rows).toHaveLength(2);
    expect(await fullScan(compressed)).toEqual(expected);

    const storePath = join(root, "store.json");
    expect(resumedFold(compressed, storePath)).toEqual(expected);
    // The second one comes from the kept fold: a compressed rollout never grows.
    expect(resumedFold(compressed, storePath)).toEqual(expected);
});

test("a head fold stops at its bound, and a file that only grew past it parses no new bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-head-"));
    const path = join(root, "transcript.jsonl");
    const storePath = join(root, "head-store.json");
    const ranges: Array<{ from: number; to: number }> = [];
    const head = () =>
        foldJsonlResumable<unknown[]>({
            path,
            storePath,
            parserVersion: "1",
            initial: () => [],
            validState: (state): state is unknown[] => Array.isArray(state),
            copy: (list) => [...list],
            apply: (list, row) => list.push(row),
            onIssue: () => {},
            onFolded: (range) => ranges.push(range),
            maxRecords: 3,
        });

    writeFileSync(path, '{"n":1}\n\n{"n":2}\n');
    expect(head()).toEqual([{ n: 1 }, { n: 2 }]);
    appendFileSync(path, '{"n":3}\n{"n":4}\n');
    expect(head()).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(ranges.at(-1)).toEqual({ from: 17, to: 25 });
    appendFileSync(path, '{"n":5}\n');
    expect(head()).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(ranges.at(-1)).toEqual({ from: 25, to: 25 });
});

test("a fold kept under another parser version, or stored before versions were kept, is folded again from the start", async () => {
    const root = mkdtempSync(join(tmpdir(), "gt-jsonl-fold-version-"));
    const path = join(root, "rollout.jsonl");
    const storePath = join(root, "store.json");
    const ranges: Array<{ from: number; to: number }> = [];
    const fold = (target: string, parserVersion: string, scale: number) =>
        foldJsonlResumable<number[]>({
            path: target,
            storePath,
            parserVersion,
            initial: () => [],
            validState: (state): state is number[] => Array.isArray(state),
            copy: (list) => [...list],
            apply: (list, row) => list.push(Number(row.n) * scale),
            onIssue: () => {},
            onFolded: (range) => ranges.push(range),
            resumeMinBytes: 0,
        });
    writeFileSync(path, '{"n":1}\n{"n":2}\n');

    expect(fold(path, "1", 1)).toEqual([1, 2]);
    expect(fold(path, "1", 1)).toEqual([1, 2]);
    expect(ranges.at(-1)).toEqual({ from: 16, to: 16 });
    // New reader code over an unchanged file: the state is folded again, never the one the old code left.
    expect(fold(path, "2", 10)).toEqual([10, 20]);
    expect(ranges.at(-1)).toEqual({ from: 0, to: 16 });
    expect(fold(path, "2", 10)).toEqual([10, 20]);
    expect(ranges.at(-1)).toEqual({ from: 16, to: 16 });

    const stored = SafeJSON.parse(await Bun.file(storePath).text(), { strict: true }) as {
        files: Record<string, Record<string, unknown>>;
    };
    const entry = stored.files[path] ?? {};
    expect(entry.parserVersion).toBe("2");
    // The same entry as a store written before this field existed: another path to the file, so no fold in memory.
    const alias = join(root, "alias.jsonl");
    symlinkSync(path, alias);
    const unversioned = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "parserVersion"));
    writeFileSync(storePath, SafeJSON.stringify({ version: 1, files: { [alias]: unversioned } }, { strict: true }));
    expect(fold(alias, "2", 10)).toEqual([10, 20]);
    expect(ranges.at(-1)).toEqual({ from: 0, to: 16 });
});
