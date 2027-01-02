import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { EXPORT_LOUDNESS } from "../../../export-loudness";

const exportSettingsSchema = z.object({
    /** "apps": every export is as loud as the apps play a post. "as-is": as it was rendered. */
    loudness: z.enum(EXPORT_LOUDNESS),
});

/** What every export does by itself. */
export const exportMethods = [
    defineMethod({
        name: "export.settings.get",
        params: z.object({}).strict(),
        result: exportSettingsSchema,
        doc: "The settings of every export: how loud it comes out.",
        effect: "read",
    }),
    defineMethod({
        name: "export.settings.set",
        params: exportSettingsSchema.partial().strict(),
        result: exportSettingsSchema,
        doc: "Changes the settings of every export. A field that is left out stays.",
        effect: "reversible",
    }),
] as const;
