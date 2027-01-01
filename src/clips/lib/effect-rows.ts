import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { ClipEffect } from "./clip-effect";
import { EFFECTS, goesFirst, habit } from "./director";
import { EFFECT_GROUPS, whyOff } from "./effect-groups";
import { type Comes, effectsAlways, effectsOff, setComes, switchEffect } from "./effect-settings";
import { changeStreamerMemory, readStreamerMemory } from "./streamer-memory";

/**
 * A warning says what is true of a clip, a layout or a cut is no thing that every clip can have the same way, and one that
 * says itself why it is off (`whyOff`) has to be looked at each time.
 */
const mayAlways = (effect: ClipEffect) =>
    !effect.guard && !effect.needsItsMoment && !effect.whyOff && !goesFirst(effect.id);

export interface EffectChange {
    comes?: Comes;
    on?: boolean;
    off?: boolean;
    reset?: boolean;
    streamer?: string;
}

/** What the flags of the command say. "--on" is the usual way of an effect, so it takes "--always" back too. */
export function changeByFlags(id: string | undefined, { always, ...flags }: EffectChange & { always?: boolean }): void {
    // Checked here: what is translated below no longer shows what was typed.
    if ((flags.on || always) && flags.off) {
        throw new Error(`Give ${flags.on ? "--on" : "--always"} or --off, not both`);
    }

    const comes = always ? "always" : flags.on ? "when-it-fits" : undefined;
    changeEffects(id, comes ? { ...flags, on: undefined, comes } : flags);
}

/** The effects as the command and the window show them, by group: which are on, and what a streamer's drops taught. */
export function effectRows(streamer: string | undefined) {
    const off = effectsOff(EFFECTS);
    const always = effectsAlways();
    const memory = streamer ? readStreamerMemory(streamer) : null;
    const inGroups = EFFECT_GROUPS.flatMap((group) => EFFECTS.filter((effect) => effect.group === group));
    return inGroups.map((effect) => ({
        id: effect.id,
        title: effect.title,
        about: effect.about,
        group: effect.group,
        kind: effect.guard ? ("warning" as const) : ("effect" as const),
        on: !off.has(effect.id),
        comes: off.has(effect.id)
            ? ("never" as const)
            : always.has(effect.id)
              ? ("always" as const)
              : ("when-it-fits" as const),
        mayAlways: mayAlways(effect),
        offAtFirst: effect.offAtFirst ?? false,
        whyOff: whyOff(effect),
        ...(memory
            ? {
                  learned: memory.effects[effect.id] ?? { accepted: 0, dropped: 0, droppedInARow: 0 },
                  silent: habit(effect, memory) === 0,
              }
            : {}),
    }));
}

export function changeEffects(id: string | undefined, flags: EffectChange): void {
    const effect = EFFECTS.find((item) => item.id === id);

    if (id && !effect) {
        throw new Error(`No effect ${id}. Effects: ${EFFECTS.map((item) => item.id).join(", ")}`);
    }

    // Every flag is checked before the first write, so a refused command changes nothing.
    if (flags.comes) {
        if (!effect) {
            throw new Error(`Name the effect: ${toolCommand("clips effects")} <effect> --on|--off|--always`);
        }

        if (flags.comes === "always" && !mayAlways(effect)) {
            throw new Error(`"${effect.title}" cannot be in every clip. It comes only where it fits.`);
        }
    }

    if (flags.on && flags.off) {
        throw new Error("Give --on or --off, not both");
    }

    if ((flags.on || flags.off) && !id) {
        throw new Error(`Name the effect: ${toolCommand("clips effects")} <effect> --on|--off`);
    }

    if (flags.reset && !flags.streamer) {
        throw new Error("What was learned belongs to a streamer: add --streamer <slug>");
    }

    if (flags.comes && effect) {
        setComes(effect.id, flags.comes);
    }

    if ((flags.on || flags.off) && id) {
        switchEffect(id, Boolean(flags.on));
    }

    if (flags.reset && flags.streamer) {
        changeStreamerMemory(flags.streamer, (memory) => {
            const { [id ?? ""]: _forgotten, ...others } = memory.effects;
            return { effects: id ? others : {} };
        });
    }
}
