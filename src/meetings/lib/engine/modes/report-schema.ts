import { meetingsModeSchema } from "@genesiscz/utils/meetings/config";
import { z } from "zod";

/** The commands that plan a meeting; each resolves its mode on its own (`MODE_DEFAULTS` in `resolve.ts`). */
const commandSchema = z.enum(["suggest", "finish"]);

const modeChoiceSchema = z.object({ id: meetingsModeSchema, title: z.string(), description: z.string() });

const savedModeSchema = z.object({ mode: meetingsModeSchema, from: z.enum(["meeting", "project"]) });

export const resolvedModeSchema = z.object({
    mode: meetingsModeSchema,
    /** The call's flag, the meeting's saved mode, its project's, or the command's default. */
    from: z.enum(["flag", "meeting", "project", "default"]),
    command: commandSchema,
    /** The meeting's project, when it has one. */
    project: z.string().optional(),
    /** The saved mode a flag replaced for this call, when the two differ. */
    overrides: savedModeSchema.optional(),
});

/** What every mode report carries besides its own fields: the modes to pick from and what an unsaved level runs. */
const offerShape = {
    /** Every mode a project or a meeting can save, with its title and one sentence (`modeChoices`). */
    choices: z.array(modeChoiceSchema),
    /** What each command runs when neither the meeting nor its project saves a mode. */
    defaults: z.object({ suggest: meetingsModeSchema, finish: meetingsModeSchema }),
};

export const meetingModeReportSchema = z.object({
    meeting: z.string(),
    project: z.string().optional(),
    /** What is saved on each level; absent when nothing is. */
    saved: z.object({ meeting: meetingsModeSchema.optional(), project: meetingsModeSchema.optional() }),
    /** The mode each command runs on this meeting now, with where it came from. */
    commands: z.object({ suggest: resolvedModeSchema, finish: resolvedModeSchema }),
    ...offerShape,
});

export const projectModeReportSchema = z.object({
    project: z.string(),
    mode: meetingsModeSchema.optional(),
    /** What each command runs on a meeting of this project that saves no mode of its own. */
    commands: z.object({ suggest: meetingsModeSchema, finish: meetingsModeSchema }),
    ...offerShape,
});
