import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { openProject } from "@app/recorder/lib/edit";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file";
import { faceEditPath } from "../paths";
import { type FaceRecord, faceRecordSchema } from "./face-record";
import type { Face } from "./faces";

export { faceEditPath } from "../paths";

export const faceRecordPath = (clipId: string, format: string) =>
    join(dirname(faceEditPath(clipId, format)), "face.json");
const faceFileSchema = faceRecordSchema.extend({
    version: z.literal(1),
    /** The video that it was opened from last. Its captions have the style of that video until somebody chooses another. */
    video: z.object({ id: z.string(), entry: z.string() }).optional(),
});
type FaceFile = z.infer<typeof faceFileSchema>;

export const readFaceFile = (clipId: string, format: string): FaceFile | undefined =>
    readJsonFile(faceRecordPath(clipId, format), faceFileSchema);

export interface SavedFace extends Face {
    record: FaceRecord;
}

/** What somebody did with this clip in this shape, or null when nobody did yet. */
export async function savedFace(clipId: string, format: string): Promise<SavedFace | null> {
    const path = faceEditPath(clipId, format);
    const file = readFaceFile(clipId, format);

    if (!file || !existsSync(path)) {
        return null;
    }

    const { version: _version, video: _video, ...record } = file;
    return { edit: (await openProject(path)).project, wrote: record.wrote, captions: record.captions, record };
}

/** Saves what the shape took over. Without a `video` the one that is there stays. */
export function saveFaceRecord(clipId: string, format: string, record: FaceRecord, video?: FaceFile["video"]): void {
    const { wrote, captions, follows, out } = record;
    const from = video ?? readFaceFile(clipId, format)?.video;
    writeJsonFile(faceRecordPath(clipId, format), faceFileSchema, {
        ...{ version: 1, wrote: { ...wrote }, captions: [...captions], follows: { ...follows }, out: [...out] },
        ...(from ? { video: from } : {}),
    });
}
