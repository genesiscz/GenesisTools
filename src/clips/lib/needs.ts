import type { Scene } from "./conditions";
import { type FactKind, factsOf } from "./facts";

/** What a clip must have before an effect makes sense at all, and what a person reads when it is not there. */
export type Need = "words" | "face" | "webcam" | "chat" | "cut-out" | "music" | "second-clip";

const has =
    (kind: FactKind, why: string) =>
    ({ facts }: Scene) =>
        factsOf(facts, kind).length > 0 ? null : why;

/** Null: the clip has it. */
export const NEEDS: Record<Need, (scene: Scene) => string | null> = {
    words: has("word", "this clip has no words"),
    face: has("head", "no face was found in this clip"),
    webcam: ({ facts, context }) =>
        context.layout.some((span) => span.kind === "stack" || span.kind === "parts") ||
        factsOf(facts, "webcam-box").length > 0
            ? null
            : "no webcam window was found in this clip",
    chat: ({ facts }) =>
        (["chat-spike", "chat-line"] as const).some((kind) => factsOf(facts, kind).length > 0)
            ? null
            : "no chat was saved for this clip, or nobody wrote more than usual",
    "cut-out": has("matte", "nobody cut him out of the picture yet: look at the clip again"),
    music: ({ context }) => (context.music ? null : "no music was put under this clip"),
    "second-clip": ({ context }) => (context.pair ? null : "no second clip of the same moment is paired with it"),
};
