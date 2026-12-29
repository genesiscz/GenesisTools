import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { execTool, getOutput } from "@genesiscz/utils/e2e/helpers";
import { tmpPath } from "@genesiscz/utils/paths";
import { skip } from "@genesiscz/utils/test/skip";

const EXPORT_DIR = tmpPath("vm-e2e-export");

describe.skipIf(skip.unlessMac)("tools macos voice-memos", () => {
    afterAll(async () => {
        if (existsSync(EXPORT_DIR)) {
            await rm(EXPORT_DIR, { recursive: true, force: true });
        }
    });

    describe("help", () => {
        it("--help exits 0", async () => {
            const r = await execTool(["macos", "voice-memos", "--help"]);
            expect(r.exitCode).toBe(0);
            expect(r.stdout).toContain("Voice Memos");
        });

        it("list --help exits 0", async () => {
            const r = await execTool(["macos", "voice-memos", "list", "--help"]);
            expect(r.exitCode).toBe(0);
        });

        it("transcribe --help exits 0 and shows all options", async () => {
            const r = await execTool(["macos", "voice-memos", "transcribe", "--help"]);
            expect(r.exitCode).toBe(0);
            for (const flag of [
                "--lang",
                "--force",
                "--all",
                "--provider",
                "--local",
                "--model",
                "--format",
                "--output",
                "--clipboard",
            ]) {
                expect(r.stdout).toContain(flag);
            }
        });

        it("export --help exits 0", async () => {
            const r = await execTool(["macos", "voice-memos", "export", "--help"]);
            expect(r.exitCode).toBe(0);
        });

        it("search --help exits 0", async () => {
            const r = await execTool(["macos", "voice-memos", "search", "--help"]);
            expect(r.exitCode).toBe(0);
        });
    });

    describe("list", () => {
        it.skipIf(skip.voiceMemos)("list exits 0 and shows table headers", async () => {
            const r = await execTool(["macos", "voice-memos", "list"]);
            expect(r.exitCode).toBe(0);
            expect(r.stdout).toContain("#");
            expect(r.stdout).toContain("Title");
        });
    });

    describe("search", () => {
        it.skipIf(skip.voiceMemos)("search nonexistent query exits 0", async () => {
            const r = await execTool(["macos", "voice-memos", "search", "nonexistent-query-xyz-e2e"]);
            expect(r.exitCode).toBe(0);
        });
    });

    describe("export", () => {
        // Memo 377 is a real recording on the author's Mac: private data, so it needs its own opt-in.
        it.skipIf(skip.voiceMemos)("export memo 377 to temp dir", async () => {
            const r = await execTool(["macos", "voice-memos", "export", "377", EXPORT_DIR]);
            expect(r.exitCode).toBe(0);
            expect(existsSync(EXPORT_DIR)).toBe(true);
            const files = readdirSync(EXPORT_DIR);
            expect(files.length).toBeGreaterThan(0);
        });
    });

    describe("transcribe", () => {
        it.skipIf(skip.voiceMemos)("transcribe invalid ID exits 1", async () => {
            const r = await execTool(["macos", "voice-memos", "transcribe", "999999", "--provider", "local-hf"]);
            expect(r.exitCode).toBe(1);
            expect(getOutput(r).toLowerCase()).toMatch(/no memo|not found/i);
        });

        it.skipIf(skip.voiceMemos)(
            "transcribe --all exits 0",
            async () => {
                const r = await execTool(
                    ["macos", "voice-memos", "transcribe", "--all", "--provider", "local-hf"],
                    60_000
                );
                expect(r.exitCode).toBe(0);
            },
            60_000
        );
    });

    describe("error handling", () => {
        it.skipIf(skip.voiceMemos)("play invalid ID exits 1", async () => {
            const r = await execTool(["macos", "voice-memos", "play", "999999"]);
            expect(r.exitCode).toBe(1);
        });
    });
});
