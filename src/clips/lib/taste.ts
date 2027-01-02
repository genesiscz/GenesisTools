import { join } from "node:path";
import { z } from "zod";
import { switchedOn } from "./effect-settings";
import { changeJsonFile, readJsonFile } from "./json-file";
import { type ClipLook, clipLookSchema, OWNERS_LOOK, OWNERS_VALUES } from "./look";
import { mergeValues, type ParamValues, paramValuesSchema } from "./params";
import { clipsDir } from "./paths";
import { momentKeys } from "./reasons";
import { changeStreamerMemory, readStreamerMemory } from "./streamer-memory";

/**
 * What a person wants in every clip ("Use always"), and in every clip of one streamer. The later one wins: the effect's
 * own default, the owner's taste (look.ts), this file, the streamer, the proposal.
 */
const tasteSchema = z.object({
    version: z.literal(1),
    look: clipLookSchema.partial().default({}),
    effects: z.record(z.string(), paramValuesSchema).default({}),
    /** Words of every chat, beside the lists of the languages. */
    words: z.record(z.string(), z.array(z.string())).default({}),
    ...momentKeys,
});
type Taste = z.infer<typeof tasteSchema>;

const tastePath = () => join(clipsDir(), "taste.json");

const freshTaste = () => tasteSchema.parse({ version: 1 });

export function readTaste(): Taste {
    return readJsonFile(tastePath(), tasteSchema) ?? freshTaste();
}

export function changeTaste(change: (now: Taste) => Partial<Taste>): void {
    changeJsonFile(tastePath(), tasteSchema, (saved) => {
        const now = saved ?? freshTaste();
        return { ...now, ...change(now) };
    });
}

export type TasteScope = { scope: "all" } | { scope: "streamer"; streamer: string };

/** The choices for one effect, the general one first. */
export function chosenFor(effect: string, streamer: string | null): ParamValues[] {
    const own = streamer ? readStreamerMemory(streamer).values[effect] : undefined;
    return [OWNERS_VALUES[effect] ?? {}, readTaste().effects[effect] ?? {}, own ?? {}];
}

/** What a person chose for one effect in one place, for the settings. */
export function chosenOnly(effect: string, target: TasteScope): ParamValues {
    const known = target.scope === "all" ? readTaste().effects : readStreamerMemory(target.streamer).values;
    return known[effect] ?? {};
}

/** How a clip of this streamer starts, before anybody touched its switches. */
export function lookFor(streamer: string | null): ClipLook {
    return {
        ...OWNERS_LOOK,
        // On the page of the effects the layout that moves has a switch of its own, and it says the same.
        ...(switchedOn("breathing-layout") ? { layout: "moving" as const } : {}),
        ...readTaste().look,
        ...(streamer ? readStreamerMemory(streamer).look : {}),
    };
}

/** Saves what is chosen from now on. Null takes one value back; `values` of null forgets the whole effect. */
export function saveChosen(effect: string, target: TasteScope, values: ParamValues | null): void {
    const changed = (known: Record<string, ParamValues>) => {
        const { [effect]: before, ...others } = known;
        const next = values === null ? {} : mergeValues(before, values);
        return Object.keys(next).length > 0 ? { ...others, [effect]: next } : others;
    };

    if (target.scope === "streamer") {
        changeStreamerMemory(target.streamer, (memory) => ({ values: changed(memory.values) }));
        return;
    }

    changeTaste((taste) => ({ effects: changed(taste.effects) }));
}

export function saveLook(target: TasteScope, look: Partial<ClipLook>): void {
    if (target.scope === "streamer") {
        changeStreamerMemory(target.streamer, (memory) => ({ look: { ...memory.look, ...look } }));
        return;
    }

    changeTaste((taste) => ({ look: { ...taste.look, ...look } }));
}
