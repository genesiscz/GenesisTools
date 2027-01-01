import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runFaceProcess } from "@app/recorder/lib/library";
import { renderLooks } from "@app/recorder/lib/style-render";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { deepMerge, isObject } from "@genesiscz/utils/object";
import { addFont, listOwnFonts, removeFont } from "@genesiscz/utils/recording-editor/style-library/fonts";
import { stylePictures } from "@genesiscz/utils/recording-editor/style-library/pictures";
import {
    copyStyle,
    exportStyle,
    forgetStyle,
    getStyle,
    importStyle,
    listStyles,
    restoreStyle,
    saveStyle,
    styleFontWarnings,
} from "@genesiscz/utils/recording-editor/style-library/store";
import {
    STYLE_KINDS,
    STYLE_USES,
    type Style,
    type StyleSave,
} from "@genesiscz/utils/recording-editor/style-library/types";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { transitionLookSchema } from "@genesiscz/utils/recording-editor/transitions/types";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";

interface SaveFlags {
    from?: string;
    look?: string;
    transition?: string;
    id?: string;
    json?: boolean;
}

/** Runs one command of the library and says a mistake in one line, with exit code 1. */
async function said(work: () => void | Promise<void>): Promise<void> {
    try {
        await work();
    } catch (error) {
        out.printlnErr(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}

const asJson = (flags: { json?: boolean }) => Boolean(flags.json) || isQuietOutput("text");

const fileValue = (path: string): unknown => SafeJSON.parse(readFileSync(resolve(path), "utf8"));

function done(style: Style, flags: { json?: boolean }, verb: string): void {
    const warnings = styleFontWarnings([style]);

    if (asJson(flags)) {
        out.result({ style, ...(warnings.length ? { warnings } : {}) });
        return;
    }

    out.println(`${verb} ${style.id} (revision ${style.revision})`);
    for (const warning of warnings) {
        out.printlnErr(warning);
    }
}

function sourceOfKind<K extends Style["kind"]>(
    from: Style | undefined,
    kind: K
): Extract<Style, { kind: K }> | undefined {
    if (!from) {
        return undefined;
    }

    if (from.kind !== kind) {
        throw new Error(`"${from.id}" is a ${from.kind} style, not a ${kind} one.`);
    }

    return from as Extract<Style, { kind: K }>;
}

/** The fields of the file over the ones of the source, before any default fills a field that the file leaves out. */
const onTopOf = (source: object | undefined, file: unknown): unknown =>
    source && isObject(file) ? deepMerge<Record<string, unknown>>({ ...source }, file) : file;

/** The style that `save` writes: the file that was given, on top of the style it is made from. */
function toSave(title: string, flags: SaveFlags): StyleSave {
    const base = { id: flags.id, title, basedOn: flags.from };
    const from = flags.from ? getStyle(flags.from) : undefined;

    if (flags.from && !from) {
        throw new Error(`No style "${flags.from}".`);
    }

    if (flags.look) {
        const source = sourceOfKind(from, "text")?.look;
        return { ...base, kind: "text", look: textLookSchema.parse(onTopOf(source, fileValue(flags.look))) };
    }

    if (flags.transition) {
        const source = sourceOfKind(from, "transition")?.transition;
        const file = onTopOf(source, fileValue(flags.transition));
        return { ...base, kind: "transition", transition: transitionLookSchema.parse(file) };
    }

    if (!from) {
        throw new Error("Give --from, --look or --transition.");
    }

    return from.kind === "text"
        ? { ...base, kind: "text", uses: from.uses, look: from.look }
        : from.kind === "transition"
          ? { ...base, kind: "transition", transition: from.transition }
          : { ...base, kind: "values", of: from.of, values: from.values };
}

export function register(program: Command): void {
    const styles = program
        .command("styles")
        .description("The library of text styles and transitions, built-in ones and your own");

    styles
        .command("list", { isDefault: true })
        .description("List the styles")
        .option("--kind [kind]", `only styles of one kind: ${STYLE_KINDS.join(", ")}`)
        .option("--use [use]", `only text styles for one place: ${STYLE_USES.join(", ")}`)
        .option("--json", "print the styles with their looks as JSON")
        .action((flags: { kind?: string | true; use?: string | true; json?: boolean }) =>
            said(async () => {
                const asked = { tool: "tools recorder", subcommand: ["styles", "list"] };
                const kind = await pickEnumFlag({ ...asked, flag: "--kind", given: flags.kind, values: STYLE_KINDS });

                if (kind === null) {
                    return;
                }

                const use = await pickEnumFlag({ ...asked, flag: "--use", given: flags.use, values: STYLE_USES });

                if (use === null) {
                    return;
                }

                const list = listStyles({ kind, use });
                const warnings = styleFontWarnings(list);

                if (asJson(flags)) {
                    out.result({ styles: list, ...(warnings.length ? { warnings } : {}) });
                    return;
                }

                const table = createBoxTable(["STYLE", "KIND", "FOR", "OWNER", "TITLE"]);

                for (const style of list) {
                    const uses = style.kind === "text" ? style.uses.join(", ") : "";
                    table.push([style.id, style.kind, uses, style.owner, style.title]);
                }

                out.println(table.toString());
                for (const warning of warnings) {
                    out.printlnErr(warning);
                }
            })
        );

    styles
        .command("show <id>")
        .description("Print one style with its look")
        .action((id: string) =>
            said(() => {
                const style = getStyle(id);

                if (!style) {
                    throw new Error(`No style "${id}".`);
                }

                const warnings = styleFontWarnings([style]);
                out.result({ style, ...(warnings.length ? { warnings } : {}) });
            })
        );

    styles
        .command("save <title>")
        .description("Save an own style; the same id (by default the same title) replaces the one before")
        .option("--from <id>", "the style it is made from")
        .option("--look <file>", "a text look as JSON")
        .option("--transition <file>", "a transition look as JSON")
        .option("--id <id>", "the own style to change")
        .option("--json", "print the style as JSON")
        .action((title: string, flags: SaveFlags) => said(() => done(saveStyle(toSave(title, flags)), flags, "Saved")));

    styles
        .command("copy <id> <title>")
        .description("Make an own copy of a style")
        .option("--json", "print the style as JSON")
        .action((id: string, title: string, flags: { json?: boolean }) =>
            said(() => done(copyStyle(id, title), flags, "Copied to"))
        );

    styles
        .command("forget <id>")
        .description("Take an own style out of the list; edits that have it keep it")
        .action((id: string) =>
            said(() => {
                if (!forgetStyle(id)) {
                    throw new Error(`You have no own style "${id}".`);
                }

                out.println(`Forgot ${id}`);
            })
        );

    styles
        .command("restore <id> <revision>")
        .description("Bring an earlier revision of an own style back")
        .option("--json", "print the style as JSON")
        .action((id: string, revision: string, flags: { json?: boolean }) =>
            said(() => done(restoreStyle(id, Number(revision)), flags, "Restored"))
        );

    styles
        .command("export <id> <file>")
        .description("Write one style to a file for another Mac")
        .action((id: string, path: string) =>
            said(() => {
                exportStyle(id, path);
                out.println(resolve(path));
            })
        );

    styles
        .command("import <file>")
        .description("Take a style of a file in as an own one")
        .option("--json", "print the style as JSON")
        .action((path: string, flags: { json?: boolean }) => said(() => done(importStyle(path), flags, "Imported")));

    const font = styles.command("font").description("Your own font files, used as the bundled ones");

    font.command("add <file>")
        .description("Add a .ttf file of your own to this Mac")
        .requiredOption("--licence <words>", 'your right to use it, in your words ("I bought it", "OFL")')
        .option("--title <title>", "the name of the family; by default the one in the file")
        .option("--json", "print the font as JSON")
        .action((file: string, flags: { licence: string; title?: string; json?: boolean }) =>
            said(() => {
                const added = addFont({ path: file, licence: flags.licence, title: flags.title });

                if (asJson(flags)) {
                    out.result(added);
                    return;
                }

                out.println(`Added ${added.font.title} as ${added.font.family} (weight ${added.font.weight})`);
                for (const warning of added.warnings) {
                    out.printlnErr(warning);
                }
            })
        );

    font.command("list", { isDefault: true })
        .description("List your own fonts")
        .option("--json", "print them as JSON")
        .action((flags: { json?: boolean }) =>
            said(() => {
                const fonts = listOwnFonts();

                if (asJson(flags)) {
                    out.result({ fonts });
                    return;
                }

                const table = createBoxTable(["FAMILY", "TITLE", "WEIGHT", "ITALIC", "LICENCE"]);

                for (const row of fonts) {
                    table.push([row.family, row.title, String(row.weight), row.italic ? "yes" : "", row.licence]);
                }

                out.println(table.toString());
            })
        );

    font.command("remove <family>")
        .description("Take your own font away; looks that name it are drawn in Inter")
        .option("--json", "print the answer as JSON")
        .action((family: string, flags: { json?: boolean }) =>
            said(() => {
                if (!removeFont(family)) {
                    throw new Error(`You have no own font "${family}".`);
                }

                if (asJson(flags)) {
                    out.result({ removed: true });
                    return;
                }

                out.println(`Removed ${family}`);
            })
        );

    styles
        .command("pictures [ids...]")
        .description("Draw the pictures of text styles with the app, and print where they are")
        .option("--word <word>", "one word of yours in place of the fixed one")
        .action((ids: string[], { word }: { word?: string }) =>
            said(async () => {
                const wanted = ids.length ? ids : listStyles({ kind: "text" }).map((style) => style.id);
                const signal = new AbortController().signal;
                const render = renderLooks(runFaceProcess);
                const pictures = await stylePictures({ ids: wanted, render, signal, word });
                out.result({ pictures });
            })
        );
}
