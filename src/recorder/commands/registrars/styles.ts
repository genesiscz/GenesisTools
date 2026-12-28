import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runFaceProcess } from "@app/recorder/lib/library";
import { renderLooks } from "@app/recorder/lib/style-render";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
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
import { type Command, Option } from "commander";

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
    if (asJson(flags)) {
        out.result({ style });
        return;
    }

    out.println(`${verb} ${style.id} (revision ${style.revision})`);
}

/** The style that `save` writes: the file that was given, on top of the style it is made from. */
function toSave(title: string, flags: SaveFlags): StyleSave {
    const base = { id: flags.id, title, basedOn: flags.from };

    if (flags.look) {
        return { ...base, kind: "text", look: textLookSchema.parse(fileValue(flags.look)) };
    }

    if (flags.transition) {
        return { ...base, kind: "transition", transition: transitionLookSchema.parse(fileValue(flags.transition)) };
    }

    const from = flags.from ? getStyle(flags.from) : undefined;

    if (!from) {
        throw new Error(flags.from ? `No style "${flags.from}".` : "Give --from, --look or --transition.");
    }

    return from.kind === "text"
        ? { ...base, kind: "text", uses: from.uses, look: from.look }
        : { ...base, kind: "transition", transition: from.transition };
}

export function register(program: Command): void {
    const styles = program
        .command("styles")
        .description("The library of text styles and transitions, built-in ones and your own");

    styles
        .command("list", { isDefault: true })
        .description("List the styles")
        .addOption(new Option("--kind <kind>", "only styles of one kind").choices(STYLE_KINDS))
        .addOption(new Option("--use <use>", "only text styles for one place").choices(STYLE_USES))
        .option("--json", "print the styles with their looks as JSON")
        .action((flags: { kind?: Style["kind"]; use?: string; json?: boolean }) =>
            said(() => {
                const list = listStyles(flags);

                if (asJson(flags)) {
                    out.result({ styles: list });
                    return;
                }

                const table = createBoxTable(["STYLE", "KIND", "FOR", "OWNER", "TITLE"]);

                for (const style of list) {
                    const uses = style.kind === "text" ? style.uses.join(", ") : "";
                    table.push([style.id, style.kind, uses, style.owner, style.title]);
                }

                out.println(table.toString());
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

                out.result({ style });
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
