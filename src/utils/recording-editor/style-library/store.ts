import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync, preserveUnreadableFile } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { underLock } from "@genesiscz/utils/storage/under-lock";
import { fontsOfLook, fontTitle, missingFontWarnings } from "../text-fonts";
import { lookIdSchema, newLookIdSchema, type TextLook, textLookSchema } from "../text-look";
import { builtInStyles } from "./built-in";
import { rememberFontNames } from "./fonts";
import {
    historyFileSchema,
    type LibraryFile,
    libraryFileSchema,
    type Style,
    type StyleBody,
    type StyleKind,
    type StyleSave,
    type StyleUse,
    slugOf,
    styleFileSchema,
    styleSchema,
    styleTitleSchema,
    type TextStyle,
} from "./types";

/** The one library of styles of this Mac: the built-in rows and the person's own, kept under `styles/`. */

const HISTORY_LENGTH = 10;

const libraryPath = () => toolDataDir("styles", "library.json");
const historyPath = (id: string) => toolDataDir("styles", "history", `${lookIdSchema.parse(id)}.json`);

const written = (path: string, value: unknown) => atomicWriteFileSync(path, `${SafeJSON.stringify(value, null, 2)}\n`);

const jsonOf = (path: string): unknown => SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

function readLibrary(): LibraryFile {
    const path = libraryPath();

    if (!existsSync(path)) {
        return { version: 2, styles: [] };
    }

    const parsed = libraryFileSchema.safeParse(jsonOf(path));

    if (!parsed.success) {
        const [issue] = parsed.error.issues;
        throw new Error(`${path} does not fit its schema: ${issue?.path.join(".")} ${issue?.message}`);
    }

    return parsed.data;
}

/** Read, change and write as one step. A file that is no JSON any more is kept aside, because it may be the only copy. */
function changeLibrary<T>(change: (file: LibraryFile) => T): T {
    const path = libraryPath();

    return underLock(path, () => {
        let file: LibraryFile;

        try {
            file = readLibrary();
        } catch (error) {
            if (!(error instanceof SyntaxError)) {
                throw error;
            }

            preserveUnreadableFile(path, error);
            file = { version: 2, styles: [] };
        }

        const result = change(file);
        written(path, libraryFileSchema.parse(file));
        return result;
    });
}

function historyOf(id: string): Style[] {
    const path = historyPath(id);
    return existsSync(path) ? historyFileSchema.parse(jsonOf(path)).revisions : [];
}

/** Keeps what a style was, before it is replaced or forgotten. */
function remember(style: Style): void {
    const revisions = [...historyOf(style.id), style].slice(-HISTORY_LENGTH);
    written(historyPath(style.id), { version: 1, revisions });
}

const builtIn = (id: string) => builtInStyles().find((style) => style.id === id);

export function listStyles(filter: { kind?: StyleKind; use?: StyleUse | string } = {}): Style[] {
    return [...builtInStyles(), ...readLibrary().styles].filter(
        (style) =>
            (!filter.kind || style.kind === filter.kind) &&
            (!filter.use || (style.kind === "text" && style.uses.some((use) => use === filter.use)))
    );
}

export function getStyle(id: string): Style | undefined {
    return builtIn(id) ?? readLibrary().styles.find((style) => style.id === id);
}

function styleOrThrow(id: string): Style {
    const style = getStyle(id);

    if (!style) {
        throw new Error(`No style "${id}".`);
    }

    return style;
}

/** An own id that no style has yet. Ask inside the lock, or another process can take the same one. */
function freeId(title: string, file: LibraryFile): string {
    const taken = new Set([...builtInStyles(), ...file.styles].map((style) => style.id));
    const base = `my-${slugOf(title)}`;
    let id = base;

    for (let n = 2; taken.has(id); n++) {
        id = `${base}-${n}`;
    }

    return id;
}

/** The content of a style, without the record of the library. */
function bodyOf(style: Style): StyleBody {
    switch (style.kind) {
        case "text":
            return { kind: "text", uses: [...style.uses], look: style.look };
        case "transition":
            return { kind: "transition", transition: style.transition };
        case "values":
            return { kind: "values", of: style.of, values: style.values };
    }
}

type LookInput = Extract<StyleBody, { kind: "text" }>["look"] & { from?: unknown };

/** A look of a library style carries the style's title, and no record of where an edit got it. */
function ownLook(look: LookInput, title: string): TextLook {
    const { from: _from, ...rest } = look;
    return textLookSchema.parse({ ...rest, title });
}

/** The own style that a save with no id replaces: the same title, kind and, for values, the same tool. */
function sameTitle(input: StyleSave, title: string, file: LibraryFile): Style | undefined {
    const same = file.styles.filter(
        (style) =>
            style.title === title &&
            style.kind === input.kind &&
            (style.kind !== "values" || input.kind !== "values" || style.of === input.of)
    );
    return same.find((style) => style.id === `my-${slugOf(title)}`) ?? same[0];
}

/** Saves an own style. The same id (by default: the same title) replaces the one before, with the next revision. */
export function saveStyle(input: StyleSave): Style {
    if (input.id === undefined) {
        const title = styleTitleSchema.parse(input.title);
        // Two titles can make the same id (capitals, signs, a long tail), so the title is what decides.
        return storeStyle(input, (file) => sameTitle(input, title, file)?.id ?? freeId(title, file));
    }

    const id = newLookIdSchema.parse(input.id);

    if (builtIn(id)) {
        throw new Error(`"${id}" is built in. Copy it first, and change the copy.`);
    }

    return storeStyle(input, () => id);
}

/** Writes one own style; `idOf` names it while the library is locked. */
function storeStyle(input: StyleSave, idOf: (file: LibraryFile) => string): Style {
    const title = styleTitleSchema.parse(input.title);
    const source = input.basedOn ? styleOrThrow(input.basedOn) : null;

    return changeLibrary((file) => {
        const id = idOf(file);
        const existing = file.styles.find((style) => style.id === id);

        if (existing && existing.kind !== input.kind) {
            throw new Error(`"${id}" is a ${existing.kind} style, not a ${input.kind} one.`);
        }

        const revision = Math.max(existing?.revision ?? 0, ...historyOf(id).map((style) => style.revision)) + 1;
        const record = {
            id,
            title,
            about: existing?.about,
            owner: "own" as const,
            revision,
            basedOn: source ? { id: source.id, revision: source.revision } : (existing?.basedOn ?? null),
            updatedAt: new Date().toISOString(),
        };
        const style = styleSchema.parse(
            input.kind === "text"
                ? {
                      ...record,
                      kind: "text",
                      uses: input.uses ??
                          (existing?.kind === "text" ? existing.uses : null) ??
                          (source?.kind === "text" ? source.uses : null) ?? ["caption", "text"],
                      look: ownLook(input.look, title),
                  }
                : input.kind === "transition"
                  ? { ...record, kind: "transition", transition: { ...input.transition, title } }
                  : { ...record, kind: "values", of: input.of, values: input.values }
        );

        if (existing) {
            remember(existing);
        }

        file.styles = [...file.styles.filter((item) => item.id !== id), style];
        return style;
    });
}

export function copyStyle(id: string, title: string): Style {
    const source = styleOrThrow(id);
    return storeStyle({ title, basedOn: source.id, ...bodyOf(source) }, (file) => freeId(title, file));
}

/** Whether it was there. An edit that uses it keeps its own copy. Its revisions stay, so it can be restored. */
export function forgetStyle(id: string): boolean {
    if (!readLibrary().styles.some((style) => style.id === id)) {
        return false;
    }

    return changeLibrary((file) => {
        const style = file.styles.find((item) => item.id === id);

        if (!style) {
            return false;
        }

        remember(style);
        file.styles = file.styles.filter((item) => item.id !== id);
        return true;
    });
}

/** Brings an earlier revision back, as a new revision. A forgotten style comes back the same way. */
export function restoreStyle(id: string, revision: number): Style {
    const old = historyOf(id).find((style) => style.revision === revision);

    if (!old) {
        const kept = historyOf(id).map((style) => style.revision);
        const say = kept.length ? `Kept are ${kept.join(", ")}.` : "No earlier revision is kept.";
        throw new Error(`No revision ${revision} of "${id}". ${say}`);
    }

    return saveStyle({ id, title: old.title, ...bodyOf(old) });
}

export function exportStyle(id: string, path: string): void {
    const style = styleOrThrow(id);
    const own = style.kind === "text" ? fontsOfLook(style.look).filter((family) => family.startsWith("own-")) : [];
    const fonts = [...new Set(own)].map((family) => ({ family, title: fontTitle(family) }));
    written(resolve(path), {
        kind: "genesis-tools-style",
        version: 1,
        style,
        ...(fonts.length ? { fonts } : {}),
    });
}

/** What to say about the fonts that these styles name and this Mac does not have. */
export const styleFontWarnings = (styles: readonly Style[]): string[] =>
    missingFontWarnings(styles.flatMap((style) => (style.kind === "text" ? [style.look] : [])));

/** The copy of a text style that goes into an edit: it says which style and revision it came from. */
export function lookForEdit(style: TextStyle): TextLook {
    return { ...style.look, from: { style: style.id, revision: style.revision } };
}

/** A style of a file becomes an own one; it never replaces a style that is here. */
export function importStyle(path: string): Style {
    const { style, fonts } = styleFileSchema.parse(jsonOf(resolve(path)));
    rememberFontNames(fonts ?? []);

    return storeStyle(
        {
            title: style.title,
            basedOn: style.basedOn && getStyle(style.basedOn.id) ? style.basedOn.id : undefined,
            ...bodyOf(style),
        },
        (file) => freeId(style.title, file)
    );
}

/** One row of the library that was before this one. */
export interface LegacyStyle {
    id: string;
    title: string;
    look: TextLook;
}

/** The rows of an older library that are not in this one and were never handed over. Writes nothing. */
export function legacyNotAdopted<T extends LegacyStyle>(rows: readonly T[]): T[] {
    const file = readLibrary();
    const seen = new Set([...(file.adopted ?? []), ...file.styles.map((style) => style.id)]);
    return rows.filter((row) => !seen.has(row.id));
}

/** Takes over the rows of an older library as own text styles, once each. Returns how many came. */
export function adoptLegacy(rows: ReadonlyArray<LegacyStyle>): number {
    if (!legacyNotAdopted(rows).length) {
        return 0;
    }

    return changeLibrary((file) => {
        const seen = new Set([...(file.adopted ?? []), ...file.styles.map((style) => style.id)]);
        const news = rows.filter((row) => !seen.has(row.id));

        for (const row of news) {
            file.styles.push(
                styleSchema.parse({
                    id: row.id,
                    title: row.title,
                    owner: "own",
                    revision: 1,
                    basedOn: null,
                    updatedAt: new Date().toISOString(),
                    kind: "text",
                    uses: ["caption", "text"],
                    look: row.look,
                })
            );
        }

        file.adopted = [...(file.adopted ?? []), ...news.map((row) => row.id)];
        return news.length;
    });
}
