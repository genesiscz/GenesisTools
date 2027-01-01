import { requireRecorderPart, runFaceProcess } from "@app/recorder/lib/library";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import { type Command, Option } from "commander";
import { inEveryShape } from "../lib/audience/in-shapes";
import { AUDIENCES, type Audience, levelNamed } from "../lib/audience/levels";
import { judgeWord } from "../lib/audience/own-swears";
import { mixOf } from "../lib/audience/plan";
import { forgetSet, listSets, saveSet, setNamed, valuesOfSet } from "../lib/audience/sets";
import { type ShownAudience, shownAudience } from "../lib/audience/shown";
import { planVersion } from "../lib/audience/versions";
import { type AudienceWish, planWish } from "../lib/audience/wish";
import { keepYourSound } from "../lib/audience/your-sounds";
import { CLIP_PLATFORMS, changeChannels, readChannels } from "../lib/channels";
import { type Clip, clipOfMovie } from "../lib/clip";
import { movieOf } from "../lib/clip-proposals";
import { openClip } from "../lib/clip-state";
import { bleep } from "../lib/effects/bleep";
import { exportClip } from "../lib/export-clip";
import { checkValues, type ParamValues } from "../lib/params";
import { loadFullQuality } from "../lib/prepare/full-quality";
import { findChannel, setAccountAudience } from "../lib/publishing";
import { saveChosen, saveLook, type TasteScope } from "../lib/taste";
import { change } from "../lib/tune";
import { changesOf } from "./typed-values";

const REMEMBER = ["clip", "creator", "all"] as const;

interface AudienceFlags {
    level?: string | boolean;
    hide: string[];
    hear: string[];
    back?: boolean;
    mix?: string;
    set: string[];
    only: string[];
    sound?: string;
    remember?: string | boolean;
    save?: string;
    json?: boolean;
}

interface VersionFlags {
    level?: string | boolean;
    channel?: string;
    platform?: string | boolean;
    json?: boolean;
}

const collect = (value: string, before: string[]) => [...before, value];

/** The level that is asked for, by its name or by an account. Null: the question was not answered. */
async function levelOfAccount(clip: string, flags: VersionFlags): Promise<Audience | null> {
    const at = { tool: toolCommand("clips"), subcommand: ["export-for", clip] };

    if (!flags.channel) {
        return (await pickEnumFlag({ ...at, flag: "--level", given: flags.level ?? true, values: AUDIENCES })) ?? null;
    }

    const asked = { flag: "--platform", given: flags.platform ?? true, values: CLIP_PLATFORMS };
    const platform = await pickEnumFlag({ ...at, ...asked });

    if (!platform) {
        return null;
    }

    const channel = findChannel(readChannels(), flags.channel);
    const { audience } = channel.accounts.find((account) => account.platform === platform) ?? {};

    if (!audience) {
        const how = `${toolCommand("clips watched-by")} ${channel.id} ${platform} --level every-app`;
        throw new Error(`Nobody said who watches ${channel.name} on ${platform}. Say it with: ${how}`);
    }

    return audience;
}

function printAudience(shown: ShownAudience): void {
    const step = shown.levels.find(({ id }) => id === shown.level);
    out.println(`${step?.title}: ${step?.about} ${shown.say}`);

    if (shown.words.length > 0) {
        const table = createBoxTable(["ID", "AT", "WORD", "NOW", "WHO", "HOW"]);

        for (const word of shown.words) {
            const text =
                word.kind === "scream"
                    ? "(a scream)"
                    : word.text || (word.censored ? "(left out by YouTube)" : "(nobody speaks)");
            const { sound, letters, picture } = word.mix ?? { sound: "", letters: "", picture: "" };
            table.push([
                word.id,
                formatTimecode(word.fromSec, { hours: "auto" }),
                text,
                word.hidden ? (word.kind === "scream" ? "softer" : "hidden") : "heard",
                word.by === "hand" ? "you" : "level",
                word.mix ? `${sound}, ${letters}, ${picture}` : "",
            ]);
        }

        out.println(table.toString());
    }

    for (const line of [shown.openSay && `${shown.openSay} --level ${shown.level} does it.`, shown.offer?.say]) {
        if (line) {
            out.println(line);
        }
    }

    for (const level of shown.levels.filter(({ id }) => id !== shown.level)) {
        out.println(`  --level ${level.id}: ${level.say}`);
    }
}

function scopeOf(remember: (typeof REMEMBER)[number], clip: Clip | null): TasteScope | null {
    if (remember === "clip") {
        return null;
    }

    if (remember === "all") {
        return { scope: "all" };
    }

    if (!clip?.streamer) {
        throw new Error("This clip has no streamer, so there is nobody to remember it for");
    }

    return { scope: "streamer", streamer: clip.streamer };
}

export function registerAudienceCommands(program: Command): void {
    program
        .command("audience <clip>")
        .description("who may watch a clip: hide its rude words and screams by a level, or one by one")
        .option("--level [id]", `${AUDIENCES.join(", ")}`)
        .option(
            "--hide <word>",
            "hide a word: a second, an id of the list, or the word itself; again for more",
            collect,
            []
        )
        .option("--hear <word>", "let a word be heard, named the same way", collect, [])
        .option("--back", "give everything that you turned over back to the level")
        .option("--mix <id>", `how words are hidden: a mix of \`${toolCommand("clips mixes")}\``)
        .option("--set <control=value>", "one part of the mix, such as sound=duck; none takes it back", collect, [])
        .option("--sound <file>", "a sound of yours over the words")
        .option("--only <word>", "the mix is for this word and not for all; again for more", collect, [])
        .option("--save <title>", "keep the mix of this command in the library")
        .option(
            "--remember [for]",
            "the level and the mix count for: clip (this one only), creator (each new clip of this streamer) or all"
        )
        .option("--json", "print the levels and every word as JSON")
        .action(async (value: string, flags: AudienceFlags) => {
            const movie = movieOf(value);
            const at = { tool: toolCommand("clips"), subcommand: ["audience", value] };
            const level = await pickEnumFlag({ ...at, flag: "--level", given: flags.level, values: AUDIENCES });
            const remember = await pickEnumFlag({
                ...at,
                ...{ flag: "--remember", given: flags.remember, values: REMEMBER, fallback: "clip" as const },
            });

            if (level === null || remember === null) {
                return;
            }

            // Before anything changes or a sound is copied: it can refuse the whole command.
            const clip = clipOfMovie(movie) ?? null;
            const target = scopeOf(remember, clip);
            const values: ParamValues = {
                ...checkValues(bleep.params, changesOf(flags.set, bleep.params)),
                ...(flags.sound ? { sound: "own", file: keepYourSound(flags.sound) } : {}),
            };
            const hasValues = Object.keys(values).length > 0;
            const wish: AudienceWish = {
                ...{ level, hide: flags.hide, hear: flags.hear, back: flags.back, mix: flags.mix },
                ...(hasValues ? { values } : {}),
                ...(flags.only.length > 0 ? { only: flags.only } : {}),
            };
            const isChange = Boolean(
                level || flags.back || flags.mix || hasValues || flags.hide.length || flags.hear.length
            );
            const { warnings } = !isChange
                ? { warnings: [] }
                : clip
                  ? await inEveryShape({ clip }, (state) => planWish(state, wish))
                  : await change(movie, (state) => planWish(state, wish));

            if (target && level) {
                saveLook(target, { audience: level });
            }

            const mix = { ...(flags.mix ? valuesOfSet(setNamed(flags.mix)) : {}), ...values };

            if (target && Object.keys(mix).length > 0) {
                saveChosen(bleep.id, target, mixOf(mix));
            }

            if (flags.save) {
                saveSet(flags.save, mix);
            }

            const shown = shownAudience(await openClip(movie));

            if (flags.json || isQuietOutput("text")) {
                out.result({ ...shown, warnings });
                return;
            }

            printAudience(shown);

            for (const line of warnings) {
                out.println(line);
            }
        });

    program
        .command("export-for <clip>")
        .description("make the version of a clip for a stricter account, beside the clip's own movie")
        .option("--level [id]", `who watches there: ${AUDIENCES.join(", ")}`)
        .option("--channel <id>", "take the level of an account of this channel")
        .option("--platform [name]", `the account: ${CLIP_PLATFORMS.join(", ")}`)
        .option("--json", "print as JSON")
        .action(async (value: string, flags: VersionFlags) => {
            const clip = clipOfMovie(movieOf(value));

            if (!clip) {
                throw new Error("Only a clip of the list can have a version for an account");
            }

            const level = await levelOfAccount(value, flags);

            if (!level) {
                return;
            }

            const version = await planVersion(clip, level);

            if (version && !version.isMade) {
                requireRecorderPart("export a clip");
                await withInterrupt(async (signal) => {
                    await loadFullQuality(clip.id, signal);
                    await exportClip({
                        ...{ clip, atLeast: level, signal },
                        deps: { renderExport: (argv, stop) => runFaceProcess(argv, stop) },
                    });
                });
            }

            const { title } = levelNamed(level);
            const answer = { level, needed: version !== null, say: version?.say ?? null, path: version?.path ?? null };

            if (flags.json || isQuietOutput("text")) {
                out.result(answer);
                return;
            }

            out.println(
                version
                    ? `${version.say}\n${version.path}`
                    : `Nothing more is hidden for “${title}”, so the movie of the clip itself is right for it.`
            );
        });

    program
        .command("watched-by <channel> <platform>")
        .description("say who watches an account, so that a clip goes there in a version that is strict enough")
        .option("--level [id]", `${AUDIENCES.join(", ")}, or "none": every clip goes there as it is`)
        .action(async (channelId: string, platform: string, flags: { level?: string | boolean }) => {
            const values = [...AUDIENCES, "none"] as const;
            const subcommand = ["watched-by", channelId, platform];
            const given = await pickEnumFlag({
                tool: toolCommand("clips"),
                subcommand,
                flag: "--level",
                given: flags.level ?? true,
                values,
            });

            if (given) {
                const level = given === "none" ? null : given;
                changeChannels((file) => setAccountAudience(file, { channelId, platform, level }));
                out.println(
                    level
                        ? `${channelId} on ${platform}: ${levelNamed(level).title}`
                        : "Every clip goes there as it is."
                );
            }
        });

    program
        .command("mixes")
        .description("the ways to hide a word: the ready mixes and your own")
        .option("--forget <id>", "take one of your own out")
        .option("--json", "print them as JSON")
        .action((flags: { forget?: string; json?: boolean }) => {
            if (flags.forget) {
                out.println(forgetSet(flags.forget) ? `${flags.forget} is gone.` : `There is no mix ${flags.forget}.`);
                return;
            }

            const sets = listSets();

            if (flags.json || isQuietOutput("text")) {
                out.result({ sets, params: bleep.params });
                return;
            }

            const table = createBoxTable(["MIX", "TITLE", "WHAT"]);

            for (const set of sets) {
                table.push([set.id, set.title, set.about]);
            }

            out.println(table.toString());
        });

    program
        .command("rude <word>")
        .description("say whether a word is rude, for a streamer or for all, from now on")
        .addOption(
            new Option("--is <what>", "yes: always hide it, no: it is no rude word, forget: the lists decide")
                .choices(["yes", "no", "forget"])
                .makeOptionMandatory()
        )
        .option("--streamer <slug>", "only for this streamer; without it for all")
        .action((word: string, flags: { is: "yes" | "no" | "forget"; streamer?: string }) => {
            const rude = { yes: true, no: false, forget: null }[flags.is];
            judgeWord(word, rude, flags.streamer ? { scope: "streamer", streamer: flags.streamer } : { scope: "all" });
            out.println(
                `Saved. Clips that are made already say what would change: ${toolCommand("clips audience")} <clip>`
            );
        });
}
