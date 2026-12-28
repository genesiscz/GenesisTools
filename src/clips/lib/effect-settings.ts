import { join } from "node:path";
import { z } from "zod";
import type { ClipEffect } from "./clip-effect";
import { changeJsonFile, readJsonFile } from "./json-file";
import { clipsDir } from "./paths";

/** Only what a person switched. An effect that is in neither list has its own default (`offAtFirst`). */
const effectSettingsSchema = z.object({
    version: z.literal(1),
    off: z.array(z.string()),
    on: z.array(z.string()).default([]),
    /** In every clip at its best place, also where its condition does not hold. */
    always: z.array(z.string()).default([]),
});

/** When an effect comes: a person says it once for all clips. */
export const COMES = ["never", "when-it-fits", "always"] as const;
export type Comes = (typeof COMES)[number];

const settingsPath = () => join(clipsDir(), "effects.json");

function switched(): Record<"on" | "off" | "always", ReadonlySet<string>> {
    const saved = readJsonFile(settingsPath(), effectSettingsSchema);
    return { on: new Set(saved?.on), off: new Set(saved?.off), always: new Set(saved?.always) };
}

export function effectsOff(effects: ReadonlyArray<Pick<ClipEffect, "id" | "offAtFirst">>): ReadonlySet<string> {
    const { on, off, always } = switched();
    return new Set(
        effects
            .filter(({ id, offAtFirst }) => off.has(id) || (offAtFirst && !on.has(id) && !always.has(id)))
            .map(({ id }) => id)
    );
}

/** The effects that a person wants in every clip. */
export const effectsAlways = (): ReadonlySet<string> => switched().always;

/** Whether a person switched it on himself. */
export const switchedOn = (id: string): boolean => {
    const { on, always } = switched();
    return on.has(id) || always.has(id);
};

export function setComes(id: string, comes: Comes): void {
    changeJsonFile(settingsPath(), effectSettingsSchema, (saved) => {
        const listed = (list: readonly string[] | undefined, isIn: boolean) =>
            [...new Set([...(list ?? []).filter((item) => item !== id), ...(isIn ? [id] : [])])].sort();
        return {
            version: 1 as const,
            off: listed(saved?.off, comes === "never"),
            on: listed(saved?.on, comes === "when-it-fits"),
            always: listed(saved?.always, comes === "always"),
        };
    });
}

/** The switch of before 2026-12-28. "On" leaves an effect in every clip that a person wants there. */
export function switchEffect(id: string, on: boolean): void {
    if (!on || !effectsAlways().has(id)) {
        setComes(id, on ? "when-it-fits" : "never");
    }
}
