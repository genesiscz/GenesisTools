import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { type FrameFormat, formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { type Clip, clipOfMovie } from "../lib/clip";
import { movieOf } from "../lib/clip-proposals";
import { type ClipState, openClip } from "../lib/clip-state";
import { faceNow, faceState } from "../lib/compilation/face-now";
import { inFace } from "../lib/compilation/face-steps";
import type { Box } from "../lib/facts";
import type { ParamValues } from "../lib/params";
import { changeScenes } from "../lib/scenes/change";
import { forgetScene, planBorder, planForget } from "../lib/scenes/choose";
import { LAYOUT_IDS, type LayoutId, layoutRow, PARTS, type PartBoxes } from "../lib/scenes/layouts";
import { type ShownScene, shownLayouts, shownScenes } from "../lib/scenes/shown";
import { readStreamerMemory } from "../lib/streamer-memory";
import { change } from "../lib/tune";

interface LayoutFlags {
    span?: string;
    list?: boolean;
    set?: string;
    box: string[];
    value: string[];
    from?: string;
    to?: string;
    split?: string;
    join?: string;
    reset?: boolean;
    remember?: boolean;
    replace?: boolean;
    format?: string;
    json?: boolean;
}

const percent = (value: number) => `${Math.round(value * 1000) / 10}%`;
const boxText = (box: Box | null | undefined) =>
    box ? `x ${percent(box.x)}, y ${percent(box.y)}, ${percent(box.width)} x ${percent(box.height)}` : "none";

function secondOf(flag: string, value: string | undefined): number | undefined {
    const second = value === undefined ? undefined : Number(value);

    if (second !== undefined && !(second >= 0)) {
        throw new Error(`${flag} "${value}" is no second of the clip`);
    }

    return second;
}

/** "camera=0.73,0.7,0.27,0.3" (x, y, width, height as shares of the picture) or "camera=none". */
export function parseBoxes(values: readonly string[]): PartBoxes {
    return Object.fromEntries(
        values.map((value) => {
            const [name, place = ""] = value.split("=");
            const part = PARTS.find((item) => item === name);
            const numbers = place.split(",").map(Number);
            const isBox = numbers.length === 4 && numbers.every((number) => number >= 0 && number <= 1);

            if (!part || (place !== "none" && !isBox)) {
                throw new Error(
                    `--box "${value}" is not <part>=<x>,<y>,<width>,<height> from 0 to 1, or <part>=none. Parts: ${PARTS.join(", ")}`
                );
            }

            const [x, y, width, height] = numbers;
            return [part, place === "none" ? null : { x, y, width, height }];
        })
    );
}

function parseValues(values: readonly string[]): ParamValues {
    const words: Readonly<Record<string, boolean | null>> = {
        on: true,
        true: true,
        off: false,
        false: false,
        auto: null,
    };
    return Object.fromEntries(
        values.map((value) => {
            const at = value.indexOf("=");
            const text = value.slice(at + 1);

            if (at < 1 || text === "") {
                throw new Error(`--value "${value}" is not <control>=<value>`);
            }

            return [value.slice(0, at), text in words ? words[text] : Number.isNaN(Number(text)) ? text : Number(text)];
        })
    );
}

function printScenes(spans: readonly ShownScene[]): void {
    const table = createBoxTable(["STRETCH", "FROM", "TO", "WHAT", "CAMERA", "SURE", "LAYOUT"]);

    for (const span of spans) {
        const who = { found: percent(span.sure), hand: "by hand", remembered: "remembered" }[span.by];
        const title = layoutRow(span.layout).title;
        table.push([
            span.id,
            formatTimecode(span.fromSec),
            formatTimecode(span.toSec),
            span.say,
            boxText(span.boxes.camera),
            who,
            span.chosen ? `${title} (chosen)` : title,
        ]);
    }

    out.println(table.toString());
}

function printLayouts(state: ClipState, span: string | undefined, isJson: boolean): void {
    const answer = shownLayouts(state, span === "all" ? undefined : span);

    if (isJson) {
        out.result(answer);
        return;
    }

    const table = createBoxTable(["LAYOUT", "WHAT", `IN ${answer.span}`]);

    for (const { id, about, blocked, warnings } of answer.layouts) {
        table.push([id, about, blocked ?? (warnings.join(" ") || "fits")]);
    }

    out.println(table.toString());
}

function layoutIdOf(value: string | undefined): LayoutId | null | undefined {
    if (value === undefined || value === "auto") {
        return value === "auto" ? null : undefined;
    }

    const id = LAYOUT_IDS.find((item) => item === value);

    if (!id) {
        throw new Error(suggestEnumFlag("tools clips layout <clip>", "--set", ["auto", ...LAYOUT_IDS]));
    }

    return id;
}

/** What the flags ask for, as one change of the clip; null when they only ask to look. */
function changeOf(movie: string, flags: LayoutFlags): (() => Promise<{ warnings: string[] }>) | null {
    const split = secondOf("--split", flags.split);
    const join = secondOf("--join", flags.join);
    const span = flags.span ?? "all";

    if (split !== undefined || join !== undefined) {
        const kind = split !== undefined ? "add" : "remove";
        return () => change(movie, (state) => planBorder(state, { kind, atSec: split ?? join ?? 0 }));
    }

    if (flags.reset) {
        return () => change(movie, (state) => planForget(state, span));
    }

    const layout = layoutIdOf(flags.set);
    const fromSec = secondOf("--from", flags.from);
    const toSec = secondOf("--to", flags.to);
    const isChange =
        layout !== undefined ||
        fromSec !== undefined ||
        toSec !== undefined ||
        flags.box.length > 0 ||
        flags.value.length > 0 ||
        flags.remember;

    if (!isChange) {
        return null;
    }

    const wish = {
        span,
        layout,
        fromSec,
        toSec,
        ...(flags.box.length > 0 ? { boxes: parseBoxes(flags.box) } : {}),
        ...(flags.value.length > 0 ? { values: parseValues(flags.value) } : {}),
        remember: flags.remember,
        replace: flags.replace,
    };
    return () => changeScenes({ movie, streamer: clipOfMovie(movie)?.streamer ?? null }, wish);
}

/** The clip and the shape that --format names. */
function shapeOf(movie: string, id: string): { clip: Clip; format: FrameFormat } {
    const clip = clipOfMovie(movie);

    if (!clip) {
        throw new Error(`Only a clip has other shapes. Add the movie first: ${toolCommand("clips add")} <file>`);
    }

    return { clip, format: formatNamed(id) };
}
const collect = (value: string, list: string[]) => [...list, value];

export function registerLayoutCommands(program: Command): void {
    program
        .command("layout <clip>")
        .description(
            "where the camera, the game and the overlays stand over a clip, and how each stretch is laid out; a change is one step that one undo takes back"
        )
        .option("--span <id>", 'the stretch to change, as this command prints it; without it "all"')
        .option("--list", "every layout, and what speaks against it in the stretch")
        .option("--set <layout>", "the layout of the stretch; auto: the look of the clip decides again")
        .option(
            "--box <part=x,y,width,height>",
            "where a part stands in the source, 0 to 1, or camera=none",
            collect,
            []
        )
        .option("--value <control=value>", "a control of the layout, such as height=0.4", collect, [])
        .option("--from <sec>", "move the start of the stretch")
        .option("--to <sec>", "move the end of the stretch")
        .option("--split <sec>", "the scene changes here, and the scan missed it")
        .option("--join <sec>", "the scene does not change here")
        .option("--reset", "forget what was chosen for the stretch")
        .option("--remember", "every later clip of this streamer that shows this scene starts with the same")
        .option("--replace", "also replace a layout that was changed in the editor")
        .option("--format <id>", "the clip in another shape, such as 16x9; without it the shape of the clip")
        .option("--json", "print the answer as JSON")
        .action(async (value: string, flags: LayoutFlags) => {
            const own = movieOf(value);
            const shape = flags.format ? shapeOf(own, flags.format) : null;
            const stateNow = () => (shape ? faceState(shape.clip, shape.format) : openClip(own));
            const isJson = Boolean(flags.json) || isQuietOutput("text");
            const work = changeOf(own, flags);

            if (!work && flags.list) {
                printLayouts(await stateNow(), flags.span, isJson);
                return;
            }

            const inShape = async (path: string) => (await changeOf(path, flags)?.()) ?? { warnings: [] };
            const { warnings } = work
                ? await (shape ? inFace(shape.clip, shape.format, inShape) : work())
                : { warnings: [] };
            const spans = shownScenes(await stateNow());
            const left = shape ? ((await faceNow(shape.clip, shape.format)).directed?.left ?? []) : [];

            if (isJson) {
                out.result({ spans, ...(work ? { warnings } : {}), ...(shape ? { left } : {}) });
                return;
            }

            printScenes(spans);

            for (const line of [...warnings, ...left.map((why) => `Not in this shape: ${why}`)]) {
                out.println(line);
            }
        });

    program
        .command("scenes <streamer>")
        .description("the scenes that are remembered for a streamer: where the camera stood in earlier clips")
        .option("--forget <id>", "take one out")
        .option("--json", "print the scenes as JSON")
        .action((streamer: string, flags: { forget?: string; json?: boolean }) => {
            const scenes = flags.forget ? forgetScene(streamer, flags.forget) : readStreamerMemory(streamer).scenes;

            if (flags.json || isQuietOutput("text")) {
                out.result(scenes);
                return;
            }

            if (scenes.length === 0) {
                out.println(`No scene of ${streamer} is known yet. A scan writes them down.`);
                return;
            }

            const table = createBoxTable(["SCENE", "WHAT", "CAMERA", "CLIPS", "CHOSEN"]);

            for (const { id, title, camera, clips, boxes, layout } of scenes) {
                const chosen = [...(layout ? [layoutRow(layout).title] : []), ...Object.keys(boxes)].join(", ");
                table.push([id, title, boxText(camera), String(clips), chosen]);
            }

            out.println(table.toString());
        });
}
