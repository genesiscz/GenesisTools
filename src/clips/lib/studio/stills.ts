import { existsSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { videoNeeds } from "./check";
import { sourceNames } from "./cited";
import { FPS } from "./layout";
import { guessedSeconds, type OrderDoor } from "./needs";
import { guessedClock } from "./scenes/clock";
import { type ShotPlan, shotKey, shotStill } from "./shots";
import { spokenForm } from "./spoken";
import { readVideo, studioDir } from "./store";

export interface StillRequest {
    videoId: string;
    scene: string;
    shot?: string;
    /** In the shot. Without it a moment late in the shot, when everything stands in its place. */
    atSec?: number;
    width?: number;
    door: OrderDoor;
}

/** A small picture of one shot, also before there is a voice. The same question again costs nothing. */
export async function stillOfShot({
    videoId,
    scene: sceneId,
    shot: shotId,
    atSec,
    width = 360,
    door,
}: StillRequest): Promise<{ path: string; atSec: number; seconds: number }> {
    const video = readVideo(videoId);
    const scene = video.scenes.find((item) => item.id === sceneId);
    const shot = shotId ? scene?.shots.find((item) => item.id === shotId) : scene?.shots[0];

    if (!scene || !shot) {
        throw new Error(`The video has no shot ${sceneId}${shotId ? `/${shotId}` : ""}`);
    }

    const needs = videoNeeds(video, door, "draft").filter((need) => need.scene === sceneId);
    const spoken =
        needs.find((need) => need.part === "voice")?.order?.file?.seconds ?? guessedSeconds(spokenForm(scene));
    const { seconds, words } = guessedClock({
        say: scene.say,
        seconds: spoken,
        from: shot.fromWord,
        until: scene.shots[scene.shots.indexOf(shot) + 1]?.fromWord,
    });
    const plan: ShotPlan = {
        see: shot.see,
        frames: Math.round(seconds * FPS),
        colors: video.series.look.colors,
        language: video.series.language,
        found: video.found,
        made: needs.find((need) => need.part === `${shot.id}/picture`)?.order?.file ?? null,
        sources: sourceNames(video),
        words,
    };
    const at = atSec ?? seconds * 0.85;
    const path = join(studioDir(videoId, "stills"), `${shotKey(plan)}-${Math.round(at * 1000)}-${width}.jpg`);

    if (!existsSync(path)) {
        atomicWriteFileSync(path, await shotStill({ plan, atSec: at, width }));
    }

    return { path, atSec: at, seconds };
}
