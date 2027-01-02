/**
 * The words of the status bar for a write of this tab: what was done, to which items, and how long the round trip took;
 * or why it was not saved. Reads and settings saves (`uiSet`, `mySet`) are not actions.
 */
import type { WorkCallRecord } from "@app/work/ui/lib/api";

export interface LastAction {
    ok: boolean;
    /** The line: "Finished w_ucx2q532 · 61 ms", "Not saved: claim w_ucx2q532". */
    text: string;
    /** Why a write was not saved; it names the rule and, when the store knows one, the next step. */
    reason?: string;
}

interface Words {
    past: string;
    verb: string;
    /** How a failure starts, for a call that saves nothing. Default: "Not saved". */
    lost?: string;
}

/** A method this table does not know reads "Saved". */
const WORDS: Record<string, Words> = {
    accept: { past: "Accepted", verb: "accept" },
    add: { past: "Added", verb: "add" },
    addMember: { past: "Added to a handoff", verb: "add to a handoff" },
    batch: { past: "Saved several changes", verb: "save several changes" },
    block: { past: "Blocked", verb: "block" },
    claim: { past: "Claimed", verb: "claim" },
    comment: { past: "Commented on", verb: "comment on" },
    commentDelete: { past: "Deleted a comment on", verb: "delete a comment on" },
    commentEdit: { past: "Edited a comment on", verb: "edit a comment on" },
    configSet: { past: "Saved the configuration", verb: "save the configuration" },
    confirm: { past: "Confirmed", verb: "confirm" },
    connectorUse: { past: "Saved the tracker connection", verb: "save the tracker connection" },
    drop: { past: "Dropped", verb: "drop" },
    edit: { past: "Edited", verb: "edit" },
    finish: { past: "Finished", verb: "finish" },
    handoff: { past: "Made the handoff", verb: "make the handoff" },
    intakeRun: { past: "Looked for new items", verb: "look for new items", lost: "Not done" },
    integrationUse: { past: "Saved the integration", verb: "save the integration" },
    link: { past: "Linked", verb: "link" },
    log: { past: "Logged on", verb: "log on" },
    machineSet: { past: "Saved a setting of this Mac", verb: "save a setting of this Mac" },
    move: { past: "Moved", verb: "move" },
    pair: { past: "Paired", verb: "pair" },
    peopleAdd: { past: "Added a person", verb: "add a person" },
    peopleSet: { past: "Saved a person", verb: "save a person" },
    point: { past: "Added an attachment to", verb: "add an attachment to" },
    proofEdit: { past: "Edited the proof of", verb: "edit the proof of" },
    release: { past: "Released", verb: "release" },
    reminded: { past: "Noted a reminder on", verb: "note a reminder on" },
    reminderWrite: { past: "Wrote a reminder about", verb: "a reminder about", lost: "Not written" },
    reopen: { past: "Reopened", verb: "reopen" },
    reply: { past: "Sent the answer of", verb: "the answer of", lost: "Not sent" },
    routineSet: { past: "Saved the routine", verb: "save the routine" },
    routinesRun: { past: "Ran the routines", verb: "the routines", lost: "Not run" },
    snooze: { past: "Snoozed", verb: "snooze" },
    spot: { past: "Spotted", verb: "spot" },
    sprintDelete: { past: "Deleted a sprint", verb: "delete a sprint" },
    sprintSet: { past: "Saved a sprint", verb: "save a sprint" },
    startAgent: { past: "Started an agent on", verb: "an agent on", lost: "Not started" },
    sync: { past: "Synced", verb: "sync" },
    tagDelete: { past: "Deleted a tag", verb: "delete a tag" },
    tagRename: { past: "Renamed a tag", verb: "rename a tag" },
    tagSet: { past: "Saved a tag", verb: "save a tag" },
    trigger: { past: "Set an event on", verb: "set an event on" },
    unaccept: { past: "Took back the acceptance of", verb: "take back the acceptance of" },
    unblock: { past: "Unblocked", verb: "unblock" },
    unlink: { past: "Unlinked", verb: "unlink" },
    unpair: { past: "Unpaired", verb: "unpair" },
    unpoint: { past: "Removed an attachment from", verb: "remove an attachment from" },
    unsnooze: { past: "Ended the snooze of", verb: "end the snooze of" },
    untrigger: { past: "Removed an event from", verb: "remove an event from" },
    watch: { past: "Watching", verb: "watch" },
    weekAccept: { past: "Planned", verb: "plan" },
};

const SETTINGS_SAVES: ReadonlySet<string> = new Set(["mySet", "uiSet"]);

/** The items of a line: the one ref whole, or how many. */
function itemsWords(refs: readonly string[]): string {
    if (refs.length === 0) {
        return "";
    }

    return refs.length === 1 ? ` ${refs[0]}` : ` ${refs.length} items`;
}

export function timeWords(ms: number): string {
    return ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function bareReason(reason: string): string {
    const bare = reason.replace(/^Not saved:\s*/, "");
    return bare === reason ? reason : `${bare.charAt(0).toUpperCase()}${bare.slice(1)}`;
}

/** The action of a finished call; undefined for a read, a dry run and a settings save. */
export function lastActionOf(call: WorkCallRecord): LastAction | undefined {
    if (!call.write || SETTINGS_SAVES.has(call.method)) {
        return undefined;
    }

    const words: Words = Object.hasOwn(WORDS, call.method) ? WORDS[call.method] : { past: "Saved", verb: call.method };
    const items = itemsWords(call.refs);

    if (call.ok) {
        return { ok: true, text: `${words.past}${items} · ${timeWords(call.ms)}` };
    }

    return {
        ok: false,
        text: `${words.lost ?? "Not saved"}: ${words.verb}${items}`,
        // A lost write's own words start with "Not saved:" too, which the line above already says.
        ...(call.reason === undefined || call.reason === "" ? {} : { reason: bareReason(call.reason) }),
    };
}
