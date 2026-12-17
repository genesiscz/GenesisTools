import { afterAll, describe, expect, it, spyOn } from "bun:test";
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCompressionListing } from "@app/du/lib/engine";
import { compressPath } from "@genesiscz/utils/compress/operations";
import { availableTransparentWriter, compressionEntryOf, DITTO_WRITER } from "@genesiscz/utils/compress/transparent";
import { fileFlags } from "@genesiscz/utils/fs/cloud-placeholder";
import { out } from "@genesiscz/utils/logger";
import * as prompts from "@genesiscz/utils/prompts/p";
import { Command } from "commander";
import { runTransparentPaths } from "../lib/transparent";
import { runCat, runVerify } from "./files";
import { registerTransparentCommands } from "./transparent";

const root = mkdtempSync(join(tmpdir(), "compress-cat-test-"));

afterAll(() => {
    rmSync(root, { recursive: true, force: true });
});

describe("tools compress cat", () => {
    it("refuses an output that is the input itself (its path, a hard link, a symlink), and the input keeps its bytes", async () => {
        const source = join(root, "2026-10-10.log");
        const text = "line one\nline two\n";
        writeFileSync(source, text);
        const hard = join(root, "hard.log");
        linkSync(source, hard);
        const soft = join(root, "soft.log");
        symlinkSync(source, soft);

        for (const output of [source, hard, soft]) {
            await expect(runCat(source, { output })).rejects.toThrow("itself");
            expect(readFileSync(source, "utf8")).toBe(text);
        }

        const copy = join(root, "copy.log");
        await runCat(source, { output: copy });
        expect(readFileSync(copy, "utf8")).toBe(text);
    });
});

describe("tools compress verify", () => {
    it("names a list that does not read and a refused list, and says 'does not decode' only for a broken archive", async () => {
        const dir = join(root, "verify");
        const folder = join(dir, "tree");
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "a.txt"), "a\n");
        const { record } = await compressPath({ source: folder, force: true, caller: "test" });
        const outside = join(dir, "outside.list");
        writeFileSync(outside, "../outside.txt\n");
        const broken = join(dir, "broken.zst");
        writeFileSync(broken, "not zstd");
        const errors: string[] = [];
        const printed = spyOn(out, "error").mockImplementation((message: unknown) => {
            errors.push(String(message));
        });
        const exitCode = process.exitCode;

        try {
            runVerify(record.target, { against: folder, filesFrom: join(dir, "missing.list") });
            runVerify(record.target, { against: folder, filesFrom: outside });
            runVerify(broken, {});
        } finally {
            printed.mockRestore();
            process.exitCode = exitCode;
        }

        expect(errors).toEqual([
            expect.stringMatching(/missing\.list: the file list does not read \(ENOENT/),
            `${record.target}: ../outside.txt is not inside ${folder}`,
            expect.stringContaining(`${broken}: does not decode`),
        ]);
    });
});

/** A text file of JSON lines that is `ageDays` days old, big enough for the default size floor. */
function agedJsonl(dir: string, name: string, lines: number, ageDays = 10): string {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(
        path,
        Array.from({ length: lines }, (_, n) => `{"n":${n},"msg":"line ${n} ${"x".repeat(n % 50)}"}`).join("\n")
    );
    const then = (Date.now() - ageDays * 86_400_000) / 1000;
    utimesSync(path, then, then);
    return path;
}

describe.skipIf(process.platform !== "darwin")("tools compress transparent", () => {
    it("rejects a malformed age before plan or apply walks its root", async () => {
        for (const mode of ["plan", "apply"]) {
            const program = new Command("compress");
            registerTransparentCommands(program);
            const args = ["transparent", mode, join(root, "missing-root"), "--older", "3 dyas", "--json"];
            await expect(program.parseAsync(args, { from: "user" })).rejects.toThrow("Invalid duration");
        }
    });

    describe("a single file path", () => {
        const UF_COMPRESSED = 0x20;
        const filters = ["--ext", "jsonl", "--older", "3d", "--min-kb", "64"];

        async function result(args: string[]): Promise<unknown> {
            const program = new Command("compress");
            registerTransparentCommands(program);
            const printed = spyOn(out, "result").mockImplementation(() => {});
            const exitCode = process.exitCode;
            try {
                await program.parseAsync(["transparent", ...args, "--json"], { from: "user" });
                return printed.mock.calls[0]?.[0];
            } finally {
                printed.mockRestore();
                process.exitCode = exitCode;
            }
        }

        it("is planned like a file found in a folder: the same filters leave a young or other file out", async () => {
            const folder = join(root, "single-plan");
            const file = agedJsonl(folder, "session.jsonl", 8000);
            const young = agedJsonl(folder, "young.jsonl", 8000, 0);
            const other = agedJsonl(folder, "notes.txt", 8000);

            expect(await result(["plan", file, ...filters])).toMatchObject({
                files: 1,
                candidates: [{ path: file }],
                skips: { young: 0, small: 0, "other-type": 0 },
            });
            expect(await result(["plan", young, ...filters])).toMatchObject({ files: 0, skips: { young: 1 } });
            expect(await result(["plan", other, ...filters])).toMatchObject({
                files: 0,
                skips: { "other-type": 1 },
            });
        });

        it("is compressed in place by apply, and the leftovers of a killed run beside it are recovered", async () => {
            const folder = join(root, "single-apply");
            const file = agedJsonl(folder, "session.jsonl", 8000);
            const bytes = readFileSync(file);
            const remnant = join(folder, ".cold-2000000-session.jsonl");
            writeFileSync(remnant, "half written");
            const sibling = join(folder, ".cold-2000000-other.jsonl");
            writeFileSync(sibling, "belongs to another file");

            expect(await result(["apply", file, "--on-battery", ...filters])).toMatchObject({
                files: 1,
                failed: false,
                recovery: [{ path: remnant, status: "dropped" }],
            });
            expect(readFileSync(file)).toEqual(bytes);
            expect((fileFlags(file) ?? 0) & UF_COMPRESSED).toBe(UF_COMPRESSED);
            expect(existsSync(remnant)).toBe(false);
            expect(existsSync(sibling)).toBe(true);
        });

        it("recovers the leftovers beside the mirror counterpart of a single file too", async () => {
            const from = join(root, "mirror-from");
            const to = join(root, "mirror-to");
            const file = agedJsonl(from, "session.jsonl", 8000);
            mkdirSync(to, { recursive: true });
            const remnant = join(to, ".cold-2000000-session.jsonl");
            writeFileSync(remnant, "half written");

            expect(
                await result(["apply", file, "--on-battery", "--mirror", `${from}=${to}`, ...filters])
            ).toMatchObject({ failed: false, recovery: [{ path: remnant, status: "dropped" }] });
            expect(existsSync(remnant)).toBe(false);
        });

        it("reads the record that the folder walk lists for the same file: flags, clone id and times", async () => {
            const folder = join(root, "single-entry");
            const plain = agedJsonl(folder, "plain.jsonl", 8000);
            expect(
                Bun.spawnSync(["/bin/cp", "-c", "-p", plain, join(folder, "clone.jsonl")], { env: process.env })
                    .exitCode
            ).toBe(0);
            const packed = join(folder, "packed.jsonl");
            expect((await DITTO_WRITER.write({ source: plain, target: packed })).code).toBe(0);
            const listing = await listCompressionListing(folder, { minBytes: 1 });

            expect(listing.entries).toHaveLength(3);
            expect(listing.entries.some((entry) => entry.flags === 0x20)).toBe(true);
            for (const entry of listing.entries) {
                expect(compressionEntryOf(entry.path)).toEqual(entry);
            }
        });

        it("names a path that does not exist instead of the walker's exit code", async () => {
            const missing = join(root, "nope.jsonl");
            const program = new Command("compress");
            registerTransparentCommands(program);
            await expect(
                program.parseAsync(["transparent", "plan", missing, "--json"], { from: "user" })
            ).rejects.toThrow(`Path not found: ${missing}`);
        });

        it("is refused when it is a symbolic link to a folder, so the walker never rewrites the link's target", async () => {
            const folder = join(root, "folder-link");
            agedJsonl(join(folder, "real"), "session.jsonl", 8000);
            const link = join(folder, "link");
            symlinkSync(join(folder, "real"), link);
            const program = new Command("compress");
            registerTransparentCommands(program);
            await expect(program.parseAsync(["transparent", "plan", link, "--json"], { from: "user" })).rejects.toThrow(
                `Not a folder or a regular file: ${link}`
            );
        });

        it("is refused when it is a symbolic link, which no transparent run rewrites", async () => {
            const folder = join(root, "single-link");
            const target = agedJsonl(folder, "real.jsonl", 8000);
            const link = join(folder, "link.jsonl");
            symlinkSync(target, link);
            const program = new Command("compress");
            registerTransparentCommands(program);
            await expect(program.parseAsync(["transparent", "plan", link, "--json"], { from: "user" })).rejects.toThrow(
                `Not a folder or a regular file: ${link}`
            );
        });
    });

    describe("the budget of apply", () => {
        const options = { root: [], mirror: [], ext: "jsonl", older: "3d", minKb: "64", onBattery: true };

        it("is offered by apply only", () => {
            const program = new Command("compress");
            registerTransparentCommands(program);
            const [transparent] = program.commands;
            const longs = (name: string) =>
                transparent?.commands.find((command) => command.name() === name)?.options.map((option) => option.long);

            expect(longs("apply")).toEqual(expect.arrayContaining(["--max-load", "--max-gb"]));
            expect(longs("plan")).not.toContain("--max-load");
            expect(longs("plan")).not.toContain("--max-gb");
        });

        it("rejects a load or a size that is not a positive number before it walks anything", async () => {
            for (const [flag, value] of [
                ["--max-load", "abc"],
                ["--max-load", "0"],
                ["--max-gb", "0"],
                ["--max-gb", "-1"],
            ]) {
                const program = new Command("compress");
                registerTransparentCommands(program);
                const args = ["transparent", "apply", join(root, "missing-root"), flag, value, "--json"];
                await expect(program.parseAsync(args, { from: "user" })).rejects.toThrow(
                    `${flag} must be a positive number`
                );
            }
        });

        it("does nothing while the 1-minute load average is above --max-load, and says so", async () => {
            const file = agedJsonl(join(root, "load-gate"), "session.jsonl", 8000);
            const ino = statSync(file).ino;
            const gated = await runTransparentPaths({
                paths: [file],
                options: { ...options, maxLoad: "4" },
                apply: true,
                writer: availableTransparentWriter(),
                readLoad: () => 12,
            });

            expect(gated).toMatchObject({
                files: 0,
                failed: false,
                deferred: { files: 0, bytes: 0 },
                budget: { maxLoad: 4, load: 12, skippedLoad: true },
            });
            expect(statSync(file).ino).toBe(ino);
            expect(fileFlags(file) ?? 0).toBe(0);
        });

        it("stops after --max-gb of input, biggest files first, and reports what waits for the next run", async () => {
            const folder = join(root, "max-gb");
            const big = agedJsonl(folder, "big.jsonl", 8000);
            const small = agedJsonl(folder, "small.jsonl", 3000);
            const smallBytes = statSync(small).blocks * 512;
            const smallIno = statSync(small).ino;
            const done = await runTransparentPaths({
                paths: [folder],
                options: { ...options, maxLoad: "4", maxGb: "0.0001" },
                apply: true,
                writer: availableTransparentWriter(),
                readLoad: () => 1,
            });

            expect(done).toMatchObject({
                files: 1,
                failed: false,
                deferred: { files: 1, bytes: smallBytes },
                budget: { maxLoad: 4, load: 1, skippedLoad: false, maxInputBytes: Math.floor(0.0001 * 1024 ** 3) },
            });
            expect((fileFlags(big) ?? 0) & 0x20).toBe(0x20);
            expect(statSync(small).ino).toBe(smallIno);
            expect(fileFlags(small) ?? 0).toBe(0);
        });
    });

    it("opens the picker for a bare algorithm in an interactive terminal", async () => {
        const realIsTty = process.stdin.isTTY;
        const select = spyOn(prompts, "select").mockResolvedValue("lzvn");
        const printed = spyOn(out, "result").mockImplementation(() => {});
        const program = new Command("compress");
        registerTransparentCommands(program);
        expect(program.commands[0]?.commands.map((command) => command.name())).toEqual(["plan", "apply"]);
        const folder = join(root, "algorithm-picker");
        mkdirSync(folder);
        Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true, writable: true });
        try {
            await program.parseAsync(["transparent", "plan", folder, "--algorithm", "--json"], { from: "user" });
            expect(select).toHaveBeenCalledTimes(1);
            expect(select.mock.calls[0][0].options.map((option) => option.value)).toEqual(["zlib", "lzvn", "lzfse"]);
            expect(process.exitCode ?? 0).toBe(0);
        } finally {
            select.mockRestore();
            printed.mockRestore();
            process.exitCode = 0;
            Object.defineProperty(process.stdin, "isTTY", { value: realIsTty, configurable: true, writable: true });
        }
    });
});
