import { createHash } from "node:crypto";
import { type Dirent, readdirSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { posix, relative, resolve, sep } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
    noteHeadings,
    type ResolvedAsset,
    renderCodeLines,
    renderMarkdown,
    stripFrontmatter,
} from "@app/dev-dashboard/lib/obsidian/markdown";
import { headingSlug } from "@app/dev-dashboard/lib/obsidian/obsidian-syntax";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { redactSecretsInText } from "@genesiscz/utils/transclude";

const { log } = logger.scoped("share-assets");

export const SHARE_ASSET_MAX_BYTES = 25 * 1024 * 1024;
export const SHARE_ASSET_HASH_RE = /^[0-9a-f]{64}$/;
/** The `note=` key of a linked note's panel URL (`linkedNoteKey`). */
export const SHARE_NOTE_KEY_RE = /^[0-9a-f]{16}$/;

type AssetKind = Exclude<ResolvedAsset["kind"], "page">;

interface AssetType {
    contentType: string;
    kind: AssetKind;
    /** highlight.js language for a code file. */
    language?: string;
}

const TEXT_PLAIN = "text/plain; charset=utf-8";

const CODE_LANGUAGES: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".py": "python",
    ".sh": "bash",
    ".bash": "bash",
    ".zsh": "bash",
    ".swift": "swift",
    ".go": "go",
    ".rs": "rust",
    ".rb": "ruby",
    ".java": "java",
    ".kt": "kotlin",
    ".php": "php",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".m": "objectivec",
    ".css": "css",
    ".html": "xml",
    ".xml": "xml",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "ini",
    ".ini": "ini",
    ".sql": "sql",
    ".jsonl": "json",
    ".txt": "plaintext",
    ".log": "plaintext",
};

const CODE_WINDOW_LINES = 400;
const CODE_CONTEXT_LINES = 40;

const ASSET_TYPES: Record<string, AssetType> = {
    ".md": { contentType: "text/markdown; charset=utf-8", kind: "markdown" },
    ...Object.fromEntries(
        Object.entries(CODE_LANGUAGES).map(([ext, language]) => [
            ext,
            { contentType: TEXT_PLAIN, kind: "code" as const, language },
        ])
    ),
    ".webp": { contentType: "image/webp", kind: "image" },
    ".png": { contentType: "image/png", kind: "image" },
    ".jpg": { contentType: "image/jpeg", kind: "image" },
    ".jpeg": { contentType: "image/jpeg", kind: "image" },
    ".gif": { contentType: "image/gif", kind: "image" },
    ".avif": { contentType: "image/avif", kind: "image" },
    ".svg": { contentType: "image/svg+xml", kind: "image" },
    ".json": { contentType: "application/json; charset=utf-8", kind: "json" },
    // Obsidian's embeddable audio, video and PDF formats.
    ".mp3": { contentType: "audio/mpeg", kind: "audio" },
    ".m4a": { contentType: "audio/mp4", kind: "audio" },
    ".wav": { contentType: "audio/wav", kind: "audio" },
    ".ogg": { contentType: "audio/ogg", kind: "audio" },
    ".flac": { contentType: "audio/flac", kind: "audio" },
    ".3gp": { contentType: "audio/3gpp", kind: "audio" },
    ".mp4": { contentType: "video/mp4", kind: "video" },
    ".mov": { contentType: "video/quicktime", kind: "video" },
    ".webm": { contentType: "video/webm", kind: "video" },
    ".ogv": { contentType: "video/ogg", kind: "video" },
    ".mkv": { contentType: "video/x-matroska", kind: "video" },
    ".pdf": { contentType: "application/pdf", kind: "pdf" },
};

const MEDIA_KINDS = new Set<AssetKind>(["image", "audio", "video", "pdf"]);

/** A file the page shows as itself (picture, player, PDF viewer) and serves as bytes, never in a side panel. */
export function isMediaKind(kind: AssetKind): boolean {
    return MEDIA_KINDS.has(kind);
}

const SKIPPED_DIRS = new Set(["node_modules"]);

export interface ShareAsset {
    hash: string;
    /** Real path on disk, proven to sit inside the vault's real root. */
    absPath: string;
    vaultPath: string;
    name: string;
    kind: AssetKind;
    contentType: string;
    language?: string;
}

export interface ShareAssetIndex {
    /** Raw reference text as the note wrote it (`../artifacts/x.webp`) to the asset. */
    byTarget: Map<string, ShareAsset>;
    byHash: Map<string, ShareAsset>;
    /**
     * The images each linked note references itself, by the note's `linkedNoteKey`, then by the reference as that
     * note wrote it. One level deep and images only (Martin, 2026-11-09, decision 50 a): a linked note's side panel and
     * its `![[note]]` show its pictures, while its links stay text. They are served by hash like every other asset.
     * The key names the note's file, not its bytes: two notes with the same text in two folders find different
     * pictures under the same `![[shot.png]]`.
     */
    linkedImages: Map<string, Map<string, ShareAsset>>;
    /** Real path of the shared note itself (`isSharedNote`). */
    sharedNote: string;
}

/** The path the share pages live under: `/share` on the Mac's dashboard, any one segment on a share server (`/md`). */
export const DEFAULT_SHARE_PAGE_PATH = "/share";

export function shareAssetUrl(slug: string, hash: string, pagePath = DEFAULT_SHARE_PAGE_PATH): string {
    return `${pagePath}/${encodeURIComponent(slug)}?asset=${hash}`;
}

/**
 * True when `asset` is the shared note itself. The real paths are compared, not the vault paths: on macOS a composed
 * link opens a file whose name the disk keeps decomposed, so the two spellings name one file, while a file system that
 * keeps both spellings as two files gives two real paths.
 */
export function isSharedNote(index: ShareAssetIndex, asset: ShareAsset): boolean {
    return asset.absPath === index.sharedNote;
}

/** A linked note's key in `linkedImages` and in its panel URL: its real path, hashed, so the URL names no folder. */
export function linkedNoteKey(asset: ShareAsset): string {
    return hashAsset(Buffer.from(asset.absPath, "utf8")).slice(0, 16);
}

/**
 * The query that opens `asset` in the side panel: `asset=<hash>`, plus `note=<linkedNoteKey>` for a linked note that
 * shows images of its own, because the hash names its bytes and two notes with the same bytes can show other pictures.
 */
export function assetPanelQuery(index: ShareAssetIndex, asset: ShareAsset): string {
    const key = asset.kind === "markdown" ? linkedNoteKey(asset) : null;

    return key !== null && index.linkedImages.has(key) ? `asset=${asset.hash}&note=${key}` : `asset=${asset.hash}`;
}

/**
 * Every asset reference the renderer will ask about. It runs the real renderer with a recording
 * resolver, so a reference inside a code block is skipped exactly as the rendered page skips it.
 */
export function collectAssetTargets(source: string): string[] {
    const targets = new Set<string>();

    renderMarkdown(source, {
        resolveWikilink: () => null,
        resolveAsset: (target) => {
            targets.add(target);

            return null;
        },
    });

    return [...targets];
}

/** The highlight.js language of a source file, or null when the path is not one. */
export function codeLanguageFor(path: string): string | null {
    return CODE_LANGUAGES[posix.extname(path).toLowerCase()] ?? null;
}

/** `text` as one fenced block, with a fence longer than any backtick run inside it. */
export function fencedCode(text: string, language: string): string {
    const body = text.replace(/\n$/, "");
    const longestRun = (body.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0);
    const fence = "`".repeat(Math.max(3, longestRun + 1));

    return `${fence}${language}\n${body}\n${fence}\n`;
}

function assetTypeFor(path: string): AssetType | null {
    return ASSET_TYPES[posix.extname(path).toLowerCase()] ?? null;
}

/** `#L35` or `#L35-L40` on a reference, as a 1-based inclusive range. */
export function lineRangeOf(target: string): { start: number; end: number } | null {
    const match = /#L(\d{1,7})(?:-L?(\d{1,7}))?$/.exec(target.trim());

    if (!match) {
        return null;
    }

    const start = Number(match[1]);
    const end = match[2] ? Math.max(start, Number(match[2])) : start;

    return { start, end };
}

/**
 * The vault-relative path a reference names. A `file://` URL counts only when it points inside the
 * vault, and it names exactly one file. Anything else goes through Obsidian's lookup, and a name
 * without a known extension is a note (`[[wrapup-body]]` is `wrapup-body.md`).
 */
function parseTarget(target: string, vaultRoots: string[]): { path: string; exact: boolean } | null {
    if (/^file:/i.test(target.trim())) {
        let absolute: string;

        try {
            absolute = fileURLToPath(target.trim().replace(/#.*$/, ""));
        } catch (err) {
            log.debug({ target, err }, "file: reference is not a valid file URL");

            return null;
        }

        for (const root of vaultRoots) {
            const rel = relative(root, absolute);

            if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep) && !rel.includes("\0")) {
                return { path: rel.split(sep).join("/"), exact: true };
            }
        }

        return null;
    }

    const cleaned = cleanTarget(target);

    if (!cleaned || cleaned.endsWith("/")) {
        return null;
    }

    return { path: assetTypeFor(cleaned) ? cleaned : `${cleaned}.md`, exact: false };
}

function cleanTarget(target: string): string {
    let cleaned = target.trim().replace(/[#?].*$/, "");

    try {
        cleaned = decodeURIComponent(cleaned);
    } catch {
        log.debug({ target }, "asset target is not URI-encoded, using it verbatim");
    }

    return cleaned.replace(/\\/g, "/");
}

/** A vault-relative candidate, or null when normalisation leaves the vault. */
function vaultRelative(path: string): string | null {
    const normalized = posix.normalize(path).replace(/^\/+/, "");

    if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("\0")) {
        return null;
    }

    return normalized;
}

const OBSIDIAN_APP_CONFIG = ".obsidian/app.json";

async function readAttachmentFolder(vaultRoot: string, reads?: VaultReadLog): Promise<string | null> {
    try {
        const config: unknown = SafeJSON.parse(await readFile(resolve(vaultRoot, OBSIDIAN_APP_CONFIG), "utf8"));

        if (typeof config === "object" && config !== null && "attachmentFolderPath" in config) {
            return typeof config.attachmentFolderPath === "string" ? config.attachmentFolderPath : null;
        }

        return null;
    } catch (err) {
        log.debug({ err }, "no readable .obsidian/app.json, skipping the attachment folder rule");

        if (mayPass(err)) {
            reads?.failed(OBSIDIAN_APP_CONFIG);
        }

        return null;
    }
}

function attachmentDir(setting: string | null, noteDir: string): string | null {
    if (setting === null) {
        return null;
    }

    if (setting === "/" || setting === "") {
        return "";
    }

    if (setting === "." || setting.startsWith("./")) {
        return posix.join(noteDir, setting);
    }

    return setting;
}

/** Every file of the vault a reference can name, by its file name, in the order of the walk. */
export type VaultFiles = ReadonlyMap<string, readonly string[]>;

/** Folders read between two yields to the event loop, so the dashboard keeps answering during a walk. */
const FOLDERS_PER_YIELD = 256;

/**
 * One walk of the vault. The reads are synchronous: an async `readdir` per folder costs several times the CPU
 * (`share sync` spent a third of its time there).
 */
export async function listVaultFiles(vaultRoot: string): Promise<VaultFiles> {
    const files = new Map<string, string[]>();
    let folders = 0;

    async function walk(rel: string): Promise<void> {
        let items: Dirent[];

        if (++folders % FOLDERS_PER_YIELD === 0) {
            await nextTick();
        }

        try {
            items = readdirSync(resolve(vaultRoot, rel), { withFileTypes: true });
        } catch (err) {
            // An unreadable folder (EACCES, a folder removed mid-walk) only hides its files; the page renders.
            log.debug({ err, rel }, "share assets: skipping an unreadable vault folder");
            return;
        }

        for (const item of items) {
            if (item.name.startsWith(".") || SKIPPED_DIRS.has(item.name)) {
                continue;
            }

            const child = rel ? `${rel}/${item.name}` : item.name;

            if (item.isDirectory()) {
                await walk(child);
            } else if (item.isFile() && assetTypeFor(item.name)) {
                const same = files.get(item.name);

                if (same) {
                    same.push(child);
                } else {
                    files.set(item.name, [child]);
                }
            }
        }
    }

    await walk("");

    return files;
}

export function pickVaultWideMatch(files: VaultFiles, target: string, noteDir: string): string | null {
    const suffix = target.replace(/^(\.\.?\/)+/, "");
    const matches = (files.get(posix.basename(suffix)) ?? []).filter(
        (file) => !suffix.includes("/") || file === suffix || file.endsWith(`/${suffix}`)
    );

    if (matches.length === 0) {
        return null;
    }

    const sameDir = matches.find((file) => posix.dirname(file) === (noteDir || "."));

    return sameDir ?? matches.sort((a, b) => a.length - b.length)[0];
}

function isInside(root: string, full: string): boolean {
    return full === root || full.startsWith(`${root}${sep}`);
}

/** One lookup of a name through the whole vault: what was asked, from which folder, and the file it chose. */
export interface VaultSearch {
    target: string;
    fromDir: string;
    match: string | null;
}

/**
 * Hears every question an index build asks the vault, so a caller can prove later that each answer is still the same.
 * `file` is told a path BEFORE it is read, also when nothing is there: a file that appears at an earlier place of the
 * lookup order changes the answer.
 */
export interface VaultReadLog {
    file(vaultPath: string): void;
    search(search: VaultSearch): void;
    /** A read that may answer differently next time with the same file on disk (an I/O error, a file being replaced). */
    failed(vaultPath: string): void;
}

/** The answers of the file system that mean "no file here"; every other error may pass by itself. */
const ABSENT_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);

function mayPass(err: unknown): boolean {
    return err instanceof Error && "code" in err && typeof err.code === "string" && !ABSENT_CODES.has(err.code);
}

/** Load one candidate, or null when it is missing, too big, not a file, or its real path leaves the vault. */
async function loadCandidate(
    vaultRoot: string,
    vaultReal: string,
    rel: string,
    reads?: VaultReadLog
): Promise<{ absPath: string; bytes: Buffer } | null> {
    const lexical = resolve(vaultRoot, rel);

    if (!isInside(resolve(vaultRoot), lexical)) {
        return null;
    }

    reads?.file(rel);

    try {
        const absPath = await realpath(lexical);

        if (!isInside(vaultReal, absPath)) {
            log.warn({ rel }, "share asset resolves outside the vault, refusing it");

            return null;
        }

        const info = await stat(absPath);

        if (!info.isFile() || info.size > SHARE_ASSET_MAX_BYTES) {
            return null;
        }

        return { absPath, bytes: await readFile(absPath) };
    } catch (err) {
        // A place of the lookup order with no file is the normal answer; a reference nothing answers is logged once
        // by the index build.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            log.debug({ rel, err }, "share asset candidate is not readable");
        }

        if (mayPass(err)) {
            reads?.failed(rel);
        }

        return null;
    }
}

export function hashAsset(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Resolve every file the note references, with Obsidian's lookup order: next to the note (relative
 * paths included), the vault root, the configured attachment folder, then any file in the vault
 * with that name. Only these files are ever served, and only by their content hash.
 */
export async function buildShareAssetIndex(options: {
    vaultRoot: string;
    notePath: string;
    source: string;
    /** The vault's files, when several notes share one walk; a build of its own walks when a lookup needs it. */
    vaultFiles?: () => Promise<VaultFiles>;
    reads?: VaultReadLog;
}): Promise<ShareAssetIndex> {
    const { vaultRoot, notePath, source, reads } = options;
    const vaultReal = await realpath(resolve(vaultRoot));
    const noteDir = posix.dirname(notePath) === "." ? "" : posix.dirname(notePath);
    // The note was just read, so it resolves; the lexical path is only a fallback for a file removed since.
    const sharedNote = await realpath(resolve(vaultRoot, notePath)).catch(() => resolve(vaultReal, notePath));
    const index: ShareAssetIndex = { byTarget: new Map(), byHash: new Map(), linkedImages: new Map(), sharedNote };
    const vaultRoots = [...new Set([resolve(vaultRoot), vaultReal])];
    const targets = collectAssetTargets(source);

    if (targets.length === 0) {
        return index;
    }

    reads?.file(OBSIDIAN_APP_CONFIG);
    const attachSetting = await readAttachmentFolder(vaultRoot, reads);
    let walked: Promise<VaultFiles> | undefined;
    const vaultFiles =
        options.vaultFiles ??
        (() => {
            walked ??= listVaultFiles(vaultRoot);
            return walked;
        });

    /** The asset `target` names, looked up as Obsidian does from a note in `fromDir`; `only` limits the kinds. */
    const resolveTarget = async (target: string, fromDir: string, only?: AssetKind): Promise<ShareAsset | null> => {
        const parsed = parseTarget(target, vaultRoots);
        const type = parsed ? assetTypeFor(parsed.path) : null;

        if (!parsed || !type || (only !== undefined && type.kind !== only)) {
            return null;
        }

        const cleaned = parsed.path;
        const attachDir = attachmentDir(attachSetting, fromDir);
        const candidates = (
            parsed.exact
                ? [cleaned]
                : [
                      posix.join(fromDir, cleaned),
                      cleaned,
                      attachDir === null ? null : posix.join(attachDir, posix.basename(cleaned)),
                  ]
        )
            .map((candidate) => (candidate === null ? null : vaultRelative(candidate)))
            .filter((candidate): candidate is string => candidate !== null);

        let found: { rel: string; absPath: string; bytes: Buffer } | null = null;

        for (const rel of new Set(candidates)) {
            const loaded = await loadCandidate(vaultRoot, vaultReal, rel, reads);

            if (loaded) {
                found = { rel, ...loaded };
                break;
            }
        }

        if (!found && !parsed.exact) {
            const match = pickVaultWideMatch(await vaultFiles(), cleaned, fromDir);
            reads?.search({ target: cleaned, fromDir, match });
            const loaded = match ? await loadCandidate(vaultRoot, vaultReal, match, reads) : null;

            if (match && loaded) {
                found = { rel: match, ...loaded };
            }
        }

        if (!found) {
            log.debug({ notePath, fromDir, target }, "share asset reference did not resolve");
            return null;
        }

        return {
            hash: hashAsset(found.bytes),
            absPath: found.absPath,
            vaultPath: found.rel,
            name: posix.basename(found.rel),
            kind: type.kind,
            contentType: type.contentType,
            language: type.language,
        };
    };

    for (const target of targets) {
        const asset = await resolveTarget(target, noteDir);

        if (asset) {
            index.byTarget.set(target, asset);
            index.byHash.set(asset.hash, asset);
        }
    }

    // One level deeper, images only: what each linked note shows of its own, found from that note's folder.
    const linkedNotes = new Map(
        [...index.byTarget.values()]
            .filter((asset) => asset.kind === "markdown" && !isSharedNote(index, asset))
            .map((asset) => [linkedNoteKey(asset), asset])
    );

    for (const [key, linked] of linkedNotes) {
        const loaded = await loadCandidate(vaultRoot, vaultReal, linked.vaultPath, reads);

        if (!loaded || hashAsset(loaded.bytes) !== linked.hash) {
            continue;
        }

        const fromDir = posix.dirname(linked.vaultPath) === "." ? "" : posix.dirname(linked.vaultPath);
        const images = new Map<string, ShareAsset>();

        for (const target of collectAssetTargets(redactSecretsInText(loaded.bytes.toString("utf8")))) {
            const asset = await resolveTarget(target, fromDir, "image");

            if (asset) {
                images.set(target, asset);
                index.byHash.set(asset.hash, asset);
            }
        }

        if (images.size > 0) {
            index.linkedImages.set(key, images);
        }
    }

    log.debug(
        {
            notePath,
            targets: targets.length,
            resolved: index.byHash.size,
            linkedImages: [...index.linkedImages.values()].reduce((sum, images) => sum + images.size, 0),
        },
        "share asset index built"
    );

    return index;
}

/**
 * How a linked note's panel or `![[note]]` resolves its references: only its own images (`linkedImages` under
 * `noteKey`), at the URL `url` gives (the live page's hash URL, or a saved page's `data:` URL); everything else stays
 * text.
 */
export function linkedImageResolver(options: {
    index: ShareAssetIndex;
    noteKey: string;
    url: (asset: ShareAsset) => string | null;
}): (target: string) => ResolvedAsset | null {
    const { index, noteKey, url } = options;
    const images = index.linkedImages.get(noteKey);

    return (target) => {
        const asset = images?.get(target);
        const href = asset ? url(asset) : null;

        return asset && href ? { url: href, kind: "image", name: asset.name } : null;
    };
}

/**
 * The servable body for a hash the index knows. The file is re-read, re-checked against the vault
 * root and re-hashed, so a file swapped for a symlink or edited after indexing is refused rather than
 * served under a hash it no longer has. The hash names the file on disk; a text asset's body has its
 * secrets masked here, before any caller (panel, raw, JSON fetch) can see it.
 */
export async function readShareAsset(options: {
    index: ShareAssetIndex;
    hash: string;
    read: ShareAssetReader;
}): Promise<{ asset: ShareAsset; body: Buffer } | null> {
    const { index, hash, read } = options;

    if (!SHARE_ASSET_HASH_RE.test(hash)) {
        return null;
    }

    const asset = index.byHash.get(hash);

    if (!asset) {
        return null;
    }

    const body = await read(asset);

    return body ? { asset, body } : null;
}

/** The servable body of one indexed asset: masked like the page shows it, or null when it changed or is gone. */
export type ShareAssetReader = (asset: ShareAsset) => Promise<Buffer | null>;

/** Reads each asset from its own path in the vault (`readIndexedAsset`). */
export function vaultAssetReader(vaultRoot: string, reads?: VaultReadLog): ShareAssetReader {
    return (asset) => readIndexedAsset(vaultRoot, asset, reads);
}

/**
 * The servable body of this exact asset: its own path re-read, re-checked and re-hashed, masked by its own kind.
 * Two paths with the same bytes share a hash, so a caller that holds the asset reads it here rather than by hash.
 */
async function readIndexedAsset(vaultRoot: string, asset: ShareAsset, reads?: VaultReadLog): Promise<Buffer | null> {
    const loaded = await loadCandidate(vaultRoot, await realpath(resolve(vaultRoot)), asset.vaultPath);

    if (!loaded || hashAsset(loaded.bytes) !== asset.hash) {
        reads?.failed(asset.vaultPath);
        return null;
    }

    // An SVG is XML text: it is masked like the other text assets. The hash still names the bytes on disk.
    if (isMediaKind(asset.kind) && !asset.vaultPath.toLowerCase().endsWith(".svg")) {
        return loaded.bytes;
    }

    return Buffer.from(redactSecretsInText(loaded.bytes.toString("utf8")), "utf8");
}

/** Pretty JSON as a ```json fence rendered by the note renderer, or the raw text when it does not parse. */
export function renderJsonAssetHtml(text: string): string {
    let body = text;

    try {
        body = SafeJSON.stringify(SafeJSON.parse(text, { strict: true }), null, 2);
    } catch (err) {
        log.debug({ err }, "json asset does not parse, showing it verbatim");
    }

    return renderMarkdown(fencedCode(body, "json"), { resolveWikilink: () => null }).html;
}

/**
 * A referenced note, rendered for the side panel. Its links and embeds stay text, so the panel never reaches a note or
 * file the shared note did not reference itself; its own images show when `resolveImage` names them
 * (`linkedImageResolver`).
 */
export function renderMarkdownAssetHtml(text: string, resolveImage?: (target: string) => ResolvedAsset | null): string {
    return renderMarkdown(text, {
        resolveWikilink: () => null,
        inertLocalLinks: true,
        lineAnchors: true,
        resolveAsset: resolveImage,
    }).html;
}

/** A window of at most CODE_WINDOW_LINES lines, starting a little above the requested range. */
export function renderCodeAssetHtml(options: {
    text: string;
    language: string;
    lines: { start: number; end: number } | null;
}): string {
    const { text, language, lines } = options;
    const all = text.replace(/\n$/, "").split("\n");
    const first = lines ? Math.max(1, Math.min(lines.start, all.length) - CODE_CONTEXT_LINES) : 1;
    const last = Math.min(all.length, first + CODE_WINDOW_LINES - 1);
    const code = renderCodeLines({
        code: all.slice(first - 1, last).join("\n"),
        language,
        firstLine: first,
        hit: lines ?? undefined,
    });
    const windowNote =
        first > 1 || last < all.length
            ? `<p class="dd-code-window">Lines ${first} to ${last} of ${all.length}</p>`
            : "";

    return `${windowNote}${code}`;
}

/**
 * The folder and file name a download is saved under, from the note's title: no path separator, none of the
 * characters Windows refuses, no control character, and never dots alone, so a note named `...md` cannot
 * put the ZIP's folder at `..`.
 */
export function downloadBaseName(title: string): string {
    const cleaned = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").replace(/^[\s.]+|[\s.]+$/g, "");

    return cleaned || "note";
}

export const SHARE_BUNDLE_MAX_BYTES = 200 * 1024 * 1024;

function commonDir(paths: string[]): string {
    const dirs = paths.map((path) => {
        const dir = posix.dirname(path);

        return dir === "." ? [] : dir.split("/");
    });
    const [first = [], ...rest] = dirs;
    let length = first.length;

    for (const dir of rest) {
        let same = 0;

        while (same < length && same < dir.length && dir[same] === first[same]) {
            same++;
        }

        length = same;
    }

    return first.slice(0, length).join("/");
}

/**
 * The masked bytes of `assets`, read one after another, each from its own path. A file that changed since
 * indexing is skipped and counted. Returns null as soon as `startBytes` plus the bodies exceed
 * `SHARE_BUNDLE_MAX_BYTES`.
 */
async function readAssetBodies(options: {
    read: ShareAssetReader;
    assets: Iterable<ShareAsset>;
    startBytes: number;
    what: string;
}): Promise<{ bodies: Map<ShareAsset, Buffer>; skipped: number; total: number } | null> {
    const { read, assets, what } = options;
    const bodies = new Map<ShareAsset, Buffer>();
    let total = options.startBytes;
    let skipped = 0;

    if (total > SHARE_BUNDLE_MAX_BYTES) {
        return null;
    }

    for (const asset of assets) {
        const body = await read(asset);

        if (!body) {
            log.warn({ asset: asset.vaultPath }, `${what} skipped an attachment that changed`);
            skipped++;
            continue;
        }

        total += body.length;

        if (total > SHARE_BUNDLE_MAX_BYTES) {
            log.warn({ total }, `${what} is over the size limit`);
            return null;
        }

        bodies.set(asset, body);
    }

    return { bodies, skipped, total };
}

/**
 * Every file the share carries besides the note itself: what the note references, and the images its linked notes
 * show, so an unzipped linked note still shows its pictures. One entry per name the notes use: a symlink alias keeps
 * its own entry, so its link still works after unzipping, while two spellings of one name for one file (a composed
 * link to a decomposed file name) count and zip once.
 */
export function shareAttachments(index: ShareAssetIndex): ShareAsset[] {
    const byEntry = new Map<string, ShareAsset>();
    const linkedImages = [...index.linkedImages.values()].flatMap((images) => [...images.values()]);

    for (const asset of [...index.byTarget.values(), ...linkedImages]) {
        const entry = `${asset.absPath}\0${asset.vaultPath.normalize("NFC")}`;

        if (!isSharedNote(index, asset) && !byEntry.has(entry)) {
            byEntry.set(entry, asset);
        }
    }

    return [...byEntry.values()];
}

/**
 * The shared note and every file it references, as zip entries under one folder named after the note.
 * Paths keep their layout below the deepest folder they all share, so relative links and wikilinks in the
 * note still resolve after unzipping. Every attachment goes through `readShareAsset`, so the zip holds the
 * same masked bytes the page serves; one that changed since indexing is left out. Returns null when the
 * files together exceed `SHARE_BUNDLE_MAX_BYTES`.
 */
export async function buildShareBundle(options: {
    read: ShareAssetReader;
    index: ShareAssetIndex;
    notePath: string;
    noteText: string;
    folderName: string;
}): Promise<{ entries: Array<{ name: string; data: Uint8Array }>; skipped: number } | null> {
    const { index, notePath, noteText, folderName } = options;

    const noteData = new TextEncoder().encode(noteText);
    const read = await readAssetBodies({
        read: options.read,
        assets: shareAttachments(index),
        startBytes: noteData.length,
        what: "share bundle",
    });

    if (!read) {
        return null;
    }

    const { skipped, total } = read;
    const files: Array<{ vaultPath: string; data: Uint8Array }> = [
        { vaultPath: notePath, data: noteData },
        ...[...read.bodies].map(([asset, data]) => ({ vaultPath: asset.vaultPath, data })),
    ];

    const base = commonDir(files.map((file) => file.vaultPath));
    const strip = base === "" ? 0 : base.length + 1;
    const entries = files.map((file) => ({ name: `${folderName}/${file.vaultPath.slice(strip)}`, data: file.data }));

    log.debug({ notePath, files: entries.length, skipped, total }, "share bundle built");

    return { entries, skipped };
}

/**
 * The side-panel body for a text asset; `lines` narrows a code file to a window around the range, and `resolveImage`
 * shows a note's own images (`linkedImageResolver`).
 */
export function renderShareAssetFragment(options: {
    asset: ShareAsset;
    text: string;
    lines: { start: number; end: number } | null;
    resolveImage?: (target: string) => ResolvedAsset | null;
}): string {
    const { asset, text, lines, resolveImage } = options;

    if (asset.kind === "json") {
        return renderJsonAssetHtml(text);
    }

    if (asset.kind === "markdown") {
        return renderMarkdownAssetHtml(text, resolveImage);
    }

    return renderCodeAssetHtml({ text, language: asset.language ?? "plaintext", lines });
}

/** Key of one embedded panel: the chip's base URL and its line range, as the page script builds it. */
export function embeddedPanelKey(baseUrl: string, lines: { start: number; end: number } | null): string {
    return `${baseUrl}|${lines ? `${lines.start}-${lines.end}` : ""}`;
}

export interface ShareEmbed {
    /** Media hash (image, audio, video, PDF) to a `data:` URL holding the bytes the page would serve. */
    media: Map<string, string>;
    /** `embeddedPanelKey` to the rendered panel body and the hash of its raw file in `raws`. */
    panels: Record<string, { html: string; raw: string }>;
    /** Asset hash to a `data:` URL of the raw file, held once however many line ranges a note links to it. */
    raws: Record<string, string>;
}

/** The part of an embed a saved page carries as JSON: the panels and the raw files they share. */
export type ShareEmbedPanels = Pick<ShareEmbed, "panels" | "raws">;

function dataUrl(contentType: string, body: Buffer): string {
    return `data:${contentType.replace(/\s+/g, "")};base64,${body.toString("base64")}`;
}

/**
 * Everything a saved copy of the share page needs offline: each media file as a `data:` URL, and each text
 * asset pre-rendered once per line range the note links to. `panelBase(asset)` is the chip URL without
 * its `#L` fragment. Bodies come from `readShareAsset`, so they are masked; a changed file is left out.
 * Returns null when the files together exceed `SHARE_BUNDLE_MAX_BYTES`.
 */
export async function buildShareEmbed(options: {
    read: ShareAssetReader;
    index: ShareAssetIndex;
    panelBase: (asset: ShareAsset) => string;
    sourceBytes: number;
}): Promise<ShareEmbed | null> {
    const { index, panelBase, sourceBytes } = options;
    const embed: ShareEmbed = { media: new Map(), panels: {}, raws: {} };
    const read = await readAssetBodies({
        read: options.read,
        assets: index.byHash.values(),
        startBytes: sourceBytes,
        what: "share embed",
    });

    if (!read) {
        return null;
    }

    const { total } = read;
    const bodies = new Map<string, Buffer>();

    for (const [asset, body] of read.bodies) {
        bodies.set(asset.hash, body);

        if (isMediaKind(asset.kind)) {
            embed.media.set(asset.hash, dataUrl(asset.contentType, body));
        }
    }

    for (const [target, asset] of index.byTarget) {
        const body = bodies.get(asset.hash);

        if (!body || isMediaKind(asset.kind)) {
            continue;
        }

        const lines = lineRangeOf(target);
        const key = embeddedPanelKey(panelBase(asset), lines);
        embed.raws[asset.hash] ??= dataUrl(asset.contentType, body);
        embed.panels[key] ??= {
            html: renderShareAssetFragment({
                asset,
                text: body.toString("utf8"),
                lines,
                resolveImage: linkedImageResolver({
                    index,
                    noteKey: linkedNoteKey(asset),
                    url: (image) => embed.media.get(image.hash) ?? null,
                }),
            }),
            raw: asset.hash,
        };
    }

    log.debug({ media: embed.media.size, panels: Object.keys(embed.panels).length, total }, "share embed built");

    return embed;
}

/**
 * The part of a note an embed shows: the whole body without frontmatter, the section under `#Heading`
 * (until the next heading of the same or a higher level), or the block that ends in `^id`.
 */
export function noteSection(text: string, fragment: string): string {
    const body = stripFrontmatter(text);

    if (!fragment) {
        return body;
    }

    if (fragment.startsWith("^")) {
        const lines = body.split("\n");
        const end = lines.findIndex((line) => line.trimEnd().endsWith(` ${fragment}`) || line.trim() === fragment);

        if (end === -1) {
            return "";
        }

        let start = end;

        while (start > 0 && lines[start - 1].trim() !== "") {
            start--;
        }

        return lines.slice(start, end + 1).join("\n");
    }

    const wanted = headingSlug(fragment);
    const headings = noteHeadings(body);
    const index = headings.findIndex((heading) => headingSlug(heading.text) === wanted);

    if (index === -1) {
        return "";
    }

    const start = headings[index];
    const next = headings.slice(index + 1).find((heading) => heading.depth <= start.depth);
    // Lines as marked counts them (`\r\n` and a lone `\r` both end one), each with its own line ending.
    const cut = body
        .split(/(?<=\n|\r(?!\n))/)
        .slice(start.line, next?.line)
        .join("");

    return next ? cut.replace(/\n$/, "") : cut;
}

/** An embedded note or section, rendered like the side panel: its own links, images and embeds stay text. */
export function renderTransclusionHtml(options: {
    text: string;
    fragment: string;
    idPrefix?: string;
    /** The note's own images (`linkedImageResolver`); without it they stay text. */
    resolveImage?: (target: string) => ResolvedAsset | null;
}): string {
    const { text, fragment, idPrefix = "", resolveImage } = options;
    const section = noteSection(text, fragment);

    if (!section.trim()) {
        return `<p class="dd-md-transclusion-missing">${fragment ? "This section is not in the note." : "The note is empty."}</p>`;
    }

    return renderMarkdown(section, {
        resolveWikilink: () => null,
        inertLocalLinks: true,
        idPrefix,
        resolveAsset: resolveImage,
    }).html;
}
