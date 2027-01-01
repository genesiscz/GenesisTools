import type { ChatRecording } from "../types";

/**
 * What a source needs once for a recording (a channel id, a loaded day of a log): made at the first ask and shared by
 * the stretches that are read side by side. A failed make is tried again at the next ask.
 */
export function perRecording<T>(
    make: (recording: ChatRecording, signal?: AbortSignal) => Promise<T>
): (recording: ChatRecording, signal?: AbortSignal) => Promise<T> {
    const made = new WeakMap<ChatRecording, Promise<T>>();
    return (recording, signal) => {
        let value = made.get(recording);

        if (!value) {
            value = make(recording, signal);
            made.set(recording, value);
            value.catch(() => made.delete(recording));
        }

        return value;
    };
}
