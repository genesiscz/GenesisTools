import { meetingParts } from "./parts";
export type Operation = keyof typeof meetingParts;
export const operations = Object.freeze(
    Object.keys(meetingParts).filter((key): key is Operation => Object.hasOwn(meetingParts, key))
);
export type Parts = { readonly [K in Operation]: (typeof meetingParts)[K]["ids"][number] };
export type BindingChange = { [K in Operation]: { operation: K; adapter: Parts[K] } }[Operation];

export interface MeetingsMode {
    readonly parts: Parts;
    readonly review: "ordinary" | "blind-expert";
}
type ModeDefinition = { review?: MeetingsMode["review"] } & (
    | { extends?: never; parts: Parts }
    | { extends: MeetingsMode; parts: Partial<Parts> }
);
export function defineMeetingsMode(definition: ModeDefinition): MeetingsMode {
    const parts = definition.extends ? { ...definition.extends.parts, ...definition.parts } : definition.parts;
    const review = definition.review ?? definition.extends?.review ?? "ordinary";
    if (review !== "ordinary" && review !== "blind-expert") {
        throw new Error("Invalid meeting review");
    }
    if (Object.keys(parts).length !== operations.length) {
        throw new Error("Missing or extra meeting operation");
    }
    for (const op of operations) {
        if (!Object.hasOwn(parts, op) || !meetingParts[op].ids.some((id) => id === parts[op])) {
            throw new Error(`Invalid binding for ${op}`);
        }
    }
    if (parts.speech !== parts.diarize) {
        throw new Error("The native backend binds speech and diarize together");
    }
    return Object.freeze({ parts: Object.freeze({ ...parts }), review });
}

export function substitute(base: MeetingsMode, change: BindingChange) {
    const bundle =
        change.operation === "speech" || change.operation === "diarize"
            ? { speech: change.adapter, diarize: change.adapter }
            : {};
    return defineMeetingsMode({ ...base, parts: { ...base.parts, [change.operation]: change.adapter, ...bundle } });
}
