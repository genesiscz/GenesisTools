import {
    chmodSync,
    constants,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { canonicalPath, isInsideDir } from "@genesiscz/utils/fs/canonical";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { removeRecursive } from "@genesiscz/utils/fs/remove";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { genesisToolsDir, genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { z } from "zod";

export interface HistoricalInput {
    id: string;
    kind: "voice" | "dictionary" | "answer" | "prediction";
    at: number;
    roots: string[];
    hashes: string[];
    parents?: string[];
    digest: string;
}
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export function guardInputs({
    target,
    history,
}: {
    target: { family: string; sha256: string; cutoff: number };
    history: HistoricalInput[];
}) {
    const rows = new Map(history.map((row) => [row.id, row]));
    if (rows.size !== history.length || !target.family || !Number.isFinite(target.cutoff)) {
        throw new Error("ambiguous lineage");
    }
    digest.parse(target.sha256);
    const seen = new Set<string>();
    const active = new Set<string>();
    function visit(id: string) {
        if (seen.has(id)) {
            return;
        }
        const row = rows.get(id);
        if (!row || !id || active.has(id) || !row.roots.length || !row.hashes.length || row.roots.some((x) => !x)) {
            throw new Error("incomplete lineage");
        }
        digest.parse(row.digest);
        digest.array().parse(row.hashes);
        if (
            row.kind === "prediction" ||
            !Number.isFinite(row.at) ||
            row.at >= target.cutoff ||
            row.roots.includes(target.family) ||
            row.hashes.includes(target.sha256)
        ) {
            throw new Error(`contaminated history: ${id}`);
        }
        active.add(id);
        for (const parent of row.parents ?? []) {
            visit(parent);
        }
        active.delete(id);
        seen.add(id);
    }
    for (const id of rows.keys()) {
        visit(id);
    }
    return sha256Json({ target, history });
}

interface Extent {
    source: string;
    revision: string;
    start: number;
    end: number;
}
// Positions are immutable source word boundaries. Never interpolate a time-only match.
export function alignTargets(reference: Extent[], observed: Extent[]) {
    for (const side of [reference, observed]) {
        if (new Set(side.map((r) => sha256Json([r.source, r.revision, r.start, r.end]))).size !== side.length) {
            throw new Error("duplicate target");
        }
        if (
            side.some(
                (r) =>
                    !r.source ||
                    !r.revision ||
                    !Number.isSafeInteger(r.start) ||
                    !Number.isSafeInteger(r.end) ||
                    r.start < 0 ||
                    r.end <= r.start
            )
        ) {
            throw new Error("invalid extent");
        }
    }
    return reference.map((row) => {
        let cursor = row.start;
        const result: number[] = [];
        for (const [i, piece] of observed.entries()) {
            if (
                piece.source !== row.source ||
                piece.revision !== row.revision ||
                piece.end <= row.start ||
                piece.start >= row.end
            ) {
                continue;
            }
            if (Math.max(piece.start, row.start) !== cursor) {
                return null;
            }
            result.push(i);
            cursor = Math.min(piece.end, row.end);
        }
        return cursor === row.end ? result : null;
    });
}
const candidate = z.enum(["source-audio", "stored-ocr", "archived-source-observations"]);
const evidence = z.enum([
    "answer-scope",
    "archived-auto-items",
    "archived-auto-transcript-suggested",
    "archived-baseline",
    "archived-orig-items",
    "archived-output",
    "archived-reference-transcript",
    "audit",
    "audited-clip",
    "decision-trace",
    "historical-record",
    "listening-key",
    "listening-strip",
    "polished",
    "report",
]);
const artifact = z.object({
    family: z.string().regex(/^[\w-]+$/),
    file: z.string().min(1),
    bytes: z.number().int().positive(),
    sha256: digest,
});
const inventory = z.object({
    checkout: z.string().regex(/^[0-9a-f]{40}$/),
    artifacts: z
        .discriminatedUnion("role", [
            artifact.extend({ role: z.literal("source-candidate"), type: candidate }),
            artifact.extend({ role: z.literal("reference-only"), type: evidence }),
        ])
        .array()
        .min(1),
});
export function readJson(file: string): unknown {
    return SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
}
function plainFile(file: string) {
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || realpathSync(file) !== file) {
        throw new Error("linked or shared input");
    }
    return st;
}
function within(root: string, file: string) {
    // canonicalPath also resolves the parents of a path that does not exist yet, such as an unused tools root.
    return isInsideDir(canonicalPath(root), canonicalPath(file));
}
export async function inspectInventory(input: string) {
    const source = resolve(input);
    plainFile(source);
    const inventoryBytes = readFileSync(source);
    const index = inventory.parse(SafeJSON.parse(inventoryBytes.toString("utf8"), { strict: true }));
    let vault = dirname(source);
    while (!existsSync(join(vault, ".obsidian")) && dirname(vault) !== vault) {
        vault = dirname(vault);
    }
    if (dirname(vault) === vault) {
        vault = dirname(source);
    }
    const taken = new Set<string>();
    const groups = new Map<string, Set<string>>();
    const files: Array<(typeof index.artifacts)[number] & { status: "ok" | "missing" | "drift" }> = [];
    for (const a of index.artifacts) {
        const archived = a.file.startsWith("~/");
        const file = archived ? resolve(homedir(), a.file.slice(2)) : resolve(dirname(source), a.file);
        const live = genesisToolsDirIn(homedir());
        if (
            isAbsolute(a.file) ||
            taken.has(file) ||
            (archived
                ? !within(join(live, "improve"), file) || a.role !== "reference-only"
                : within(live, file) || within(genesisToolsDir(), file) || !within(vault, file))
        ) {
            throw new Error("unsafe or shared input path");
        }
        taken.add(file);
        let status: "ok" | "missing" | "drift" = "missing";
        try {
            status = plainFile(file).size === a.bytes && (await sha256FileAsync(file)) === a.sha256 ? "ok" : "drift";
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
                throw error;
            }
        }
        files.push({ ...a, file, status });
        if (a.type === "source-audio" && status === "ok") {
            const group = groups.get(a.sha256) ?? new Set<string>();
            group.add(a.family);
            groups.set(a.sha256, group);
        }
    }
    const families = Array.from(new Set(files.map((x) => x.family)), (family) => {
        const connected = new Set([family]);
        for (const name of connected) {
            for (const group of groups.values()) {
                if (group.has(name)) {
                    for (const other of group) {
                        connected.add(other);
                    }
                }
            }
        }
        const rows = files.filter((f) => connected.has(f.family));
        const audio = rows.filter((f) => f.type === "source-audio" && f.status === "ok");
        return {
            family,
            connected: [...connected].sort(),
            files: rows.length,
            copies: audio.length,
            recordings: new Set(audio.map((f) => f.sha256)).size,
            unavailable: rows.filter((f) => f.status !== "ok").map((f) => [f.type, f.status]),
        };
    });
    return { checkout: index.checkout, inventoryHash: Bun.SHA256.hash(inventoryBytes, "hex"), families, files };
}
export function writeReceipt(file: string, report: unknown) {
    writeFileSync(file, `${SafeJSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o400 });
}

/** Refuses receipt paths that are already taken, or two that name one file, before any expensive work starts. */
export function assertFreshReceipts(files: readonly string[]) {
    const resolved = files.map((file) => canonicalPath(file));
    if (new Set(resolved).size !== resolved.length) {
        throw new Error("two receipts name one file");
    }
    const taken = files.find((file) => existsSync(file));
    if (taken) {
        throw new Error(`receipt already exists: ${taken}`);
    }
}
/** All of them or none: a failed write removes only the receipts this call created. */
export function writeReceipts(receipts: readonly { file: string; report: unknown }[]) {
    assertFreshReceipts(receipts.map((receipt) => receipt.file));
    const created: string[] = [];
    try {
        for (const { file, report } of receipts) {
            writeReceipt(file, report);
            created.push(file);
        }
    } catch (error) {
        for (const file of created) {
            unlinkSync(file);
        }
        throw error;
    }
}

/** A baseline receipt holds one forward and one reverse run for each of 2 to 4 arms. */
export const priorControl = z.object({
    pin: z.object({
        input: z.string(),
        history: z.string(),
        dependencies: z.string(),
        executable: z.string(),
    }),
    control: z.record(z.string(), z.unknown()),
    runs: z
        .array(z.object({ semanticHash: z.string(), differences: z.array(z.string()) }))
        .refine((runs) => [4, 6, 8].includes(runs.length), "expected forward and reverse runs of 2 to 4 arms"),
});

/**
 * Moves the staged files into a folder this call creates. The exclusive mkdir refuses a destination that another
 * process took, and the manifest goes last, so a half published archive is never read as a whole one.
 */
function publishStaged(staging: string, folder: string) {
    mkdirSync(folder);
    let complete = false;
    try {
        const names = readdirSync(staging).sort(
            (a, b) => Number(a === "manifest.json") - Number(b === "manifest.json")
        );
        for (const name of names) {
            renameSync(join(staging, name), join(folder, name));
        }
        complete = true;
    } finally {
        if (!complete) {
            removeRecursive(folder);
        }
    }
}

export async function freezeInventory({
    input,
    family,
    destination,
}: {
    input: string;
    family: string;
    destination: string;
}) {
    const inspected = await inspectInventory(input);
    const group = inspected.families.find((entry) => entry.family === family);
    if (!group || group.unavailable.length || group.recordings > 1 || group.connected.length !== 1) {
        throw new Error("missing, changed or ambiguous family");
    }
    const folder = resolve(destination);
    if (
        realpathSync(dirname(folder)) !== dirname(folder) ||
        within(genesisToolsDirIn(homedir()), folder) ||
        within(genesisToolsDir(), folder)
    ) {
        throw new Error("unsafe destination");
    }
    if (existsSync(folder)) {
        throw new Error("Archive destination exists");
    }
    const staging = mkdtempSync(`${folder}.partial-`);
    let published = false;
    try {
        const sealed = [];
        const copied = new Set<string>();
        for (const row of inspected.files.filter((x) => x.family === family)) {
            // No adjacent files or embedded meeting paths are ever resolved. All inputs
            // including media remain private to the scorer until a replay is authorized.
            const dest = join(staging, row.sha256);
            if (!copied.has(row.sha256)) {
                plainFile(row.file);
                copyFileSync(row.file, dest, constants.COPYFILE_EXCL);
                chmodSync(dest, 0o400);
                if ((await sha256FileAsync(dest)) !== row.sha256) {
                    throw new Error("changed during freeze");
                }
                copied.add(row.sha256);
            }
            const type = row.type === "archived-output" ? row.file.split("/").at(-1) : row.type;
            sealed.push({ type, role: row.role, sha256: row.sha256, bytes: row.bytes });
        }
        const receipt = {
            version: 1,
            checkout: inspected.checkout,
            inventoryHash: inspected.inventoryHash,
            group,
            sealed,
            scope: "archive-only",
        };
        writeReceipt(join(staging, "manifest.json"), receipt);
        publishStaged(staging, folder);
        published = true;
        removeRecursive(staging);
        return { files: sealed.length, unique: copied.size, hash: sha256Json(receipt) };
    } finally {
        if (!published) {
            removeRecursive(staging);
        }
    }
}

export async function readArchive(file: string) {
    const manifest = resolve(file);
    plainFile(manifest);
    const { sealed, group } = z
        .object({
            scope: z.literal("archive-only"),
            version: z.literal(1),
            checkout: z.string().regex(/^[0-9a-f]{40}$/),
            inventoryHash: digest,
            group: z.object({ family: z.string(), files: z.number() }),
            sealed: z.array(
                z.object({
                    role: z.enum(["reference-only", "source-candidate"]),
                    type: z.string(),
                    sha256: digest,
                    bytes: z.number(),
                })
            ),
        })
        .parse(readJson(manifest));
    if (sealed.length !== group.files) {
        throw new Error("partial inventory");
    }
    for (const row of sealed) {
        const blob = join(dirname(manifest), row.sha256);
        if (plainFile(blob).size !== row.bytes || (await sha256FileAsync(blob)) !== row.sha256) {
            throw new Error("archive drift");
        }
    }
    function referenceRow(type: string) {
        const matches = sealed.filter((x) => x.type === type && x.role === "reference-only");
        if (matches.length !== 1) {
            throw new Error(`missing or ambiguous reference: ${type}`);
        }
        return matches[0]!;
    }
    function read(type: string): unknown {
        const row = referenceRow(type);
        const file = join(dirname(manifest), row.sha256);
        plainFile(file);
        const bytes = readFileSync(file);
        if (bytes.length !== row.bytes || Bun.SHA256.hash(bytes, "hex") !== row.sha256) {
            throw new Error("archive drift");
        }
        const data = bytes.toString("utf8").trim();
        const body = data.startsWith("[") || data.startsWith("{") ? data : data.slice(data.search(/^\{\s*$/m));
        return SafeJSON.parse(body, { strict: true });
    }
    return {
        read,
        family: group.family,
        referenceFor: (type: string) => referenceRow(type).sha256,
    };
}
