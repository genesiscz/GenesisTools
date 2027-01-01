import { canonicalAgent } from "@genesiscz/utils/agent/recipient";
import { getAgentRuntimeContext } from "@genesiscz/utils/agent/runtime";
import { agentHere } from "@genesiscz/utils/cli/person";
import { type Clip, type ClipInput, changeClip } from "./clip";
import type { Actor, Decision } from "./decision";
import { changeDraft, readDraft } from "./prepare/state";

/** The programs above this one do not change while it runs, and to read them takes a while. */
let above: { harness: string | null } | undefined;
const agentAbove = () => {
    above ??= { harness: agentHere() };
    return above.harness;
};

/** Who asks through the window or at a terminal. */
export const PERSON: Actor = { kind: "person", name: null, session: null };

/**
 * Who runs this process: an agent when a harness started it, else the person at the terminal. The environment says it,
 * and when somebody cleared that, the programs above this one do.
 */
export function actorHere(): Actor {
    const { agent: named, isInAgent, sessionId } = getAgentRuntimeContext();
    const agent = isInAgent || named !== "unknown" ? named : agentAbove();
    return agent === null ? PERSON : { kind: "agent", name: canonicalAgent(agent) ?? agent, session: sessionId };
}

/** Where a clip of before 2026-12-28 came from: only those say nothing about it. */
function originOf({ origin, candidateId }: Clip): NonNullable<ClipInput["origin"]> {
    return origin ?? (candidateId ? { kind: "moment", momentId: candidateId } : { kind: "file" });
}

/**
 * What a person or an agent said about a clip. A clip of before 2026-12-28 has it in the draft of its preparation, and
 * one that somebody cut by name was wanted.
 */
export function decisionOf(clip: Clip): Decision | null {
    if (clip.decision || clip.origin) {
        return clip.decision;
    }

    const draft = readDraft(clip.id);

    if (draft) {
        const is = { draft: null, picked: "kept" as const, dropped: "dropped" as const }[draft.state];
        return is && { is, by: PERSON, at: draft.preparedAt };
    }

    return clip.candidateId ? { is: "kept", by: PERSON, at: clip.createdAt } : null;
}

/** Keep, Drop, or null to take it back. No file of the clip is deleted. */
export function decideClip(clipId: string, is: Decision["is"] | null, by: Actor, now = new Date()): Clip {
    const decision = is && { is, by, at: now.toISOString() };
    const clip = changeClip(clipId, (saved) => ({ decision, origin: originOf(saved) }));

    if (readDraft(clipId)) {
        // An older window reads it here.
        const state = is === "kept" ? "picked" : (is ?? "draft");
        changeDraft(clipId, () => ({ state }));
    }

    return clip;
}
