import { basename, dirname } from "node:path";
import { modelCallsHere, whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import { gitCommonRoot } from "@genesiscz/utils/agent/identity";
import type { IdentityFacet } from "@genesiscz/utils/agent/identity/types";
import type { Caller } from "@genesiscz/utils/work/door";
import type { Actor } from "@genesiscz/utils/work/model/item";
import type { Access } from "@genesiscz/utils/work/people/types";

/**
 * The only place an `Actor` is built for a call: this process, the owner at a surface of this Mac, or a person a
 * server entry admitted (with the claims of the agent or browser that speaks for them). `access` is the caller's
 * standing in a store with people; null for the owner of a Mac.
 */
export function actorOf(
    caller: Caller,
    options: { model?: boolean } = {}
): { actor: Actor; project: string; access: Access | null; claimedLineage?: readonly string[] } {
    if (caller.kind === "person") {
        const { admitted, claims, project } = caller;
        // The claims are what the caller says of its session; the person and the access come from the entry's proof.
        const actor: Actor = {
            kind: claims.kind,
            harness: claims.harness,
            sessionId: claims.sessionId,
            sessionTitle: claims.sessionTitle,
            model: claims.model,
            host: claims.host,
            subagentId: claims.subagentId,
            project,
            repoRoot: null,
            branch: claims.branch,
            commitSha: claims.commitSha,
            person: admitted.person,
        };
        // The claimed lead sessions ride beside the actor, keyed by the person later: never another person's claims.
        const lineage = claims.lineage ?? [];
        return { actor, project, access: admitted.access, ...(lineage.length > 0 ? { claimedLineage: lineage } : {}) };
    }

    if (caller.kind === "surface") {
        return { ...ownerAtSurface(caller.project, caller.surface), access: null };
    }

    return { ...actorHere({ ...options, ...(caller.model ? { byModel: true } : {}) }), access: null };
}

/** The calling session as an actor, and its project: the folder name of the main checkout. Only a person is the owner. */
export function actorHere(options: { model?: boolean; byModel?: true; behind?: (pid: number) => object | null } = {}): {
    actor: Actor;
    project: string;
} {
    // The model facet reads the transcript (about 400 ms); a read that does not record the actor skips it.
    const facets: IdentityFacet[] =
        options.model === false ? ["cwd", "git", "title", "host"] : ["cwd", "git", "title", "model", "host"];
    const identity = whoIsCallingHere({ facets });
    const cwd = identity.cwd ?? process.cwd();
    const common = gitCommonRoot(cwd);
    // The common git dir is `<main checkout>/.git`; the project is the main checkout's folder name.
    const project =
        common !== null && basename(common) === ".git" && identity.repoRoot !== null
            ? basename(dirname(common))
            : basename(identity.repoRoot ?? common ?? cwd);
    const actor: Actor = {
        kind: identity.isInAgent || options.byModel || modelCallsHere({ behind: options.behind }) ? "agent" : "owner",
        harness: identity.agent,
        sessionId: identity.sessionId,
        sessionTitle: identity.sessionTitle ?? null,
        model: identity.model ?? null,
        host: identity.host ?? null,
        subagentId: identity.subagentId ?? null,
        project,
        repoRoot: identity.repoRoot ?? null,
        branch: identity.branch ?? null,
        commitSha: identity.commitSha ?? null,
    };
    return { actor, project };
}

/**
 * The owner at a surface of this Mac (the hub, the widget), when a call comes through the actions service: the
 * service's own environment names whoever started it, never the person who clicked.
 */
export function ownerAtSurface(project: string, surface: string): { actor: Actor; project: string } {
    return {
        actor: {
            kind: "owner",
            harness: surface,
            sessionId: null,
            sessionTitle: null,
            model: null,
            host: null,
            subagentId: null,
            project,
            repoRoot: null,
            branch: null,
            commitSha: null,
        },
        project,
    };
}
