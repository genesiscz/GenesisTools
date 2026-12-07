import { errors } from "telegram";

/** Seconds Telegram asks to wait, for a flood wait GramJS did not sleep through itself; null for any other error. */
export function floodWaitSeconds(err: unknown): number | null {
    if (err instanceof errors.FloodWaitError) {
        return err.seconds;
    }

    if (err instanceof Error) {
        const match = /FLOOD_WAIT_(\d+)/.exec(err.message);

        if (match) {
            return Number.parseInt(match[1], 10);
        }
    }

    return null;
}
