import { z } from "zod";

/**
 * Which microphone a recording keeps to while it records: the one the call app has open (else the default input), the
 * system's default input, or the one of its start.
 */
export const MICROPHONE_FOLLOWS = ["call", "system", "off"] as const;
export type MicrophoneFollowMode = (typeof MICROPHONE_FOLLOWS)[number];

export interface MicrophoneFollow {
    mode: MicrophoneFollowMode;
    /** The bundle ids of the apps whose use of a microphone counts as a call. */
    callApps: readonly string[];
}

/** A microphone a recording used from `at` on. */
export const recordedMicrophoneSchema = z.object({
    at: z.iso.datetime(),
    /** The device UID, as `audio.setInput` takes it. */
    id: z.string(),
    name: z.string(),
    /** `built-in`, `usb`, `bluetooth`, … */
    transport: z.string(),
    /** Why it was chosen; a reason of a newer recorder stays as it is. */
    reason: z.string(),
});
export type RecordedMicrophone = z.infer<typeof recordedMicrophoneSchema>;

/** The live event `microphone`: the microphone in use from now on, or none. */
export interface MicrophoneChange {
    microphone: RecordedMicrophone | null;
    /** When it happened, in both cases. */
    at: string;
    /** The sound that is missing before the new microphone. */
    lostMs?: number;
    /** Why the one before it stopped. */
    cause?: string;
}

/** ax-tool's own events of its sound session. */
export const microphoneEventSchemas = [
    recordedMicrophoneSchema.extend({
        event: z.literal("microphone"),
        lostMs: z.number().nonnegative().optional(),
        cause: z.string().optional(),
    }),
    z.object({ event: z.literal("microphone-lost"), at: z.iso.datetime(), cause: z.string() }),
] as const;

const REASONS: Readonly<Record<string, string>> = {
    call: "the call app uses it",
    default: "the default input of this Mac",
    fixed: "chosen by name",
    gone: "the one before went away",
    "bluetooth-idle": "no app used the Bluetooth microphone",
    "no-default": "the default input could not be used",
};

export function microphoneReasonText(reason: string): string {
    return REASONS[reason] ?? reason;
}
