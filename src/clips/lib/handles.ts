import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { LAYOUT_LAYERS } from "./claims";
import { type Box, boxSchema } from "./facts";
import type { EffectParam } from "./params";
import { looksOf, textBox } from "./place-text";
import type { Proposal } from "./proposals";

/** A text or a card in the finished picture that a hand can take: where it stands, and which controls it moves. */
export const handleSchema = z.object({
    kind: z.enum(["text", "card"]),
    fromSec: z.number(),
    toSec: z.number(),
    /** 0..1 of the finished picture. */
    box: boxSchema,
    /** The words, for a text. */
    text: z.string().nullable(),
    /** The controls that a drag, a corner and a double click change; null when the effect has none for it. */
    place: z.string().nullable(),
    size: z.string().nullable(),
    words: z.string().nullable(),
});
export type Handle = z.infer<typeof handleSchema>;

const share = (value: number) => Math.min(1, Math.max(0, value));
const inPicture = (box: Box): Box => ({
    x: share(box.x),
    y: share(box.y),
    width: share(box.width),
    height: share(box.height),
});

type LayerOp = Extract<EditOp, { op: "layerAdd" }>;

/** The height of a card follows from the shape of what it shows. A picture file is taken as a square. */
function cardBox(
    op: LayerOp,
    source: { width: number; height: number },
    canvas: { width: number; height: number }
): Box {
    const { x = 0.5, y = 0.5, width = 0.35 } = op;
    const crop = op.crop ?? { x: 0, y: 0, width: 1, height: 1 };
    const shape = op.kind === "video" ? (crop.height * source.height) / (crop.width * source.width) : 1;
    const height = (width * canvas.width * shape) / canvas.height;
    return { x: x - width / 2, y: y - height / 2, width, height };
}

export function handlesOf(
    proposal: Pick<Proposal, "ops">,
    params: readonly EffectParam[],
    { source, canvas }: { source: { width: number; height: number }; canvas: { width: number; height: number } }
): Handle[] {
    const named = (test: (param: EffectParam) => boolean) => params.find(test)?.id ?? null;
    const controls = {
        place: named((param) => param.kind === "place"),
        size: named((param) => param.part === "size"),
        words: named((param) => param.kind === "text" || param.kind === "lines"),
    };
    const looks = looksOf(proposal.ops);
    return proposal.ops.flatMap((op): Handle[] => {
        if (op.op === "text") {
            const place = op.track?.[0] ?? { x: op.x ?? 0.5, y: op.y ?? 0.12 };
            const box = textBox(op, place, canvas, looks);
            const times = { fromSec: Number(op.from), toSec: Number(op.to) };
            return [{ kind: "text", ...times, box: inPicture(box), text: op.text, ...controls }];
        }

        // A layout fills the picture, so there is nothing of it to take in the hand.
        if (op.op !== "layerAdd" || LAYOUT_LAYERS.has(op.name ?? "") || (op.width ?? 0.35) >= 1) {
            return [];
        }

        const times = { fromSec: (op.startUs ?? 0) / 1e6, toSec: (op.endUs ?? 0) / 1e6 };
        return [
            {
                kind: "card",
                ...times,
                box: inPicture(cardBox(op, source, canvas)),
                text: null,
                ...controls,
                words: null,
            },
        ];
    });
}
