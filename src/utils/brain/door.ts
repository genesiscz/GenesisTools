/**
 * The seam between the actions registry's `brain` area and the brain tool. The area lives in `src/utils` and cannot
 * import the tool, which reads the sources and asks the model. The tool registers its door when it starts; with none
 * registered, the area's way passes with a reason.
 */
import type { BrainMethodName } from "./api";

export interface BrainDoorReply {
    ok: boolean;
    data?: unknown;
    /** A refusal in the tool's words, and what helps. */
    error?: string;
    fix?: string;
}

export interface BrainDoor {
    /** reader: "model" for an agent, which gets only what the owner opened to models. */
    call(method: BrainMethodName, params: unknown, reader: "owner" | "model"): Promise<BrainDoorReply>;
}

let registered: BrainDoor | null = null;

export function registerBrainDoor(door: BrainDoor | null): void {
    registered = door;
}

export function brainDoor(): BrainDoor | null {
    return registered;
}
