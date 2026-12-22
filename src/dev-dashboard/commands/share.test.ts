import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    unlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDevDashboardStorage, resetDevDashboardStorage } from "@app/dev-dashboard/lib/storage";
import { env } from "@genesiscz/utils/env";
import { listPublications, savePublication, updateShareConfig } from "@genesiscz/utils/genesis-tools/publish/store";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { makeTestBackend } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { getBackend, setBackend } from "@genesiscz/utils/prompts/p/backend";
import type { PublishTarget } from "@genesiscz/utils/publish/targets";
import { stripAnsi } from "@genesiscz/utils/string";
import { buildReceiptsPath } from "../lib/share/build-receipts";
import * as snapshot from "../lib/share/snapshot";
import { syncShares } from "../lib/share/targets";
import { vaultShareSource } from "../lib/share/vault-source";
import { resolveShareTargetFlags, runShare, runShareSync } from "./share";

let dir: string;
let previousHome: string | undefined;
let priorExit: typeof process.exitCode;
const targets: PublishTarget[] = ["desk", "backup"].map((name) => ({
    name,
    publicBase: "https://live.example.com",
    transport: { kind: "mac-live", mounts: { md: "/share" } },
}));

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "share-sync-"));
    previousHome = env.get("GENESIS_TOOLS_HOME");
    priorExit = process.exitCode;
    process.exitCode = 0;
    env.testing.set("GENESIS_TOOLS_HOME", dir);
    resetDevDashboardStorage();
    const vault = join(dir, "vault");
    mkdirSync(vault);
    const publishedNotes = ["Alpha", "Beta"].map((title) => {
        const vaultPath = `${title}.md`;
        writeFileSync(join(vault, vaultPath), `# ${title}\n`);
        return { slug: title, vaultPath, publishedAt: "2026-01-01T00:00:00.000Z" };
    });
    await getDevDashboardStorage().setConfig({ obsidianVault: vault, publishedNotes });
    await updateShareConfig((config) => ({ ...config, targets }));
});

afterEach(() => {
    if (previousHome === undefined) {
        env.testing.unset("GENESIS_TOOLS_HOME");
    } else {
        env.testing.set("GENESIS_TOOLS_HOME", previousHome);
    }

    resetDevDashboardStorage();
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = priorExit;
});

test("share sync --all sends a never-sent note to the configured default", async () => {
    await updateShareConfig((config) => ({ ...config, defaults: { target: "desk" } }));
    await runShareSync([], { all: true, targets: [], prune: false });
    expect((await listPublications("md")).map(({ syncs }) => Object.keys(syncs))).toEqual([["desk"], ["desk"]]);
    expect(process.exitCode).toBe(0);
});

test("share sync prints each note's state, its file on this Mac and its link", async () => {
    await updateShareConfig((config) => ({ ...config, defaults: { target: "desk" } }));
    const status = spyOn(out, "printlnErr");
    const links = spyOn(out, "println");
    const printed = () => status.mock.calls.flat().map((line) => stripAnsi(String(line)));
    const alpha = join(dir, "vault", "Alpha.md");
    const beta = join(dir, "vault", "Beta.md");
    const line = (state: string, path: string) => `${state.padEnd(10)} ${path}`;
    try {
        await runShareSync([], { all: true, targets: [], prune: false });
        expect(printed()).toEqual([line("new", alpha), line("new", beta), "2 notes: 2 new"]);
        // A touch alone is the same version; a changed text is another one.
        const touched = new Date(statSync(beta).mtimeMs + 60_000);
        utimesSync(beta, touched, touched);
        writeFileSync(alpha, "# Alpha\n\nEdited.\n");
        status.mockClear();
        links.mockClear();
        await runShareSync([], { all: true, targets: [], prune: false });
        expect(printed()).toEqual([line("updated", alpha), line("unchanged", beta), "2 notes: 1 updated, 1 unchanged"]);
        expect(links.mock.calls.flat()).toEqual([
            "https://live.example.com/share/Alpha",
            "https://live.example.com/share/Beta",
        ]);
    } finally {
        status.mockRestore();
        links.mockRestore();
    }
});

test("a changed picture makes the note updated, and share sync --changed sends it, while the note file keeps its time", async () => {
    await updateShareConfig((config) => ({ ...config, defaults: { target: "desk" } }));
    const vault = join(dir, "vault");
    const alpha = join(vault, "Alpha.md");
    writeFileSync(join(vault, "pic.png"), "first picture");
    writeFileSync(alpha, "# Alpha\n\n![[pic.png]]\n");
    const kept = statSync(alpha).mtime;
    const first = await syncShares({ all: true, slugs: [], targetNames: [] });
    expect(first.map(({ outcomes }) => outcomes)).toMatchObject([[{ change: "first" }], [{ change: "first" }]]);

    expect(await syncShares({ all: true, slugs: [], targetNames: [], changedOnly: true })).toEqual([]);

    writeFileSync(join(vault, "pic.png"), "second picture");
    utimesSync(alpha, kept, kept);
    const changed = await syncShares({ all: true, slugs: [], targetNames: [], changedOnly: true });
    expect(changed.map(({ note, outcomes }) => [note.slug, outcomes])).toMatchObject([
        ["Alpha", [{ target: "desk", change: "updated" }]],
    ]);
    const [publication] = (await listPublications("md")).filter(({ id }) => id === "Alpha");
    expect(publication?.syncs.desk?.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
});

test("a pass over notes whose inputs did not change builds no snapshot, and every input that changes one builds and sends it", async () => {
    await updateShareConfig((config) => ({ ...config, defaults: { target: "desk" } }));
    const vault = join(dir, "vault");
    const put = (path: string, text: string) => {
        mkdirSync(join(vault, path, ".."), { recursive: true });
        writeFileSync(join(vault, path), text);
    };
    put(".obsidian/app.json", '{"attachmentFolderPath":"media"}');
    put("deep/er/found.png", "found by its name");
    put("media/attached.png", "in the attachment folder");
    put("other/attached.png", "in another folder");
    put("notes/Linked.md", "![[inner.png]]\n");
    put("notes/inner.png", "the linked note's picture");
    put("Alpha.md", "# Alpha\n\n![[found.png]] ![[attached.png]] ![[later.png]] [[notes/Linked]]\n");
    const build = spyOn(snapshot, "writeShareSnapshot");
    const pass = async () => {
        build.mockClear();
        const results = await syncShares({ all: true, slugs: [], targetNames: [], changedOnly: true });

        return { built: build.mock.calls.length, sent: results.map(({ note }) => note.slug) };
    };
    const quiet = { built: 0, sent: [] };

    try {
        expect(await pass()).toEqual({ built: 2, sent: ["Alpha", "Beta"] });
        expect(await pass()).toEqual(quiet);

        const changes: Array<[string, () => void]> = [
            ["the note's text", () => put("Alpha.md", `${readFileSync(join(vault, "Alpha.md"), "utf8")}More.\n`)],
            ["a picture", () => put("deep/er/found.png", "another picture")],
            ["a linked note's own picture", () => put("notes/inner.png", "another inner picture")],
            ["a file that now answers a name nothing answered", () => put("far/later.png", "it exists now")],
            ["a file with the same name at a shorter path", () => put("d/found.png", "a nearer picture")],
            ["a file at an earlier place of the lookup order", () => put("found.png", "beside the note")],
            ["Obsidian's attachment folder", () => put(".obsidian/app.json", '{"attachmentFolderPath":"other"}')],
            ["a picture that is gone", () => unlinkSync(join(vault, "far/later.png"))],
        ];

        for (const [what, change] of changes) {
            change();
            expect([what, await pass()]).toEqual([what, { built: 1, sent: ["Alpha"] }]);
            expect([what, await pass()]).toEqual([what, quiet]);
        }

        // Written again with the same bytes: it is read again, and it is the same version.
        renameSync(join(vault, "Beta.md"), join(vault, "Beta.old"));
        writeFileSync(join(vault, "Beta.md"), "# Beta\n");
        expect(await pass()).toEqual({ built: 1, sent: [] });
        expect(await pass()).toEqual(quiet);

        // Another release of the code that builds the snapshot may give another version for the same files.
        const saved = SafeJSON.parse(readFileSync(buildReceiptsPath(), "utf8"), { strict: true });
        const redact = Object.keys(saved.code.files).find((path) => path.endsWith("/transclude/redact.ts"));
        saved.code.files[redact ?? ""] = { identity: "before the edit", sha256: "before the edit" };
        writeFileSync(buildReceiptsPath(), SafeJSON.stringify(saved, { strict: true }));
        expect(await pass()).toEqual({ built: 2, sent: [] });
        expect(await pass()).toEqual(quiet);

        // Another checkout's receipts, whose files did not change, prove that checkout's code and not this one's.
        const foreign = SafeJSON.parse(readFileSync(buildReceiptsPath(), "utf8"), { strict: true });
        const copy = join(dir, "build-receipts.ts");
        copyFileSync(join(import.meta.dir, "../lib/share/build-receipts.ts"), copy);
        const sha256 = createHash("sha256").update(readFileSync(copy)).digest("hex");
        foreign.code.files = { [copy]: { identity: "from the other checkout", sha256 } };
        writeFileSync(buildReceiptsPath(), SafeJSON.stringify(foreign, { strict: true }));
        expect(await pass()).toEqual({ built: 2, sent: [] });
        expect(await pass()).toEqual(quiet);
    } finally {
        build.mockRestore();
    }
});

test.skipIf(process.platform === "win32")(
    "a build that could not read a picture leaves no receipt, so the next pass tries again",
    async () => {
        await updateShareConfig((config) => ({ ...config, defaults: { target: "desk" } }));
        const vault = join(dir, "vault");
        const picture = join(vault, "pic.png");
        writeFileSync(picture, "a picture");
        writeFileSync(join(vault, "Alpha.md"), "# Alpha\n\n![[pic.png]]\n");
        const build = spyOn(snapshot, "writeShareSnapshot");
        const pass = async () => {
            build.mockClear();
            await syncShares({ all: true, slugs: [], targetNames: [], changedOnly: true });
            return build.mock.calls.length;
        };

        try {
            expect([await pass(), await pass()]).toEqual([2, 0]);
            chmodSync(picture, 0);
            expect([await pass(), await pass()]).toEqual([1, 1]);
            chmodSync(picture, 0o600);
            expect([await pass(), await pass()]).toEqual([1, 0]);
        } finally {
            build.mockRestore();
        }

        // The read of the picture's body, after the index already found it.
        const failed: string[] = [];
        const reads = { file: () => {}, search: () => {}, failed: (path: string) => failed.push(path) };
        const source = vaultShareSource({ reads });
        const note = { slug: "Alpha", vaultPath: "Alpha.md", publishedAt: "2026-01-01T00:00:00.000Z" };
        const index = await source.assetIndex({ note, markdown: "![[pic.png]]" });
        const [asset] = index.byTarget.values();
        const read = await source.assetReader(note);
        expect((await read(asset))?.toString()).toBe("a picture");
        expect(failed).toEqual([]);
        chmodSync(picture, 0);
        expect(await read(asset)).toBeNull();
        expect(failed).toContain("pic.png");
        chmodSync(picture, 0o600);
    }
);

test("non-interactive sync without a default suggests one command with both targets", async () => {
    const print = spyOn(out, "printlnErr");
    try {
        await runShareSync([], { all: true, targets: [], prune: false });
        const suggestions = print.mock.calls.flat().filter((value) => String(value).includes("--target"));
        expect(suggestions).toHaveLength(1);
        expect(suggestions[0]).toContain("desk");
        expect(suggestions[0]).toContain("backup");
        expect(suggestions[0]).toContain("share sync --all --target desk");
        expect(process.exitCode).toBe(1);
        expect(await listPublications("md")).toEqual([]);
    } finally {
        print.mockRestore();
    }
});

test("the suggested retry of a changed-only sync stays changed-only", async () => {
    const print = spyOn(out, "printlnErr");
    try {
        await runShareSync([], { all: true, targets: [], prune: false, changed: true });
        const suggestions = print.mock.calls.flat().filter((value) => String(value).includes("--target"));
        expect(suggestions[0]).toContain("share sync --all --changed --target desk");
    } finally {
        print.mockRestore();
    }
});

async function trackAlpha(syncs: Record<string, { syncedAt: string; sourceModifiedAt: string }>): Promise<void> {
    await savePublication({
        kind: "md",
        id: "Alpha",
        title: "Alpha",
        source: "Alpha.md",
        publishedAt: "2026-01-01T00:00:00.000Z",
        syncs,
    });
}

test("changed sync excludes missing never-sent notes before choosing fallback", async () => {
    unlinkSync(join(dir, "vault", "Beta.md"));
    await trackAlpha({ desk: { syncedAt: "2026-01-01T00:00:00.000Z", sourceModifiedAt: "2026-01-01T00:00:00.000Z" } });
    const result = await syncShares({ all: true, slugs: [], targetNames: [], changedOnly: true });
    expect(result.map(({ note, outcomes }) => [note.slug, outcomes.map(({ target }) => target)])).toEqual([
        ["Alpha", ["desk"]],
    ]);
});

test("canceling fallback still syncs edited notes to their previous targets", async () => {
    await trackAlpha({ desk: { syncedAt: "2026-01-01T00:00:00.000Z", sourceModifiedAt: "2026-01-01T00:00:00.000Z" } });
    const result = await syncShares({
        all: true,
        slugs: [],
        targetNames: [],
        changedOnly: true,
        pickFallback: async () => null,
    });
    expect(result.map(({ note }) => note.slug)).toEqual(["Alpha"]);
});

test("changed sync resolves all and sends only destinations that need this version", async () => {
    const sourceModifiedAt = statSync(join(dir, "vault", "Alpha.md")).mtime.toISOString();
    await trackAlpha({
        desk: { syncedAt: "2026-01-01T00:00:00.000Z", sourceModifiedAt: "2026-01-01T00:00:00.000Z" },
        backup: { syncedAt: sourceModifiedAt, sourceModifiedAt },
    });
    const result = await syncShares({
        all: false,
        slugs: ["Alpha"],
        targetNames: ["all"],
        changedOnly: true,
    });
    expect(result[0]?.outcomes.map(({ target }) => target)).toEqual(["desk"]);
});

test("an existing note whose sends all fail is reported as locally registered", async () => {
    await updateShareConfig((config) => ({
        ...config,
        targets: [
            {
                name: "remote",
                publicBase: "https://share.example.com",
                transport: {
                    kind: "paired",
                    url: "https://share.example.com",
                    deviceId: "fixture",
                    token: { type: "secure", path: "fixture/missing-token" },
                },
            },
        ],
    }));
    const print = spyOn(out, "printlnErr");
    try {
        await runShare("Alpha.md", { clipboard: false, targets: ["remote"] });
        const messages = print.mock.calls.flat().join("\n");
        expect(messages).toContain("no target received this version");
        expect(messages).not.toContain("was sent again");
        expect(process.exitCode).toBe(1);
    } finally {
        print.mockRestore();
    }
});

test("a bare target flag uses the TTY picker", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const backend = getBackend();
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    setBackend(makeTestBackend({ select: "backup" }));
    try {
        expect(await resolveShareTargetFlags([true], ["share", "sync", "--all"])).toEqual(["backup"]);
    } finally {
        setBackend(backend);
        if (descriptor) {
            Object.defineProperty(process.stdin, "isTTY", descriptor);
        } else {
            Reflect.deleteProperty(process.stdin, "isTTY");
        }
    }
});
