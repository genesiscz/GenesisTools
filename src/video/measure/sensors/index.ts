import type { SensorId } from "@genesiscz/utils/video/measure/channel";
import { faceSensor } from "./face";
import { heardSensor } from "./heard";
import { pointsSensor } from "./points";
import { turnsSensor } from "./turns";
import type { Sensor } from "./types";
import { voiceSensor } from "./voice";
import { wordsSensor } from "./words";

export const SENSORS: Record<SensorId, Sensor> = {
    voice: voiceSensor,
    face: faceSensor,
    points: pointsSensor,
    heard: heardSensor,
    words: wordsSensor,
    turns: turnsSensor(),
};
