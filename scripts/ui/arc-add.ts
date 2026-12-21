#!/usr/bin/env bun
/**
 * Installs Arc (https://uiarc.dev) registry items by name, without the shadcn CLI:
 *
 *   bun scripts/ui/arc-add.ts breadcrumb gantt-timeline
 *
 * - Each item is fetched as registry JSON (free: /r/<name>.json; Pro: /r/pro/<name>.json with
 *   "Authorization: Bearer $ARC_PRO_TOKEN"), and its registryDependencies are walked to the end.
 * - The tier comes from /r/catalog.json. Free (MIT) files go to src/utils/ui/arc/<path>, Pro files to
 *   src/work/ui/arc-pro/<path>. src/utils is the shared library package, and the Arc Pro licence forbids
 *   Pro source in a library, so the script refuses to write a Pro file there.
 * - Every Arc CSS variable is renamed to --arc-<name>. The names are parsed from Arc's foundation file on
 *   every run (longest name first). Arc's names collide with the dashboard theme (--accent, --background,
 *   --border) and with Tailwind v4 (--text-sm, --ease-in-out); src/utils/ui/arc/tokens.css gives every
 *   --arc-* value from the theme tokens. Names that already start with "arc-" keep their name.
 * - A Pro file's relative import of a free file becomes "@ui/arc/<path>".
 * - The install is recorded in src/utils/ui/arc/arc.lock.json. A file is written only when its content
 *   changes, and an item keeps its installedAt while none of its files change, so a second run on the
 *   same items changes nothing.
 *
 * The token is read from the environment and sent only to uiarc.dev. It is never printed or written.
 */
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { z } from "zod";

const ORIGIN = "https://uiarc.dev";
const REGISTRY = `${ORIGIN}/r`;
const TARGET_PREFIX = "@components/arc/";
const REPO = resolve(import.meta.dir, "../..");
export const FREE_DIR = "src/utils/ui/arc";
export const PRO_DIR = "src/work/ui/arc-pro";
const LIBRARY_DIR = "src/utils";
const LOCK_FILE = `${FREE_DIR}/arc.lock.json`;
const FREE_IMPORT = "@ui/arc";
const ITEM_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SAFE_TARGET = /^[a-z0-9][a-z0-9_./-]*$/;
const SCRIPT_FILE = /\.(c|m)?(t|j)sx?$/;
/** Arc's foundation sets over 100 variables; far fewer means the parse broke. */
const MIN_VARIABLE_NAMES = 50;
/** One registry request, its body included. */
const REQUEST_TIMEOUT_MS = 60_000;
/** A comment with this text marks a fix made in an installed file, which a reinstall would take away. */
const LOCAL_FIX_MARK = "(GenesisTools)";

const FREE_NOTE =
    "Installed from the Arc registry (https://uiarc.dev, MIT, see LICENSE in src/utils/ui/arc) by scripts/ui/arc-add.ts. A reinstall overwrites local edits.";
const PRO_NOTE =
    "Installed from the Arc registry (https://uiarc.dev) by scripts/ui/arc-add.ts. Arc Pro licence, not this project's licence: see NOTICE.md in src/work/ui/arc-pro. A reinstall overwrites local edits.";

export type Tier = "free" | "pro";

const registryFileSchema = z.object({
    path: z.string(),
    type: z.string(),
    target: z.string().optional(),
    content: z.string(),
});

const registryItemSchema = z
    .object({
        name: z.string(),
        type: z.string(),
        dependencies: z.array(z.string()).optional(),
        registryDependencies: z.array(z.string()).optional(),
        files: z.array(registryFileSchema).optional(),
        meta: z.object({ tier: z.string().optional() }).loose().optional(),
    })
    .loose();

type RegistryItem = z.infer<typeof registryItemSchema>;
type RegistryFile = z.infer<typeof registryFileSchema>;

const catalogSchema = z.object({ items: z.array(z.object({ name: z.string(), tier: z.string() }).loose()) }).loose();

const lockSchema = z.object({
    items: z.record(z.string(), z.object({ tier: z.enum(["free", "pro"]), installedAt: z.string() })),
});

type ArcLock = z.infer<typeof lockSchema>;

const packageJsonSchema = z
    .object({
        dependencies: z.record(z.string(), z.string()).optional(),
        devDependencies: z.record(z.string(), z.string()).optional(),
        peerDependencies: z.record(z.string(), z.string()).optional(),
    })
    .loose();

interface ItemRef {
    name: string;
    /** The reference itself points at the Pro registry. */
    pro: boolean;
}

interface ResolvedItem {
    name: string;
    tier: Tier;
    item: RegistryItem;
}

interface PlannedFile {
    /** Repository-relative path. */
    path: string;
    content: string;
    tier: Tier;
    items: Set<string>;
}

/** Reads a registry reference: a uiarc.dev URL, "@uiarc/<name>", "@uiarc-pro/<name>" or a bare item name. */
export function parseItemRef(ref: string): ItemRef {
    const url = ref.match(/^https:\/\/uiarc\.dev\/r\/(pro\/)?([a-z0-9][a-z0-9-]*)\.json$/);
    if (url?.[2]) {
        return { name: url[2], pro: Boolean(url[1]) };
    }

    const scoped = ref.match(/^@uiarc(-pro)?\/([a-z0-9][a-z0-9-]*)$/);
    if (scoped?.[2]) {
        return { name: scoped[2], pro: Boolean(scoped[1]) };
    }

    throw new Error(`"${ref}" is not an Arc registry item; only uiarc.dev items install through this script`);
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every variable Arc's foundation declares or reads, longest first, without the ones already named "arc-*". */
export function parseVariableNames(foundationCss: string): string[] {
    const names = new Set<string>();
    for (const match of foundationCss.matchAll(/(?<![\w-])--([A-Za-z0-9_-]+)\s*:/g)) {
        names.add(match[1] ?? "");
    }

    for (const match of foundationCss.matchAll(/var\(\s*--([A-Za-z0-9_-]+)/g)) {
        names.add(match[1] ?? "");
    }

    return [...names]
        .filter((name) => name.length > 0 && !name.startsWith("arc-"))
        .sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * In script files a one-word name (--border, --info) could also be a decrement, so it is renamed only where a
 * CSS variable can stand: after "var(", right after a quote, or before a colon. A hyphenated name cannot be a
 * JavaScript identifier, so it is always renamed.
 */
function standsAsVariable(content: string, start: number, end: number): boolean {
    const before = content.slice(Math.max(0, start - 8), start);
    if (/var\(\s*$/.test(before) || /["'`]$/.test(before)) {
        return true;
    }

    return /^\s*:/.test(content.slice(end, end + 8));
}

export interface RenameResult {
    content: string;
    /** One-word names left alone in a script file because they did not stand as a CSS variable. */
    skipped: string[];
}

/** Renames every Arc variable to --arc-<name> in one pass, so a renamed name is never renamed again. */
export function renameVariables(content: string, names: readonly string[], script: boolean): RenameResult {
    if (names.length === 0) {
        return { content, skipped: [] };
    }

    const pattern = new RegExp(`(?<![\\w-])--(${names.map(escapeRegExp).join("|")})(?![\\w-])`, "g");
    const skipped: string[] = [];
    const renamed = content.replace(pattern, (match: string, name: string, offset: number) => {
        if (script && !name.includes("-") && !standsAsVariable(content, offset, offset + match.length)) {
            skipped.push(match);
            return match;
        }

        return `--arc-${name}`;
    });
    return { content: renamed, skipped };
}

const RESOLVE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx"];

/**
 * Rewrites a Pro file's relative imports that land on a free file to "@ui/arc/<path>". "path" is the file's
 * place below the Arc root (for example "gantt-timeline/gantt-timeline.tsx"); "isFree" answers for a place below it.
 */
export function rewriteFreeImports(content: string, path: string, isFree: (target: string) => boolean): string {
    const pattern = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|@import\s+(?:url\(\s*)?)(["'])(\.\.?\/[^"']+)\2/g;
    return content.replace(pattern, (match: string, lead: string, quote: string, specifier: string) => {
        const target = posix.normalize(posix.join(posix.dirname(path), specifier));
        if (target.startsWith("../")) {
            return match;
        }

        const free = RESOLVE_SUFFIXES.some((suffix) => isFree(target + suffix));
        return free ? `${lead}${quote}${FREE_IMPORT}/${target}${quote}` : match;
    });
}

function withNote(content: string, file: string, note: string): string {
    if (SCRIPT_FILE.test(file)) {
        return `// ${note}\n${content}`;
    }

    if (file.endsWith(".css")) {
        return `/* ${note} */\n${content}`;
    }

    return content;
}

/** The place of a registry file below the Arc root, from its "@components/arc/..." target. */
function placeOf(file: RegistryFile, itemName: string): string {
    const target = file.target ?? "";
    if (!target.startsWith(TARGET_PREFIX)) {
        throw new Error(`${itemName}: file ${file.path} has target "${target}", not one under ${TARGET_PREFIX}`);
    }

    const place = posix.normalize(target.slice(TARGET_PREFIX.length));
    if (!SAFE_TARGET.test(place) || place.split("/").includes("..")) {
        throw new Error(`${itemName}: unsafe target "${target}"`);
    }

    return place;
}

function assertPlacement(path: string, tier: Tier): void {
    const inLibrary = path === LIBRARY_DIR || path.startsWith(`${LIBRARY_DIR}/`);
    if (tier === "pro" && inLibrary) {
        throw new Error(`refusing to write Arc Pro source into the shared library package: ${path}`);
    }
}

/**
 * Refuses a repository path that crosses a symlink (the file or any folder above it below "repo"), so a write cannot
 * land outside the checkout or put Pro source into the shared library behind the path's back.
 */
export async function assertNoSymlink(repo: string, path: string): Promise<void> {
    let current = repo;
    for (const segment of path.split("/")) {
        current = join(current, segment);
        try {
            if ((await lstat(current)).isSymbolicLink()) {
                throw new Error(`refusing to write ${path}: ${current} is a symlink`);
            }
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                return;
            }

            throw error;
        }
    }
}

async function readText(repo: string, path: string): Promise<string | null> {
    try {
        return await readFile(join(repo, path), "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return null;
        }

        throw error;
    }
}

async function listFiles(repo: string, dir: string): Promise<string[]> {
    const glob = new Bun.Glob("**/*");
    const files: string[] = [];
    try {
        for await (const file of glob.scan({ cwd: join(repo, dir), onlyFiles: true })) {
            files.push(file.split(sep).join("/"));
        }
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return [];
        }

        throw error;
    }

    return files;
}

class Registry {
    private token: string | undefined;

    async json(url: string, pro: boolean): Promise<unknown> {
        const parsed = new URL(url);
        if (parsed.origin !== ORIGIN) {
            throw new Error(`${url} is not on ${ORIGIN}`);
        }

        const headers: Record<string, string> = { Accept: "application/json" };
        if (pro) {
            headers.Authorization = `Bearer ${this.proToken()}`;
        }

        // A redirect could carry the token to another host, or let another host supply source that the installer
        // writes into the checkout, so no request follows one. The signal bounds the body read too.
        const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        let body: string;
        try {
            const response = await fetch(url, { headers, redirect: "error", signal });
            if (!response.ok) {
                throw new Error(
                    `${url} answered HTTP ${response.status}${response.status === 401 || response.status === 403 ? " (the Pro token was refused)" : ""}`
                );
            }

            body = await response.text();
        } catch (error) {
            if (signal.aborted) {
                throw new Error(`${url} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s`, { cause: error });
            }

            throw error;
        }

        return SafeJSON.parse(body, { strict: true });
    }

    async item(ref: ItemRef): Promise<RegistryItem> {
        const url = ref.pro ? `${REGISTRY}/pro/${ref.name}.json` : `${REGISTRY}/${ref.name}.json`;
        return registryItemSchema.parse(await this.json(url, ref.pro));
    }

    private proToken(): string {
        this.token ??= env.getTrimmed("ARC_PRO_TOKEN");
        if (!this.token) {
            throw new Error(
                "ARC_PRO_TOKEN is not set, and a Pro item needs it. Run the script through Onyx run_command with env_refs, so the token never enters a shell or a file."
            );
        }

        return this.token;
    }
}

/** The catalog's own tier words. An unknown one is refused only for an item this run installs. */
async function loadCatalog(registry: Registry): Promise<Map<string, string>> {
    const catalog = catalogSchema.parse(await registry.json(`${REGISTRY}/catalog.json`, false));
    return new Map(catalog.items.map((entry) => [entry.name, entry.tier]));
}

function knownTier(name: string, source: string, tier: string | undefined): Tier | undefined {
    if (tier === undefined || tier === "free" || tier === "pro") {
        return tier;
    }

    throw new Error(`${name}: ${source} names the unknown tier "${tier}"; refusing to guess where its files may go`);
}

/** Every requested item and every item it needs, dependencies before the items that need them. */
export async function resolveClosure(
    registry: Pick<Registry, "item">,
    names: string[],
    catalog: Map<string, string>
): Promise<ResolvedItem[]> {
    const resolved = new Map<string, ResolvedItem>();
    const visiting = new Set<string>();
    /** Names already fetched from the free registry: a later Pro reference to one cannot be reconciled. */
    const fetchedFree = new Set<string>();

    const visit = async (ref: ItemRef): Promise<void> => {
        if (ref.pro && fetchedFree.has(ref.name) && resolved.get(ref.name)?.tier !== "pro") {
            throw new Error(`${ref.name}: one reference names the free registry and another the Pro one`);
        }

        if (resolved.has(ref.name) || visiting.has(ref.name)) {
            return;
        }

        visiting.add(ref.name);
        const listed = knownTier(ref.name, "the catalog", catalog.get(ref.name));
        const pro = ref.pro || listed === "pro";
        if (!pro) {
            fetchedFree.add(ref.name);
        }

        const item = await registry.item({ name: ref.name, pro });
        const declared = knownTier(ref.name, "the item", item.meta?.tier);
        if (!pro && !listed && !declared) {
            throw new Error(`${ref.name}: the catalog does not list it and the item names no tier`);
        }

        // Any sign of Pro wins: a Pro file in the library package is the one mistake the licence forbids.
        const tier: Tier = pro || declared === "pro" ? "pro" : "free";
        for (const dependency of item.registryDependencies ?? []) {
            await visit(parseItemRef(dependency));
        }

        resolved.set(ref.name, { name: ref.name, tier, item });
        visiting.delete(ref.name);
    };

    for (const name of names) {
        await visit({ name, pro: false });
    }

    return [...resolved.values()];
}

function packageName(spec: string): string {
    if (spec.startsWith("@")) {
        return spec.split("@").slice(0, 2).join("@");
    }

    return spec.split("@")[0] ?? spec;
}

async function declaredPackages(repo: string, path: string): Promise<Set<string>> {
    const text = await readText(repo, path);
    if (text === null) {
        throw new Error(`${path} is missing`);
    }

    const pkg = packageJsonSchema.parse(SafeJSON.parse(text, { strict: true }));
    return new Set([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {}),
    ]);
}

/** A free file already on disk, in the form this run would write it, serves a Pro item that ships the same file. */
function servedByFree(
    planned: Map<string, PlannedFile>,
    onDisk: Map<string, string>,
    freePath: string,
    freeForm: string
): boolean {
    const content = planned.get(freePath)?.content ?? onDisk.get(freePath);
    return content === freeForm;
}

export async function install(names: string[], repo: string = REPO): Promise<void> {
    const registry = new Registry();
    const catalog = await loadCatalog(registry);
    const foundation = await registry.item({ name: "arc-foundation", pro: false });
    const foundationCss = foundation.files?.find((file) => file.path.endsWith("foundation.css"))?.content;
    if (!foundationCss) {
        throw new Error("arc-foundation has no foundation.css file; the variable names cannot be read");
    }

    const variableNames = parseVariableNames(foundationCss);
    if (variableNames.length < MIN_VARIABLE_NAMES) {
        throw new Error(
            `arc-foundation gave only ${variableNames.length} variable names; refusing to install half-renamed files`
        );
    }

    const items = await resolveClosure(registry, names, catalog);
    const planned = new Map<string, PlannedFile>();
    const skipped = new Set<string>();
    const warnings: string[] = [];

    const transform = (file: RegistryFile, place: string, note: string): string => {
        const result = renameVariables(file.content, variableNames, SCRIPT_FILE.test(place));
        for (const name of result.skipped) {
            skipped.add(`${place}: ${name}`);
        }

        return withNote(result.content, place, note);
    };

    const plan = (path: string, content: string, tier: Tier, itemName: string): void => {
        const existing = planned.get(path);
        if (existing && existing.content !== content) {
            warnings.push(
                `${path}: ${itemName} ships a different copy than ${[...existing.items].join(", ")}; the later one is written`
            );
        }

        const entry = existing ?? { path, content, tier, items: new Set<string>() };
        entry.content = content;
        entry.items.add(itemName);
        planned.set(path, entry);
    };

    for (const { name, item } of items.filter((entry) => entry.tier === "free")) {
        for (const file of item.files ?? []) {
            const place = placeOf(file, name);
            plan(`${FREE_DIR}/${place}`, transform(file, place, FREE_NOTE), "free", name);
        }
    }

    const freeOnDisk = new Map<string, string>();
    for (const place of await listFiles(repo, FREE_DIR)) {
        const path = `${FREE_DIR}/${place}`;
        if (!planned.has(path)) {
            freeOnDisk.set(path, (await readText(repo, path)) ?? "");
        }
    }

    const proFiles: Array<{ name: string; file: RegistryFile; place: string }> = [];
    const servedItems = new Map<string, Set<string>>();
    for (const { name, item } of items.filter((entry) => entry.tier === "pro")) {
        for (const file of item.files ?? []) {
            const place = placeOf(file, name);
            const freePath = `${FREE_DIR}/${place}`;
            if (servedByFree(planned, freeOnDisk, freePath, transform(file, place, FREE_NOTE))) {
                const users = servedItems.get(freePath) ?? new Set<string>();
                users.add(name);
                servedItems.set(freePath, users);
                continue;
            }

            proFiles.push({ name, file, place });
        }
    }

    const proPlaces = new Set(proFiles.map((entry) => entry.place));
    const freePlaces = new Set(
        [...planned.keys(), ...freeOnDisk.keys()].map((path) => path.slice(FREE_DIR.length + 1))
    );
    const isFree = (place: string): boolean => freePlaces.has(place) && !proPlaces.has(place);
    for (const { name, file, place } of proFiles) {
        const content = rewriteFreeImports(transform(file, place, PRO_NOTE), place, isFree);
        plan(`${PRO_DIR}/${place}`, content, "pro", name);
    }

    // Everything that can refuse this run is read and checked before the first write.
    const lockText = await readText(repo, LOCK_FILE);
    const lock: ArcLock =
        lockText === null ? { items: {} } : lockSchema.parse(SafeJSON.parse(lockText, { strict: true }));
    const freePackages = await declaredPackages(repo, `${LIBRARY_DIR}/package.json`);
    const rootPackages = await declaredPackages(repo, "package.json");
    await assertNoSymlink(repo, LOCK_FILE);
    for (const file of planned.values()) {
        assertPlacement(file.path, file.tier);
        await assertNoSymlink(repo, file.path);
    }

    const changedItems = new Set<string>();
    let written = 0;
    for (const file of planned.values()) {
        const current = await readText(repo, file.path);
        if (current === file.content) {
            continue;
        }

        if (current?.includes(LOCAL_FIX_MARK)) {
            warnings.push(`${file.path}: this write removes a local fix marked ${LOCAL_FIX_MARK}; put it back`);
        }

        await mkdir(dirname(join(repo, file.path)), { recursive: true });
        await writeFile(join(repo, file.path), file.content);
        written++;
        for (const itemName of file.items) {
            changedItems.add(itemName);
        }
    }

    const now = new Date().toISOString();
    for (const { name, tier } of items) {
        const previous = lock.items[name];
        const keep = previous && previous.tier === tier && !changedItems.has(name);
        lock.items[name] = { tier, installedAt: keep ? previous.installedAt : now };
    }

    const sortedLock: ArcLock = {
        items: Object.fromEntries(Object.entries(lock.items).sort(([a], [b]) => a.localeCompare(b))),
    };
    const nextLockText = `${SafeJSON.stringify(sortedLock, null, 2)}\n`;
    if (nextLockText !== lockText) {
        await mkdir(dirname(join(repo, LOCK_FILE)), { recursive: true });
        await writeFile(join(repo, LOCK_FILE), nextLockText);
        written++;
    }

    for (const { name, tier, item } of items) {
        const declared = tier === "free" ? freePackages : rootPackages;
        const where = tier === "free" ? `${LIBRARY_DIR}/package.json` : "package.json";
        for (const dependency of item.dependencies ?? []) {
            if (!declared.has(packageName(dependency))) {
                warnings.push(
                    `${name} needs ${dependency}, which ${where} does not declare (a new dependency is the owner's decision)`
                );
            }
        }
    }

    for (const { name, tier, item } of items) {
        const files = item.files?.length ?? 0;
        const state = changedItems.has(name) ? "updated" : "unchanged";
        out.log.step(`${name} (${tier}): ${files} file(s), ${state}`);
    }

    for (const [path, users] of servedItems) {
        out.log.info(`${[...users].join(", ")} use the free copy ${path}`);
    }

    for (const entry of skipped) {
        warnings.push(`left a one-word name alone in a script file, check it by hand: ${entry}`);
    }

    for (const warning of warnings) {
        out.log.warn(warning);
    }

    out.log.success(`${items.length} item(s), ${written} file(s) written`);
}

const USAGE = `Usage: bun scripts/ui/arc-add.ts <item...>

Installs Arc (uiarc.dev) registry items: free ones into ${FREE_DIR}/, Pro ones into ${PRO_DIR}/.
Pro items need ARC_PRO_TOKEN in the environment.`;

async function main(argv: string[]): Promise<void> {
    const names = argv.filter((arg) => !arg.startsWith("-"));
    if (argv.includes("--help") || argv.includes("-h") || names.length === 0) {
        out.println(USAGE);
        return;
    }

    const invalid = names.filter((name) => !ITEM_NAME.test(name));
    if (invalid.length > 0) {
        throw new Error(`not an Arc item name: ${invalid.join(", ")}`);
    }

    await install(names);
}

if (import.meta.main) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        out.log.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
