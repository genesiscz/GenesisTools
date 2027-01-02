import { FRAME_FORMATS } from "@genesiscz/utils/recording-editor/formats";
import { z } from "zod";

/** The clip in another shape, such as "16x9". Absent: the clip itself. A change in a shape leaves the clip as it is. */
export const shape = z.enum(FRAME_FORMATS.map((row) => row.id)).optional();
