import { APICallError } from "ai";
import type { MediaFailure } from "../plugin-types";

/** It answers 401 for a wrong key and for an empty account alike; the body tells them apart. */
export function elevenLabsFailure(error: unknown): MediaFailure | null {
    if (!APICallError.isInstance(error) || error.statusCode !== 401) {
        return null;
    }

    return /quota_exceeded/.test(error.message)
        ? { code: "empty", text: "The ElevenLabs account has no credits left for this sentence." }
        : null;
}
