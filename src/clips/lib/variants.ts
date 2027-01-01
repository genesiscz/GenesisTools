import { SafeJSON } from "@genesiscz/utils/json";
import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Proposal } from "./proposals";
import { layersOf, shapesOf, teaserClips } from "./trace";

/** `three-hooks-0:laughs` names one version of a proposal; without a version it is the first one. */
export function parseChoice(value: string): { id: string; variant: string | null } {
    const at = value.lastIndexOf(":");
    return at < 0 ? { id: value, variant: null } : { id: value.slice(0, at), variant: value.slice(at + 1) };
}

/** The proposal with another of its versions chosen: `ops` is always what an accept writes. */
export function choose(proposal: Proposal, variant: string | null): Proposal {
    if (variant === null) {
        return proposal;
    }

    const found = proposal.variants?.find((item) => item.id === variant);

    if (!found) {
        const known = proposal.variants?.map((item) => `${proposal.id}:${item.id}`).join(", ");
        throw new Error(
            `${proposal.id} has no version ${variant}. ${known ? `Versions: ${known}` : "It has only one."}`
        );
    }

    const values = found.values && { values: { ...proposal.values, ...found.values } };
    return { ...proposal, variant: found.id, ops: found.ops, ...values };
}

/**
 * What only this version does. Two versions of a bleep mute the same words, so a common operation in the edit does not
 * say which of them stands there.
 */
export function ownOps(proposal: Proposal): EditOp[] {
    const others = new Set(
        (proposal.variants ?? [])
            .filter((item) => item.id !== proposal.variant)
            .flatMap((item) => item.ops.map((op) => SafeJSON.stringify(op)))
    );
    const own = proposal.ops.filter((op) => !others.has(SafeJSON.stringify(op)));
    return own.length > 0 ? own : proposal.ops;
}

/** A text that was moved in the editor is still the same one; this far away it is another one. */
const SAME_TEXT_US = 1_500_000;

/** The operations that take an accepted version out of the edit again, so that another version can stand in its place. */
export function withoutHook(proposal: Proposal, edit: EditProject): EditOp[] {
    return proposal.ops.flatMap((op): EditOp[] => {
        if (op.op === "text") {
            const atUs = timeToUs(op.from);
            return (edit.texts ?? [])
                .filter((note) => note.text === op.text && Math.abs(note.startUs - atUs) < SAME_TEXT_US)
                .map((note): EditOp => ({ op: "untext", id: note.id }));
        }

        if (op.op === "shape") {
            return shapesOf(op, edit).map((id): EditOp => ({ op: "unshape", id }));
        }

        if (op.op === "layerAdd") {
            return layersOf(op, edit).map((id): EditOp => ({ op: "layerRemove", id }));
        }

        if (op.op === "voiceover") {
            const atUs = timeToUs(op.at ?? 0);
            return (edit.audio.voiceovers ?? [])
                .filter((clip) => clip.file === op.file && clip.atUs === atUs)
                .map((clip): EditOp => ({ op: "unvoiceover", id: clip.id }));
        }

        if (op.op === "audioMute") {
            const fromUs = timeToUs(op.from);
            return (edit.audio.lanes ?? [])
                .filter((lane) => lane.id === op.id)
                .flatMap((lane) => lane.mutedRanges ?? [])
                .filter((part) => part.startUs === fromUs)
                .map((part): EditOp => ({ op: "audioUnmute", id: op.id, part: part.id }));
        }

        if (op.op === "redact") {
            const fromUs = timeToUs(op.from);
            return (edit.redactions ?? [])
                .filter((part) => part.label === op.label && part.startUs === fromUs)
                .map((part): EditOp => ({ op: "unredact", id: part.id }));
        }

        return teaserClips(op, edit).map((clip): EditOp => ({ op: "deleteClip", clip }));
    });
}
