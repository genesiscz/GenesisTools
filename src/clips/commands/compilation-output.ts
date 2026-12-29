import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatTimecode, parseTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { PlanChange } from "../lib/compilation/change";
import { changeCompilation } from "../lib/compilation/edit-plan";
import { compilationDetail } from "../lib/compilation/view";

export interface JsonFlag {
    json?: boolean;
}

export const COMMAND = "tools clips compilation";
export const NOTE_ENDS = ["start", "end"] as const;

/** A flag with a known list of values. Null: it said what is possible, and there is nothing to do. */
export const oneOf = <T extends string>(subcommand: string, flag: string, given: unknown, values: readonly T[]) =>
    pickEnumFlag({ tool: toolCommand("clips"), subcommand: ["compilation", subcommand], flag, given, values });
export const quiet = (flags: JsonFlag) => Boolean(flags.json) || isQuietOutput("text");
export const show = (flags: JsonFlag, value: unknown, text: string) =>
    quiet(flags) ? out.result(value) : out.println(text);
export const clock = (sec: number) => formatTimecode(sec, { hours: "auto" });

export function secondsOf(value: string, flag: string): number {
    const sec = parseTimecode(value);

    if (sec === null) {
        throw new Error(`${flag} takes seconds or a time such as 1:23, not "${value}"`);
    }

    return sec;
}

export type Detail = Awaited<ReturnType<typeof compilationDetail>>;

export function linesOf({ compilation, state, durationSec, entries, toRender, byHand, chapters }: Detail): string {
    const table = createBoxTable(["", "ENTRY", "START", "PLAYS", "CLIP", "NOTE", "COMES IN"], { rowRules: false });

    for (const [index, { id, clip, startsSec, playsSec, shows }] of entries.entries()) {
        const { note, transition } = shows;
        const words = note.style === "none" || note.filled.length === 0 ? "none" : note.filled.join(" / ");
        table.push([
            String(index + 1),
            id,
            clock(startsSec),
            `${playsSec.toFixed(1)} s`,
            clip.gone ?? clip.title,
            note.byHand ? `${words} (changed by hand)` : words,
            transition ? `${transition.look}${transition.byHand ? " (changed by hand)" : ""}` : "",
        ]);
    }

    return [
        `${compilation.title} (${compilation.id}), ${compilation.format}, ${clock(durationSec)}, ${state}`,
        entries.length > 0 ? table.toString() : `No clip yet. Add one: ${COMMAND} add ${compilation.id} <clip>`,
        `Draft: ${toRender.draft.say} Full: ${toRender.full.say}`,
        ...byHand.map(
            ({ say, item }) => `Changed in the editor: ${say}. Give it back: ${COMMAND} reset ${compilation.id} ${item}`
        ),
        ...(chapters.why ? [chapters.why] : []),
    ].join("\n");
}

export async function showNow(id: string, flags: JsonFlag): Promise<void> {
    const detail = await compilationDetail(id);
    show(flags, detail, linesOf(detail));
}

export async function changeNow(id: string, change: PlanChange, flags: JsonFlag): Promise<void> {
    await changeCompilation(id, change);
    await showNow(id, flags);
}
