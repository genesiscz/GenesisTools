import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { PlanChange } from "../lib/compilation/change";
import { entryNamed } from "../lib/compilation/entry-name";
import { readCompilation } from "../lib/compilation/store";
import { type CardLook, NO_CAPTIONS, OWN_CAPTIONS } from "../lib/compilation/types";
import { changeNow, type JsonFlag } from "./compilation-output";

interface CardFlags extends JsonFlag {
    words?: string;
    line?: string;
    seconds?: string;
    color?: string;
    head?: string[];
    heads: boolean;
    picture?: string;
    plain?: boolean;
    off?: boolean;
}

const USUAL_SECONDS = { intro: 3, end: 4 };

function lookOf(flags: CardFlags, was: CardLook = {}): CardLook | null {
    if (flags.plain) {
        return null;
    }

    const picture = flags.picture && resolve(flags.picture);

    if (picture && !existsSync(picture)) {
        throw new Error(`There is no picture ${picture}`);
    }

    return {
        ...was,
        ...(flags.color ? { color: flags.color } : {}),
        ...(flags.head ? { heads: flags.head } : {}),
        ...(flags.heads ? {} : { heads: [] }),
        ...(picture ? { picture } : {}),
    };
}

/** The change that these flags ask for. A card that is there keeps what no flag names. */
function cardChange(id: string, which: "intro" | "end", flags: CardFlags): PlanChange {
    const { title, intro, end } = readCompilation(id);

    if (which === "intro") {
        const card = {
            ...{ title: flags.words ?? intro?.title ?? title, subtitle: flags.line ?? intro?.subtitle },
            seconds: Number(flags.seconds ?? intro?.seconds ?? USUAL_SECONDS.intro),
        };
        return { op: "intro", intro: flags.off ? null : { ...card, look: lookOf(flags, intro?.look) } };
    }

    const card = {
        ...{ text: flags.words ?? end?.text ?? "Thanks for watching", link: flags.line ?? end?.link },
        seconds: Number(flags.seconds ?? end?.seconds ?? USUAL_SECONDS.end),
    };
    return { op: "end", end: flags.off ? null : { ...card, look: lookOf(flags, end?.look) } };
}

export function registerCards(compilation: Command): void {
    for (const which of ["intro", "end"] as const) {
        compilation
            .command(`${which} <video>`)
            .description(
                `the card ${which === "intro" ? "before" : "after"} the video: its words over the heads of the streamers`
            )
            .option("--words <text>", "the large words")
            .option("--line <text>", which === "intro" ? "the smaller line under them" : "a link or a line under them")
            .option("--seconds <n>", "how long it stands")
            .option("--color <hex>", "its ground, such as #66DDD0")
            .option("--head <clip...>", "clips whose cut-out heads stand on it; without it one of each streamer")
            .option("--no-heads", "only the words")
            .option("--picture <file>", "your own picture instead of all of it")
            .option("--plain", "the colour and the heads as they were at the start")
            .option("--off", "no card")
            .option("--json", "print as JSON")
            .action((id: string, flags: CardFlags) => changeNow(id, cardChange(id, which, flags), flags));
    }

    compilation
        .command("captions <video> <style> [entry]")
        .description(
            `one caption style for every clip that has words, or for one entry; "${OWN_CAPTIONS}" is as each clip has them, "${NO_CAPTIONS}" is none, "default" gives an entry the usual ones`
        )
        .option("--json", "print as JSON")
        .action((id: string, style: string, entry: string | undefined, flags: JsonFlag) =>
            changeNow(
                id,
                entry === undefined
                    ? { op: "defaults", captions: { style } }
                    : {
                          op: "captions",
                          entry: entryNamed(readCompilation(id), entry),
                          captions: style === "default" ? null : { style },
                      },
                flags
            )
        );
}
