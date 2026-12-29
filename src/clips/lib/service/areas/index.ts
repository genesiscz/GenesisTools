import { clipDetailSchema, jobSchema } from "../protocol";
import { audienceMethods } from "./audience/protocol";
import { browseMethods } from "./browse/protocol";
import { clipsMethods } from "./clips/protocol";
import { compilationMethods } from "./compilation/protocol";
import { exportMethods } from "./export/protocol";
import { jobMethods } from "./job/protocol";
import { momentsMethods } from "./moments/protocol";
import { postPlanMethods } from "./post-plan/protocol";
import { recordingMethods } from "./recording/protocol";
import { settingsMethods } from "./settings/protocol";
import { shapeMethods } from "./shape/protocol";
import { todayMethods } from "./today/protocol";
import { videoPostMethods } from "./video-post/protocol";
import { watchMethods } from "./watch/protocol";
import { wordsMethods } from "./words/protocol";

/**
 * The new methods of the window, one folder for each area: its shapes, one invented answer of each method, and the code
 * behind them. `hello` names the methods that a running service has.
 */
export const AREAS = {
    today: todayMethods,
    browse: browseMethods(jobSchema),
    clips: clipsMethods(jobSchema),
    compilation: compilationMethods,
    "video-post": videoPostMethods,
    job: jobMethods(jobSchema),
    watch: watchMethods,
    words: wordsMethods,
    audience: audienceMethods(clipDetailSchema, jobSchema),
    shape: shapeMethods(clipDetailSchema),
    moments: momentsMethods,
    recording: recordingMethods(jobSchema),
    "post-plan": postPlanMethods(jobSchema),
    export: exportMethods,
    settings: settingsMethods,
} as const;
