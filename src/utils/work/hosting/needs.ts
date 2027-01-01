/**
 * What each method of the work store needs of the machine that runs the store, and of the person who calls it. The
 * gate (`callWork`), the `about` method and the client's hidden controls all read this one table, so a method without
 * a row does not compile.
 */
import { type Diagnostic, errorDiagnostic } from "@genesiscz/utils/output/reply";
import type { WorkMethodName } from "../api";
import type { PersonStamp } from "../model/item";
import { type Access, accessAtLeast } from "../people/types";
import type { SecretSlot } from "../remote/routes";

export const CAPABILITIES = [
    "sessions",
    "legacy",
    "triggers",
    "integrations",
    "routines",
    "notify",
    "reminders",
    "repo",
    "paths",
    "machine",
    "vault",
    "mcp",
    "people",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface HostFacts {
    kind: "mac" | "server";
    has: ReadonlySet<Capability>;
    url?: string;
}

/** human: a person, never a person's agent. */
export interface MethodNeeds {
    access: Access;
    human?: true;
    needs: readonly Capability[];
}

/** The sentence a client shows for each capability a host lacks. */
export const CANNOT: Record<Capability, string> = {
    sessions: "This store cannot see or reach agent sessions.",
    legacy: "This store has no old handoff log.",
    triggers: "This store runs no triggers.",
    integrations: "This store reads no other tools: an intake runs on a Mac.",
    routines: "This store tells nothing by itself: a routine runs on a Mac.",
    notify: "This store sends no notifications.",
    reminders: "This store has no Reminders.",
    repo: "This store reads no repository rules.",
    paths: "This store cannot open paths of a machine.",
    machine: "This store has no machine settings.",
    vault: "This store has no vault for secrets.",
    mcp: "This store cannot reach MCP servers.",
    people: "This store has no people: it is the store of one Mac.",
};

/** A Mac with no server: every capability but people. */
export const MAC_HOST_FACTS: HostFacts = {
    kind: "mac",
    has: new Set(CAPABILITIES.filter((capability) => capability !== "people")),
};

const read = (...needs: Capability[]): MethodNeeds => ({ access: "reader", needs });
const member = (...needs: Capability[]): MethodNeeds => ({ access: "member", needs });
const admin = (...needs: Capability[]): MethodNeeds => ({ access: "admin", needs });
const adminHuman = (...needs: Capability[]): MethodNeeds => ({ access: "admin", human: true, needs });

/** One row for each method. A read needs a reader, a write a member, a setting of the store or the host an admin. */
export const METHOD_NEEDS: Record<WorkMethodName, MethodNeeds> = {
    list: read(),
    count: read(),
    projects: read(),
    openers: read("paths"),
    show: read(),
    tree: read(),
    outline: read(),
    facets: read(),
    sessions: read("sessions"),
    changes: read(),
    triage: read(),
    context: read(),
    config: read(),
    configSet: admin("machine"),
    spot: member(),
    add: member(),
    edit: member(),
    move: member(),
    link: member(),
    unlink: member(),
    accept: member(),
    unaccept: member(),
    claim: member(),
    release: member(),
    finish: member(),
    confirm: member(),
    drop: member(),
    comment: member(),
    commentEdit: member(),
    commentDelete: member(),
    proofEdit: member(),
    point: member(),
    unpoint: member(),
    watch: member(),
    watching: read(),
    log: member(),
    reopen: member(),
    pair: member(),
    unpair: member(),
    pull: member(),
    sync: member(),
    addMember: member(),
    handoff: member(),
    tags: read(),
    tagSet: member(),
    tagRename: member(),
    tagDelete: member(),
    uiGet: read(),
    uiSet: member(),
    trigger: member("triggers"),
    untrigger: member("triggers"),
    waits: read(),
    aiUsage: read("machine"),
    reminderDraft: read(),
    reminderWrite: member("machine"),
    reminded: member(),
    week: read(),
    weekAccept: { access: "member", human: true, needs: [] },
    snooze: member("triggers"),
    unsnooze: member(),
    block: member(),
    unblock: member(),
    sprints: read(),
    sprintSet: member(),
    sprintDelete: member(),
    triggers: read("triggers"),
    triggersRun: member("triggers"),
    triggersInstall: admin("triggers", "machine"),
    triggersUninstall: admin("triggers", "machine"),
    integrations: read("integrations"),
    readers: read("integrations"),
    integrationUse: admin("integrations", "machine"),
    reply: member("integrations"),
    outbox: read("integrations"),
    outboxRun: member("integrations"),
    agents: read("sessions"),
    startAgent: admin("sessions"),
    intakeRun: member("integrations"),
    intakeInstall: admin("integrations", "machine"),
    intakeUninstall: admin("integrations", "machine"),
    routines: read("routines"),
    routineSet: admin("routines", "machine"),
    routinesRun: member("routines"),
    routinesInstall: admin("routines", "machine"),
    routinesUninstall: admin("routines", "machine"),
    machineSet: admin("machine"),
    batch: member(),
    about: read(),
    people: read("people"),
    peopleAdd: adminHuman("people"),
    peopleSet: adminHuman("people"),
    connectorShow: read(),
    connectorCheck: read(),
    connectorUse: admin(),
    outside: read(),
    myGet: read("people"),
    mySet: read("people"),
};

/** One row for each kind of secret slot: a new kind does not compile without one. */
export const SLOT_NEEDS: Record<SecretSlot["kind"], MethodNeeds> = {
    "connector-api-token": adminHuman("vault"),
};

/** The caller's standing in a store with people; null in a store without people. */
export type CallerStanding = { access: Access; human: boolean } | null;

export type Refusal = "NO_CAPABILITY" | "NO_ACCESS" | "HUMAN_ONLY";

type Found = { code: "NO_CAPABILITY"; capability: Capability } | { code: "NO_ACCESS" | "HUMAN_ONLY" };

function found(needs: MethodNeeds, host: HostFacts, who: CallerStanding): Found | null {
    const missing = needs.needs.find((capability) => !host.has.has(capability));

    if (missing !== undefined) {
        return { code: "NO_CAPABILITY", capability: missing };
    }

    if (who === null) {
        return null;
    }

    if (!accessAtLeast(who.access, needs.access)) {
        return { code: "NO_ACCESS" };
    }

    return needs.human === true && !who.human ? { code: "HUMAN_ONLY" } : null;
}

/** Pure. null: allowed. Checks the host first, then the caller; who null runs only the capability check. */
export function needsRefusal(input: {
    verb: string;
    needs: MethodNeeds;
    host: HostFacts;
    who: CallerStanding;
}): Diagnostic | null {
    const { verb, needs, host, who } = input;
    const hit = found(needs, host, who);

    if (hit === null) {
        return null;
    }

    if (hit.code === "NO_CAPABILITY") {
        return {
            ...errorDiagnostic("NO_CAPABILITY", `${verb} needs ${hit.capability}. ${CANNOT[hit.capability]}`),
            data: { capability: hit.capability },
        };
    }

    if (hit.code === "NO_ACCESS") {
        return {
            ...errorDiagnostic("NO_ACCESS", `${verb} needs ${needs.access} access; you have ${who?.access}.`),
            data: { need: needs.access, have: who?.access },
        };
    }

    return errorDiagnostic("HUMAN_ONLY", `${verb} is for a person, not for an agent of one.`);
}

/** Pure. null: allowed. who is null in a store without people, where only the capability check runs. */
export function refusalOf(method: WorkMethodName, host: HostFacts, who: CallerStanding): Diagnostic | null {
    return needsRefusal({ verb: method, needs: METHOD_NEEDS[method], host, who });
}

export interface About {
    api: 1;
    store: { kind: "local" } | { kind: "server"; url: string };
    person: (PersonStamp & { access: Access }) | null;
    /** Each capability the host lacks, with the sentence a client shows. */
    cannot: Partial<Record<Capability, string>>;
    /** Derived from METHOD_NEEDS, never listed by hand. */
    refused: Partial<Record<WorkMethodName, Refusal>>;
}

/** What a client may show: the host's gaps and every method the caller would be refused. */
export function aboutOf(input: {
    host: HostFacts;
    person: (PersonStamp & { access: Access }) | null;
    human: boolean;
}): About {
    const { host, person, human } = input;
    const who: CallerStanding = person === null ? null : { access: person.access, human };
    const cannot: Partial<Record<Capability, string>> = {};
    const refused: Partial<Record<WorkMethodName, Refusal>> = {};

    for (const capability of CAPABILITIES) {
        if (!host.has.has(capability)) {
            cannot[capability] = CANNOT[capability];
        }
    }

    for (const method of Object.keys(METHOD_NEEDS) as WorkMethodName[]) {
        const hit = found(METHOD_NEEDS[method], host, who);

        if (hit !== null) {
            refused[method] = hit.code;
        }
    }

    return {
        api: 1,
        store: host.kind === "server" && host.url !== undefined ? { kind: "server", url: host.url } : { kind: "local" },
        person,
        cannot,
        refused,
    };
}
