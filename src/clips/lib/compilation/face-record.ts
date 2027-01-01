import { z } from "zod";

/**
 * What the edit of a clip in another shape took over from the clip, and what came along with it. It says later whether
 * somebody changed a thing in this shape: then it is not like that any more.
 */
export const faceRecordSchema = z.object({
    /** Section -> sha of what was taken over. */
    wrote: z.record(z.string(), z.string()),
    /** Which of its texts are the captions that were taken over. */
    captions: z.array(z.string()),
    /** The effects that came along from the clip, by their id: a sha of what was chosen about each. */
    follows: z.record(z.string(), z.string()).default({}),
    /** Effects of the clip that somebody took out in this shape alone. */
    out: z.array(z.string()).default([]),
});
export type FaceRecord = z.infer<typeof faceRecordSchema>;
