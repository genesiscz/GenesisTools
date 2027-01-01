import { resolve } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { showClippers, showsClippers } from "../lib/clipper";
import { FORMAT_IDS, type PlanChange } from "../lib/compilation/change";
import { changeCompilation, startCompilation } from "../lib/compilation/edit-plan";
import { entryNamed } from "../lib/compilation/entry-name";
import { readCompilation } from "../lib/compilation/store";
import type { NoteChoice } from "../lib/compilation/types";
import { compilationDetail, compilationList, formatsAndFields } from "../lib/compilation/view";
import { registerCards } from "./compilation-cards";
import { registerMaking } from "./compilation-make";
import {
    COMMAND,
    changeNow,
    clock,
    type JsonFlag,
    NOTE_ENDS,
    oneOf,
    secondsOf,
    show,
    showNow,
} from "./compilation-output";
import { registerPost } from "./compilation-post";

/** The settings of the cards and the music that need their card or file in the same command. */
const COMPANIONS = {
    introLine: "intro",
    introSeconds: "intro",
    endLink: "end",
    endSeconds: "end",
    musicVolume: "music",
};

const flagName = (key: string) => `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

/** The cards and the music of `compilation set`. A setting whose card is not given is refused, never dropped. */
export function companionChanges(flags: Readonly<Record<string, unknown>>): PlanChange[] {
    const text = (key: string) => (typeof flags[key] === "string" ? (flags[key] as string) : undefined);
    const [intro, end, music] = [text("intro"), text("end"), text("music")];

    for (const [setting, needs] of Object.entries(COMPANIONS)) {
        const owner = text(needs);

        if (text(setting) !== undefined && (!owner || owner === "none")) {
            throw new Error(`${flagName(setting)} needs ${flagName(needs)} with a value in the same command`);
        }
    }

    const [introLine, endLink] = [text("introLine"), text("endLink")];
    const card = intro && { title: intro, seconds: Number(text("introSeconds") ?? 3) };
    const last = end && { text: end, seconds: Number(text("endSeconds") ?? 4) };
    return [
        ...(intro
            ? [
                  {
                      op: "intro" as const,
                      intro:
                          intro === "none" || !card ? null : { ...card, ...(introLine ? { subtitle: introLine } : {}) },
                  },
              ]
            : []),
        ...(end
            ? [
                  {
                      op: "end" as const,
                      end: end === "none" || !last ? null : { ...last, ...(endLink ? { link: endLink } : {}) },
                  },
              ]
            : []),
        ...(music
            ? [
                  {
                      op: "music" as const,
                      music:
                          music === "none"
                              ? null
                              : { file: resolve(music), volume: Number(text("musicVolume") ?? 0.2) },
                  },
              ]
            : []),
    ];
}

function registerPlan(compilation: Command): void {
    compilation
        .command("new")
        .argument("[clips...]", "clip ids, in the order they play")
        .description("start a video from clips; the shape comes first, because every clip is made in it")
        .option("--format [id]", `the shape: ${FORMAT_IDS.join(", ")}`)
        .option("--title <text>", "what it is called")
        .option("--json", "print as JSON")
        .action(async (clipIds: string[], flags: JsonFlag & { format?: string | true; title?: string }) => {
            const format = await oneOf("new", "--format", flags.format ?? true, FORMAT_IDS);

            if (!format) {
                return;
            }

            await showNow(startCompilation({ title: flags.title, format, clipIds }).id, flags);
        });

    compilation
        .command("list")
        .description("the videos that are made of clips, and the shapes and note fields there are")
        .option("--json", "print as JSON")
        .action(async (flags: JsonFlag) => {
            const rows = await compilationList();
            const table = createBoxTable(["VIDEO", "SHAPE", "CLIPS", "LENGTH", "STATE", "TITLE"], { rowRules: false });

            for (const { id, format, entries, durationSec, state, title } of rows) {
                table.push([id, format, String(entries), clock(durationSec), state, title]);
            }

            show(
                flags,
                { compilations: rows, ...formatsAndFields() },
                rows.length > 0 ? table.toString() : `No video yet. Start one: ${COMMAND} new --format 16x9 <clip...>`
            );
        });

    compilation
        .command("show <video>")
        .description("the plan: its clips, their notes, what a build would render, and what somebody changed by hand")
        .option("--json", "print as JSON")
        .action((id: string, flags: JsonFlag) => showNow(id, flags));

    compilation
        .command("add <video> <clips...>")
        .description("add clips at the end, or at a place")
        .option("--at <n>", "the place of the first one, from 1")
        .option("--json", "print as JSON")
        .action((id: string, clipIds: string[], flags: JsonFlag & { at?: string }) =>
            changeNow(id, { op: "add", clipIds, ...(flags.at ? { at: Number(flags.at) - 1 } : {}) }, flags)
        );

    compilation
        .command("remove <video> <entry>")
        .description("take an entry out, by its number or its id; the clip itself stays")
        .option("--json", "print as JSON")
        .action((id: string, entry: string, flags: JsonFlag) =>
            changeNow(id, { op: "remove", entry: entryNamed(readCompilation(id), entry) }, flags)
        );

    compilation
        .command("move <video> <entry> <place>")
        .description("give an entry another place, counted from 1")
        .option("--json", "print as JSON")
        .action((id: string, entry: string, place: string, flags: JsonFlag) =>
            changeNow(id, { op: "move", entry: entryNamed(readCompilation(id), entry), to: Number(place) - 1 }, flags)
        );

    compilation
        .command("trim <video> <entry>")
        .description("where the clip starts and ends in this video, in seconds of the clip as it plays")
        .option("--from <time>", "the first second", "0")
        .option("--to <time>", "the last second")
        .option("--whole", "play all of it again")
        .option("--json", "print as JSON")
        .action(async (id: string, name: string, flags: JsonFlag & { from: string; to?: string; whole?: boolean }) => {
            const entry = entryNamed(readCompilation(id), name);

            if (flags.whole) {
                return changeNow(id, { op: "trim", entry, trim: null }, flags);
            }

            const row = (await compilationDetail(id)).entries.find((item) => item.id === entry);
            const fromSec = secondsOf(flags.from, "--from");
            const toSec = flags.to ? secondsOf(flags.to, "--to") : (row?.clip.durationSec ?? 0);
            return changeNow(id, { op: "trim", entry, trim: { fromSec, toSec }, clock: "played" }, flags);
        });
}

interface NoteFlags extends JsonFlag {
    style?: string;
    line?: string[];
    at?: string | true;
    delay?: string;
    hold?: string;
    size?: string;
    default?: boolean;
}

function noteOf(flags: NoteFlags, at: NoteChoice["at"] | undefined): Partial<NoteChoice> {
    return {
        ...(flags.style ? { style: flags.style } : {}),
        ...(flags.line ? { lines: flags.line } : {}),
        ...(at ? { at } : {}),
        ...(flags.delay ? { delaySec: secondsOf(flags.delay, "--delay") } : {}),
        ...(flags.hold ? { holdSec: secondsOf(flags.hold, "--hold") } : {}),
        ...(flags.size ? { size: Number(flags.size) } : {}),
    };
}

function registerLook(compilation: Command): void {
    compilation
        .command("note <video> [entry]")
        .description("the note of one entry, or of every entry without its own choice")
        .option("--style <id>", `a style of "${toolCommand("recorder styles list")} --use note", or none`)
        .option("--line <text...>", 'its lines, such as "{streamer}" "clipped by {clipper}"')
        .option("--at [end]", `from which end of the clip --delay counts: ${NOTE_ENDS.join(", ")}`)
        .option("--delay <seconds>", "when it comes")
        .option("--hold <seconds>", "how long it stays")
        .option("--size <share>", "the height of the letters as a share of the short side, such as 0.05")
        .option("--default", "give the entry the default again")
        .option("--json", "print as JSON")
        .action(async (id: string, entry: string | undefined, flags: NoteFlags) => {
            const at = await oneOf("note", "--at", flags.at, NOTE_ENDS);

            if (at === null) {
                return;
            }

            const note = noteOf(flags, at);
            return changeNow(
                id,
                entry === undefined
                    ? { op: "defaults", note }
                    : {
                          op: "note",
                          entry: entryNamed(readCompilation(id), entry),
                          note: flags.default ? null : note,
                      },
                flags
            );
        });

    compilation
        .command("transition <video> <look> [entry]")
        .description(
            'how an entry comes in, or every one without its own choice; "cut" is none, "default" the usual one'
        )
        .option("--ms <n>", "how long it takes")
        .option("--json", "print as JSON")
        .action((id: string, look: string, entry: string | undefined, flags: JsonFlag & { ms?: string }) => {
            const transition = { look, ...(flags.ms ? { ms: Number(flags.ms) } : {}) };
            return changeNow(
                id,
                entry === undefined
                    ? { op: "defaults", transition }
                    : {
                          op: "transition",
                          entry: entryNamed(readCompilation(id), entry),
                          transition: look === "default" ? null : transition,
                      },
                flags
            );
        });

    compilation
        .command("set <video>")
        .description("the title, the shape, the cards, the music and the loudness, each as a step of its own")
        .option("--title <text>", "what it is called")
        .option("--format [id]", `another shape: ${FORMAT_IDS.join(", ")}`)
        .option("--intro <text>", 'the title on a card before the video, or "none"')
        .option("--intro-line <text>", "the smaller line under it")
        .option("--intro-seconds <n>", "how long that card stands (3)")
        .option("--end <text>", 'the text on a card after the video, or "none"')
        .option("--end-link <url>", "a link on that card")
        .option("--end-seconds <n>", "how long that card stands (4)")
        .option("--music <file>", 'a sound file under the whole video, or "none"')
        .option("--music-volume <share>", "0 to 1 (0.2)")
        .option("--lufs <n>", "the level of every clip; the apps play at -14")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: JsonFlag & Record<string, string | undefined>) => {
            const { title } = flags;
            const format = await oneOf("set", "--format", flags.format, FORMAT_IDS);

            if (format === null) {
                return;
            }

            const changes: PlanChange[] = [
                ...(title ? [{ op: "title" as const, title }] : []),
                ...(format ? [{ op: "format" as const, format }] : []),
                ...companionChanges(flags),
                ...(flags.lufs ? [{ op: "loudness" as const, lufs: Number(flags.lufs) }] : []),
            ];

            for (const change of changes) {
                await changeCompilation(id, change);
            }

            await showNow(id, flags);
        });

    compilation
        .command("clippers <streamer>")
        .description("whether a note may name the viewer who clipped a moment of this streamer")
        .option("--show", "his clippers are named")
        .option("--hide", "no video names them")
        .option("--json", "print as JSON")
        .action((streamer: string, flags: JsonFlag & { show?: boolean; hide?: boolean }) => {
            if (flags.show || flags.hide) {
                showClippers(streamer, !flags.hide);
            }

            const shown = showsClippers(streamer);
            show(flags, { streamer, shown }, shown ? `The clippers of ${streamer} are named.` : "They are not named.");
        });
}

export function registerCompilationCommand(program: Command): void {
    const compilation = program
        .command("compilation")
        .description(
            "a full video from many clips: wide, upright or square, with notes, transitions, cards and chapters"
        );
    registerPlan(compilation);
    registerLook(compilation);
    registerCards(compilation);
    registerMaking(compilation);
    registerPost(compilation);
}
