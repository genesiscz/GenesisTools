import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { CAPTIONS, REMEMBER, setCaptions, styleNamed } from "../lib/caption-choice";
import { FOLLOWS } from "../lib/caption-follow";
import { captionStyles, readStyle, STYLE_CONTROLS, STYLE_GROUPS, STYLE_PARAMS, writeStyle } from "../lib/caption-style";
import { movieOf } from "../lib/clip-proposals";
import { forgetOwnStyle, readOwnStyles, saveOwnStyle } from "../lib/own-styles";
import { checkValues, type EffectParam, type ParamValue, type ParamValues } from "../lib/params";
import { effectOf } from "../lib/tune";

interface CaptionFlags {
    style?: string;
    follow?: string | boolean;
    set: string[];
    remember?: string | boolean;
    json?: boolean;
}

/** A value as it is typed: a number, a switch, "none" for one that is taken back, else words. */
function typedValue(param: EffectParam | undefined, text: string): ParamValue | null {
    if (text === "none" && !(param?.kind === "choice" && param.options.some((option) => option.id === "none"))) {
        return null;
    }

    if (param?.kind === "number") {
        return Number(text);
    }

    return param?.kind === "switch" ? text === "true" || text === "on" : text;
}

/** `color=#30D158 turn=-3` as the values of the controls. */
function changesOf(list: readonly string[], params: readonly EffectParam[]): ParamValues {
    const values = Object.fromEntries(
        list.map((item) => {
            const [id, ...rest] = item.split("=");
            return [
                id,
                typedValue(
                    params.find((param) => param.id === id),
                    rest.join("=")
                ),
            ];
        })
    );
    return checkValues(params, values);
}

const collect = (value: string, before: string[]) => [...before, value];
const FOLLOW_IDS = FOLLOWS.map((follow) => follow.id);

async function pickStyle(): Promise<string | null> {
    const styles = captionStyles(readOwnStyles());

    if (!isInteractive()) {
        out.printlnErr(`Name a style: ${styles.map((style) => style.id).join(", ")}`);
        out.printlnErr(suggestCommand("tools clips", { add: ["--style", "yellow-punch"] }));
        process.exitCode = 1;
        return null;
    }

    const titles = new Map(STYLE_GROUPS.map((group) => [group.id, group.title]));
    return p.select({
        message: "Which style?",
        options: styles.map((style) => ({
            value: style.id,
            label: style.title,
            hint: `${titles.get(style.group)}: ${style.about}`,
        })),
    });
}

export function registerCaptionCommands(program: Command): void {
    program
        .command("captions <movie>")
        .description("give a clip captions in a style, as one change that `tools recorder undo` takes back")
        .option("--style <id>", "a style of `tools clips styles`")
        .option("--follow [where]", `where they stand: ${FOLLOW_IDS.join(", ")}`)
        .option(
            "--set <control=value>",
            "change a control of the style, again for each one; none takes it back",
            collect,
            []
        )
        .option("--remember [for]", "clip (this one only), creator (each new clip of this streamer) or all")
        .option("--json", "print the proposal of the captions as JSON")
        .action(async (value: string, flags: CaptionFlags) => {
            const movie = movieOf(value);
            const at = { tool: "tools clips", subcommand: ["captions", value] };
            const follow = await pickEnumFlag({ ...at, flag: "--follow", given: flags.follow, values: FOLLOW_IDS });
            const remember = await pickEnumFlag({
                ...at,
                flag: "--remember",
                given: flags.remember,
                values: REMEMBER,
                fallback: "clip",
            });

            if (follow === null || remember === null) {
                return;
            }

            const changesOnly = flags.style === undefined && (follow !== undefined || flags.set.length > 0);
            const styleId = changesOnly ? undefined : (flags.style ?? (await pickStyle()));

            if (styleId === null) {
                return;
            }

            const changes = changesOf(flags.set, effectOf(CAPTIONS).params);
            const { file, warnings } = await setCaptions(movie, { styleId, follow, changes }, remember);
            const made = file.proposals.find((proposal) => proposal.effect === CAPTIONS);

            if (flags.json || isQuietOutput("text")) {
                out.result({ proposal: made ?? null, warnings });
                return;
            }

            for (const line of [made?.reason ?? "The clip has no captions.", ...warnings]) {
                out.println(line);
            }
        });

    const styles = program
        .command("styles")
        .description("the caption styles: the library and your own")
        .option("--json", "print the styles with their controls as JSON")
        .action((flags: { json?: boolean }) => {
            const list = captionStyles(readOwnStyles());

            if (flags.json || isQuietOutput("text")) {
                out.result({
                    params: STYLE_CONTROLS,
                    styles: list.map(({ look, ...style }) => ({ ...style, values: readStyle(look) })),
                });
                return;
            }

            const table = createBoxTable(["STYLE", "GROUP", "FONT", "WHAT"]);

            for (const style of list) {
                table.push([style.id, style.group, style.look.type.font, style.about]);
            }

            out.println(table.toString());
        });

    styles
        .command("save <title>")
        .description("save a changed style as your own one, for every clip")
        .requiredOption("--style <id>", "the style that it is made from")
        .option("--set <control=value>", "change a control, again for each one", collect, [])
        .action((title: string, flags: { style: string; set: string[] }) => {
            const look = writeStyle(styleNamed(flags.style).look, changesOf(flags.set, STYLE_PARAMS));
            out.println(`Saved as ${saveOwnStyle(title, look).id}`);
        });

    styles
        .command("forget <id>")
        .description("take one of your own styles out of the list; clips that have it keep it")
        .action((id: string) => {
            if (forgetOwnStyle(id)) {
                out.println(`Forgot ${id}`);
                return;
            }

            out.printlnErr(`You have no own style ${id}`);
            process.exitCode = 1;
        });
}
