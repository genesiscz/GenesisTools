import type { EditOp } from "@genesiscz/utils/recording-editor/project";

type FrameOp = Extract<EditOp, { op: "frame" }>;

/** The 9:16 picture that fills the screen. Both layouts write the same one, so they can stand in one clip. */
export function portraitFrame(layout?: FrameOp["layout"]): FrameOp {
    return {
        op: "frame",
        aspect: "9:16",
        fit: "cover",
        padding: 0,
        cornerRadius: 0,
        shadow: false,
        background: { kind: "color", colors: ["#000000"] },
        ...(layout ? { layout } : {}),
    };
}
