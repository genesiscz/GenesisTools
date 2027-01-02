/** Measured with the local model: one hour of sound in 4 min 36 s, at full speed. */
const WORK_PER_SECOND = 276 / 3600;
/** Loading the model, once per clip. */
const START_SEC = 4;
const USUAL_LOAD = 0.8;

/** How long the local model works on so much sound, at the load that is usual here. */
export const transcribeWork = (soundSec: number, starts = 1): number =>
    Math.round((soundSec * WORK_PER_SECOND) / USUAL_LOAD + starts * START_SEC);
