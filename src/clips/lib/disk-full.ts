import { errorText } from "./error-text";

/** The system, ffmpeg and the app each say it in their own words. */
export const DISK_FULL =
    /ENOSPC|EDQUOT|no space left|out of space|enough (?:free |disk )?space|volume .{0,80} is full/iu;

export const isDiskFull = (error: unknown): boolean => DISK_FULL.test(errorText(error));

/** What a job says that waits for room. The label is what the person asked for, and its names have their quotes already. */
export const waitsForRoom = (label: string): string =>
    `Your disk is full: ${label} waits. It goes on by itself when there is room.`;
