import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import { AUDIENCES } from "../lib/audience/levels";
import { videoAudience } from "../lib/audience/of-video";
import type { PlanChange } from "../lib/compilation/change";
import type { ClipMusicState } from "../lib/compilation/clip-music";
import { entryNamed } from "../lib/compilation/entry-name";
import { readCompilation } from "../lib/compilation/store";
import { type CardLook, CLIP_MUSIC, NO_CAPTIONS, OWN_CAPTIONS } from "../lib/compilation/types";
import { compilationDetail } from "../lib/compilation/view";
import { changeNow, type JsonFlag, oneOf, show } from "./compilation-output";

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
/** No level for the whole video: every clip keeps its own. */
const EACH_ITS_OWN = "own";
const CLIP_MUSIC_WORDS: Record<ClipMusicState, string> = {
    none: "no music",
    plays: "music plays, and the voice could stand alone",
    out: "only the voice plays",
    stays: "music plays, and the voice cannot be taken out of it well enough",
    unknown: "nobody listened to this clip yet",
};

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
        .command("audience <video> [level]")
        .description(
            `who may watch it: one level for all of its clips (${AUDIENCES.join(", ")}), or "${EACH_ITS_OWN}"; without a level what each one would do`
        )
        .option("--json", "print as JSON")
        .action(async (id: string, level: string | undefined, flags: JsonFlag) => {
            if (level !== undefined) {
                const audience = AUDIENCES.find((known) => known === level) ?? null;

                if (!audience && level !== EACH_ITS_OWN) {
                    throw new Error(
                        `There is no level "${level}". There are: ${[...AUDIENCES, EACH_ITS_OWN].join(", ")}`
                    );
                }

                await changeNow(id, { op: "audience", audience }, flags);
                return;
            }

            const shown = await videoAudience(id);
            const rows = shown.levels.map((row) => `${row.id === shown.level ? "* " : "  "}${row.id}: ${row.say}`);
            show(flags, shown, [shown.say, ...rows].join("\n"));
        });

    compilation
        .command("clip-music <video> [choice]")
        .description(
            'the music that plays in the clips themselves: "out" plays only the voices in every clip whose voice can stand alone, "keep" leaves each clip as it is; without a choice what plays now'
        )
        .option("--json", "print as JSON")
        .action(async (id: string, choice: string | undefined, flags: JsonFlag) => {
            if (choice !== undefined) {
                const clipMusic = await oneOf("clip-music", "<choice>", choice, CLIP_MUSIC);

                if (clipMusic) {
                    await changeNow(id, { op: "clip-music", clipMusic }, flags);
                }

                return;
            }

            const { compilation: plan, entries } = await compilationDetail(id);
            const rows = entries.map(({ clip, shows }, index) => ({
                ...{ place: index + 1, title: clip.title, music: shows.music },
            }));
            const lines = rows.map(({ place, title, music }) => `${place}. ${title}: ${CLIP_MUSIC_WORDS[music]}`);
            show(flags, { clipMusic: plan.clipMusic, clips: rows }, lines.join("\n"));
        });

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
