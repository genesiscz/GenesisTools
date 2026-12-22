import { describe, expect, test } from "bun:test";
import { extractBunModules, replaceBunModule } from "./bun-binary";
import { readClaudeModules } from "./managed-patches";

const TRAILER = new TextEncoder().encode("\n---- Bun! ----\n");

interface FixtureModule {
    name: string;
    contents: string;
    loader: number;
}

function u32(v: number): Uint8Array {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    return b;
}

function u64(v: number): Uint8Array {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    return b;
}

function cat(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;

    for (const p of parts) {
        out.set(p, off);
        off += p.length;
    }

    return out;
}

/** Builds [junk+decoy][data][OFFSETS][TRAILER] like a real Bun binary's __bun section. */
function buildFixture(modules: FixtureModule[], entryPointId: number, STRIDE = 52): Uint8Array {
    const enc = new TextEncoder();
    const strings: Uint8Array[] = [];
    const pointers: Array<{ nameOff: number; nameLen: number; cOff: number; cLen: number }> = [];
    let dataLen = 0;

    for (const m of modules) {
        const nameBytes = enc.encode(m.name);
        const contentBytes = enc.encode(m.contents);
        pointers.push({
            nameOff: dataLen,
            nameLen: nameBytes.length,
            cOff: dataLen + nameBytes.length,
            cLen: contentBytes.length,
        });
        strings.push(nameBytes, contentBytes);
        dataLen += nameBytes.length + contentBytes.length;
    }

    const table = new Uint8Array(STRIDE * modules.length);

    for (let i = 0; i < modules.length; i++) {
        const p = pointers[i];
        const m = modules[i];

        if (!p || !m) {
            throw new Error("fixture invariant");
        }

        table.set(u32(p.nameOff), i * STRIDE);
        table.set(u32(p.nameLen), i * STRIDE + 4);
        table.set(u32(p.cOff), i * STRIDE + 8);
        table.set(u32(p.cLen), i * STRIDE + 12);
        table[i * STRIDE + (STRIDE - 3)] = m.loader;
    }

    const modulesOff = dataLen;
    const data = cat(...strings, table);
    const byteCount = data.length;
    const offsets = cat(
        u64(byteCount),
        u32(modulesOff),
        u32(STRIDE * modules.length),
        u32(entryPointId),
        u32(0),
        u32(0),
        u32(0)
    );
    const junk = cat(
        new TextEncoder().encode("MACH-O-RUNTIME-JUNK "),
        TRAILER,
        new TextEncoder().encode(" more junk between decoy and blob")
    );
    return cat(junk, data, offsets, TRAILER);
}

describe("extractBunModules", () => {
    test("parses modules and flags the entrypoint, skipping the decoy trailer", () => {
        const fixture = buildFixture(
            [
                { name: "/$bunfs/root/src/entrypoints/cli.js", contents: "// @bun\nconsole.log(1)", loader: 1 },
                { name: "/$bunfs/root/extra.node", contents: "\x00\x01binary", loader: 10 },
            ],
            0
        );
        const modules = extractBunModules(fixture);
        expect(modules.length).toBe(2);
        expect(modules[0]?.name).toBe("/$bunfs/root/src/entrypoints/cli.js");
        expect(modules[0]?.isEntrypoint).toBe(true);
        expect(new TextDecoder().decode(modules[0]?.contents)).toContain("console.log(1)");
        expect(modules[1]?.loader).toBe(10);
        expect(modules[1]?.isEntrypoint).toBe(false);
    });

    test("throws a diagnosable error when no trailer exists", () => {
        expect(() => extractBunModules(new Uint8Array(64))).toThrow(/Bun trailer/);
    });

    test("falls back to the old stride when the table length fits both (13×36 === 9×52)", () => {
        const modules: FixtureModule[] = Array.from({ length: 13 }, (_, i) => ({
            name: i === 0 ? "/$bunfs/root/src/entrypoints/cli.js" : `/$bunfs/root/mod${i}.js`,
            contents: `// @bun\nconsole.log(${i})`,
            loader: 1,
        }));
        const parsed = extractBunModules(buildFixture(modules, 0, 36));
        expect(parsed.length).toBe(13);
        expect(parsed[0]?.name).toBe("/$bunfs/root/src/entrypoints/cli.js");
        expect(parsed[0]?.isEntrypoint).toBe(true);
        expect(parsed[12]?.name).toBe("/$bunfs/root/mod12.js");
    });

    test("parses the old 36-byte module table stride", () => {
        const fixture = buildFixture(
            [
                { name: "/$bunfs/root/src/entrypoints/cli.js", contents: "// @bun\nconsole.log(1)", loader: 1 },
                { name: "/$bunfs/root/extra.node", contents: "\x00\x01binary", loader: 10 },
            ],
            1,
            36
        );
        const modules = extractBunModules(fixture);
        expect(modules.length).toBe(2);
        expect(modules[0]?.name).toBe("/$bunfs/root/src/entrypoints/cli.js");
        expect(modules[0]?.loader).toBe(1);
        expect(modules[1]?.name).toBe("/$bunfs/root/extra.node");
        expect(modules[1]?.loader).toBe(10);
        expect(modules[1]?.isEntrypoint).toBe(true);
    });
});

test("replaces one module and clears only its cached bytecode pointer", () => {
    const fixture = Buffer.from(
        buildFixture(
            [
                { name: "main.js", contents: "original", loader: 1 },
                { name: "other.js", contents: "neighbor", loader: 1 },
            ],
            0
        )
    );
    const table = fixture.length - TRAILER.length - 32 - 2 * 52;
    fixture.writeUInt32LE(7, table + 24);
    fixture.writeUInt32LE(1, table + 28);
    fixture.writeUInt32LE(7, table + 52 + 24);
    fixture.writeUInt32LE(3, table + 52 + 28);

    expect(() => replaceBunModule(fixture, "main.js", Buffer.from("extra-long"))).toThrow();
    expect(fixture.readUInt32LE(table + 28)).toBe(1);
    replaceBunModule(fixture, "main.js", Buffer.from("modified"));

    expect(fixture.readBigUInt64LE(table + 24)).toBe(0n);
    expect(fixture.readBigUInt64LE(table + 52 + 24)).toBe((3n << 32n) | 7n);
    expect(extractBunModules(fixture).map(({ contents }) => Buffer.from(contents).toString())).toEqual([
        "modified",
        "neighbor",
    ]);
});

test("a build without JavaScript text is refused by its real reason, and one with text is read", () => {
    const build = (contents: string) =>
        Buffer.from(buildFixture([{ name: "/$bunfs/root/cli.js", contents, loader: 1 }], 0));

    expect(() => readClaudeModules(build(""), "/opt/claude")).toThrow(/only compiled bytecode/);
    expect(readClaudeModules(build("let a;"), "/opt/claude")).toHaveLength(1);
});
