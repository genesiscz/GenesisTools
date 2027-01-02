import type { Detector } from "../detector";
import { fall } from "./fall";
import { gap } from "./gap";
import { laugh } from "./laugh";
import { memory } from "./memory";
import { pace } from "./pace";
import { pause } from "./pause";
import { pitch, pitchPeak } from "./pitch";
import { repeats } from "./repeats";
import { tilt } from "./tilt";

export const DETECTORS: readonly Detector[] = [pause, gap, pitch, pitchPeak, repeats, memory, pace, laugh, tilt, fall];
