import { AgentInstructionsError } from "@genesiscz/utils/ai/agent-instructions";
import { agentHere } from "@genesiscz/utils/cli/person";
import type { ConsentKind } from "./types";

/** A yes of a person to learn a voice. Only `personConsent` makes one that `learnVoice` takes. */
export interface PersonConsent {
    readonly by: "person";
    readonly kind: ConsentKind;
    readonly at: string;
    /** The site that the question named. Absent: the person was told that nothing leaves this Mac. */
    readonly sendsTo?: string;
}

const given = new WeakSet<PersonConsent>();

/**
 * Makes the consent of a person. An agent cannot give it, by the same rule as for a recording that is called his own
 * voice in the Studio. A service passes `agent` with what it read from the process behind its caller.
 */
export function personConsent({
    kind,
    sendsTo,
    agent = agentHere(),
    now = new Date(),
}: {
    kind: ConsentKind;
    sendsTo?: string;
    agent?: string | null;
    now?: Date;
}): PersonConsent {
    if (agent !== null) {
        throw new AgentInstructionsError({
            text: `Only a person can say that a voice may be learned, and ${agent} is an agent. No flag skips it. Ask the person to do it in a terminal of their own or in the window.`,
            severity: "error",
            stop: true,
        });
    }

    const consent: PersonConsent = { by: "person", kind, at: now.toISOString(), ...(sendsTo ? { sendsTo } : {}) };
    given.add(consent);
    return consent;
}

/** Refuses an object that was written by hand, and a yes that named another place for the recording. */
export function assertPersonConsent(consent: PersonConsent, sendsTo?: string): void {
    if (!given.has(consent)) {
        throw new Error("A voice is learned only with the consent of a person");
    }

    if (consent.sendsTo !== sendsTo) {
        throw new Error(
            sendsTo
                ? `The recording goes to ${sendsTo}, and the person was not asked about that`
                : `The person said yes to ${consent.sendsTo}, and this voice is learned on this Mac`
        );
    }
}
