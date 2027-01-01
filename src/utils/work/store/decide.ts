import { workShowCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import type { Diagnostic, NextAction } from "@genesiscz/utils/output/reply";
import { errorDiagnostic, infoDiagnostic, warningDiagnostic } from "@genesiscz/utils/output/reply";
import { mentionsOf } from "../mentions";
import type { Change, ContextStamp, ContextStampFact, NewChange } from "../model/change";
import { identityOf } from "../model/identity";
import type {
    Actor,
    CloseCheck,
    Item,
    ItemFields,
    ItemFieldsPatch,
    ItemId,
    ItemPlan,
    OutsideBlocker,
    PlainFields,
    PlainFieldsPatch,
    Pointer,
    WaitingFor,
} from "../model/item";
import { asItemId, mergeFields, plainFields } from "../model/item";
import type { Origin } from "../model/origin";
import type {
    CreatedPayload,
    ItemPatch,
    MovedPayload,
    ReleasedPayload,
    RemindedPayload,
    TriggeredPayload,
} from "../model/payloads";
import { RANK_CROWDED, RANK_ROOMY, rankBetween, ranksBetween } from "../model/rank";
import type { ItemState, ItemType, LinkKind, LogResult, Role, Severity, WaitKind } from "../model/vocab";
import { isDerivedTag, isOpenState, tagsForState } from "../model/vocab";
import type { DeliveryReceipt, LegacyAction } from "../ports";
import { RULE_FIELDS, type RuleField, type WriteVerb } from "../rules/config";
import { allows, DEFAULT_RULES, type ResolvedRules } from "../rules/resolve";
import { roleAskOf, rolesOf } from "../rules/roles";
import { SNOOZE_WHO } from "../snooze";
import { retagged } from "../tags";
import { EVENT_PROOF, INTAKE_TRIGGER_ID, type ReminderId, type TriggerDef } from "../triggers/types";
import type { ReminderChange, ReminderMark } from "../wire";
import { claimKeyOf, type Membership, type Resolved, type StoreView } from "./view";

/** What an integration may file. It never judges a severity, so an entry has none. */
export type IntakeItemType = Extract<ItemType, "todo" | "task" | "bug" | "check">;

/** One thing that an integration found: what `take-in` files as a spotted item. */
export interface IntakeEntry {
    title: string;
    type: IntakeItemType;
    project: string;
    origin: Origin;
    /** Other origin keys that the same fact may have been filed under (a recording that was joined later). */
    formerly: readonly string[];
    due?: string;
    /** Someone else owes it: the item waits for them. */
    waitsFor?: string;
    /** The event outside that ends the item, or says something about it. */
    watch?: Pick<TriggerDef, "kind" | "target" | "on" | "arg" | "effect">;
    severity?: Severity;
}

/** The wait params of add and edit. The store builds WaitingFor from them and stamps `since`; null clears a part. */
export interface WaitPatch {
    who?: string;
    /** null: back to the default, answer. */
    what?: WaitKind | null;
    note?: string | null;
    link?: string | null;
}

/** The close-check params of add and edit; a null command clears only the command. */
export interface CloseCheckPatch {
    text?: string;
    command?: string | null;
}

/** The forge item a review wait's link names, as a kind accepted and normalized it (P3 decision 8). */
export interface ReviewTarget {
    kind: string;
    target: string;
}

export type WorkCommand =
    | {
          verb: "spot";
          title: string;
          type: ItemType;
          fields: PlainFields;
          severity?: Severity;
          during?: string;
          project?: string;
      }
    | {
          verb: "add";
          title: string;
          type: ItemType;
          severity?: Severity;
          body?: string;
          acceptance?: string;
          parent?: string;
          under?: string;
          for?: string;
          tags?: string[];
          fields?: PlainFields;
          wait?: WaitPatch;
          closeCheck?: CloseCheckPatch;
          /** The handler's reading of a review wait's link; the store arms its approved trigger. */
          reviewTarget?: ReviewTarget;
          project?: string;
      }
    | {
          verb: "edit";
          ref: string;
          type?: ItemType;
          /** `null` clears it. */
          severity?: Severity | null;
          /** `null` takes the item out of its parent. */
          parent?: string | null;
          for?: string;
          title?: string;
          /** Markdown; `null` or an empty text clears it. */
          body?: string | null;
          acceptance?: string | null;
          /** The whole new list of tags. */
          tags?: string[];
          /** A `null` value clears that field. The wait, the close check and triggers have their own params. */
          fields?: PlainFieldsPatch;
          /** `null` clears the wait. */
          wait?: WaitPatch | null;
          /** `null` clears the close check. */
          closeCheck?: CloseCheckPatch | null;
          /** The handler's reading of a review wait's link; the store arms its approved trigger. */
          reviewTarget?: ReviewTarget;
          /** Pair a spotted item with the task or handoff it was seen in (replaces an earlier pairing). */
          during?: string;
          ifRev?: number;
      }
    | {
          verb: "move";
          ref: string;
          parent?: string | null;
          before?: string;
          after?: string;
          /**
           * The parent the caller saw the item (and, without `parent`, its `before`/`after` neighbours) under; null
           * for the top level. A tree read before another client moved one of them is refused (MOVE_STALE), so a
           * reorder never lands under a parent the caller did not see.
           */
          ifParent?: string | null;
          /** Moves the item and its whole subtree to this project. */
          project?: string;
          ifRev?: number;
      }
    | { verb: "link" | "unlink"; ref: string; kind: LinkKind; to: string }
    | { verb: "accept"; refs: string[]; type?: ItemType; severity?: Severity; ifRev?: number }
    /** Takes back an accept that nothing followed: open becomes spotted again. */
    | { verb: "unaccept"; refs: string[]; ifRev?: number }
    | { verb: "drop"; refs: string[]; why: string; ifRev?: number }
    | { verb: "finish"; ref: string; proof: string; commits?: string[]; ifRev?: number }
    /** `note`: what the confirmer checked, kept on the move to done (w_fqri4tt1). */
    | { verb: "confirm"; refs: string[]; note?: string; ifRev?: number }
    | { verb: "log"; ref: string; result: LogResult; note?: string; measured?: string; hours?: number }
    | { verb: "comment"; ref: string; text: string; mentions?: string[] }
    /** `comment` is the comment's id (the seq of its change). */
    | { verb: "comment-edit"; ref: string; comment: string; text: string }
    | { verb: "comment-delete"; ref: string; comment: string }
    /** A new text for the proof of the item's newest finish. */
    | { verb: "proof-edit"; ref: string; text: string; ifRev?: number }
    | { verb: "point"; ref: string; pointer: Pointer }
    | { verb: "unpoint"; ref: string; kind: string; target: string }
    | { verb: "claim" | "release"; ref: string; ifRev?: number }
    | { verb: "add-member"; refs: string[]; to: string }
    | { verb: "reopen"; ref: string; why: string; ifRev?: number }
    | { verb: "delivered"; ref: string; key: string; receipt: DeliveryReceipt }
    /** `plan` goes to each task that has no value of its own (w_otrhv5dg). */
    | { verb: "handoff"; title: string; from: string[]; target?: string; body?: string; plan?: ItemPlan }
    /** A rename (`to`) or a delete (`null`) of one tag on these items, in any spelling: one edit per item. */
    | { verb: "retag"; refs: string[]; from: string; to: string | null }
    /** Arm a one-shot trigger; the kind's code normalized the target and checked the event before this. */
    | { verb: "trigger"; ref: string; def: Omit<TriggerDef, "id" | "addedTs">; ifRev?: number }
    | { verb: "untrigger"; ref: string; id: string; ifRev?: number }
    /** A trigger fired: one guarded write; a def that is gone writes nothing. */
    | { verb: "trigger-fired"; ref: string; trigger: string; event: string; text: string; url?: string }
    // Snooze (w_5ijkz4x5): a wait on "me" until a day, and the date trigger (read by the handler's kind) that ends it.
    | {
          verb: "snooze";
          ref: string;
          until: string;
          def: Pick<TriggerDef, "kind" | "target" | "on">;
          note?: string;
          ifRev?: number;
      }
    | { verb: "unsnooze"; ref: string; ifRev?: number }
    /** The time of the last reminder on each wait, one write for all; `to: null` takes the note back. */
    | { verb: "reminded"; marks: ReminderChange[]; gone?: string[] }
    // Outside blockers (w_v164gb6b): the handler's kind read the target and chose the events that clear it.
    | {
          verb: "block";
          ref: string;
          blocker: Pick<OutsideBlocker, "kind" | "target" | "label" | "note">;
          clears: Pick<TriggerDef, "on" | "arg">[];
          ifRev?: number;
      }
    /** `blocker` is the blocker's id, its target or its label. */
    | { verb: "unblock"; ref: string; blocker: string; ifRev?: number }
    /** A reminder of the triggers run (w_q6oyrv10): one guarded write; a key told already writes nothing. */
    | { verb: "remind"; ref: string; reminder: ReminderId; key: string; text: string }
    /** One page of an integration. Only the intake engine sends it: no door, role rule or agent reaches it. */
    | { verb: "take-in"; integration: string; entries: readonly IntakeEntry[] };

export type WorkVerb = WorkCommand["verb"];

export interface WriteEnv {
    actor: Actor;
    now: string;
    /** The project of a new item when the command names none: the folder name of the main checkout. */
    project: string;
    newId: () => ItemId;
    request?: string;
    stamp?: ContextStamp;
    /** The sessions whose live claims a spotted item may pair with: the caller's own, then its lead's. */
    lineage: string[];
    /**
     * True on a host without the old handoff log (a server): a handoff, its members, and their claims, ticks and text
     * are written into this store. Absent: the old log owns them while shadow mode lasts.
     */
    handoffsInStore?: boolean;
    /** A strong inferred handoff of the preflight context, used only when no claim names one. */
    inferred?: { during: string; evidence: string };
    /** The effective rules of the project (P3); the built-in defaults when absent. */
    rules?: ResolvedRules;
    rulesByProject?: ReadonlyMap<string, ResolvedRules>;
    /** Why this session does a write that a role rule refuses (`--override`), trimmed; absent when not given. */
    override?: string;
    /** The role rules the override passed in this write; `decide` sets it from the guard, `base` stamps it. */
    overrides?: ReadonlyMap<ItemId, readonly ContextStampFact[]>;
    /** The finishes the role rule refused with no override asked for; `decide` sets it from the guard. */
    waits?: ReadonlyMap<ItemId, OwnerWait>;
}

/** One role rule that an override passed: the item, the verb, the roles the rule needs and the roles the caller held. */
export interface OverrideUse {
    item: ItemId;
    verb: WriteVerb;
    needs: Role[];
    held: Role[];
    why: string;
}

/** A finish that the role rule refused while no override was asked for: the item waits for the owner as `fixed`. */
export interface OwnerWait {
    item: ItemId;
    needs: Role[];
    held: Role[];
}

export type Decision =
    | {
          ok: true;
          changes: NewChange[];
          /** Writes for the old handoff log; the caller runs them after the store's transaction commits. */
          legacy: LegacyAction[];
          /** The items the reply should show after the write. */
          items: ItemId[];
          diagnostics: Diagnostic[];
          next: NextAction[];
          noop?: boolean;
          /** What a `reminded` write found, read and kept inside its transaction. */
          reminded?: RemindedOutcome;
      }
    | { ok: false; diagnostics: Diagnostic[]; next: NextAction[] };

export interface RemindedOutcome {
    marks: ReminderMark[];
    /** Left alone: the note changed after the write that is taken back. */
    kept?: string[];
}

/** The transitions of the verbs (spec: "States"). */
const TRANSITIONS: Record<
    "accept" | "claim" | "release" | "finish" | "drop" | "reopen",
    Partial<Record<ItemState, ItemState>>
> = {
    accept: { spotted: "open" },
    claim: { open: "active", reopened: "active" },
    release: { active: "open" },
    finish: { open: "done", active: "done", reopened: "done", spotted: "done", fixed: "done" },
    drop: { spotted: "dropped", open: "dropped", active: "dropped", reopened: "dropped", fixed: "dropped" },
    reopen: { done: "reopened", dropped: "reopened", fixed: "reopened" },
};

function fail(code: string, message: string, field?: string): Decision {
    return { ok: false, diagnostics: [errorDiagnostic(code, message, field)], next: [] };
}

function notFound(ref: string): Decision {
    return {
        ok: false,
        diagnostics: [errorDiagnostic("NOT_FOUND", `No item ${ref}. Use an id (w_…, h_…) or <handoff>:<slot>.`)],
        next: [{ do: "find the item", call: { method: "list", params: {} } }],
    };
}

function base(
    env: WriteEnv,
    item: ItemId
): Pick<NewChange, "v" | "ts" | "item" | "actor" | "origin" | "request" | "stamp"> {
    const traced = env.overrides?.get(item) ?? [];
    const stamp = traced.length > 0 ? { facts: [...(env.stamp?.facts ?? []), ...traced] } : env.stamp;
    return {
        v: 1,
        ts: env.now,
        item,
        actor: env.actor,
        origin: { via: "local" },
        ...(env.request !== undefined ? { request: env.request } : {}),
        ...(stamp !== undefined ? { stamp } : {}),
    };
}

function overrideRuleText(use: OverrideUse): string {
    return `${use.verb} needs ${use.needs.join(" or ")}; the session was ${use.held.length > 0 ? use.held.join(", ") : "none of these"}`;
}

/** The stamp facts of the overrides this write used on one item: the reason once, then each rule it passed. */
function overrideFacts(uses: readonly OverrideUse[]): ReadonlyMap<ItemId, ContextStampFact[]> {
    const indexed = new Map<ItemId, ContextStampFact[]>();
    for (const use of uses) {
        let facts = indexed.get(use.item);
        if (!facts) {
            facts = [{ path: "role-override", value: use.why, method: "given", source: "--override" }];
            indexed.set(use.item, facts);
        }

        facts.push({ path: "role-override.rule", value: overrideRuleText(use), method: "read", source: "rules" });
    }

    return indexed;
}

/** The slots of the old log that hold an item: the one the ref named first, then the others. */
function slotsOf(view: StoreView, resolved: Resolved): Membership[] {
    const all = view.memberships(resolved.item.id);

    if (resolved.via === undefined) {
        return all;
    }

    const named = resolved.via;
    return [named, ...all.filter((m) => !(m.handoff === named.handoff && m.slot === named.slot))];
}

/** The slots whose writes go to the old handoff log: none on a host that keeps its handoffs in the store. */
function logSlots(view: StoreView, resolved: Resolved, env: WriteEnv): Membership[] {
    return env.handoffsInStore === true ? [] : slotsOf(view, resolved);
}

/** True when the old handoff log owns this item's text, claim and close: a handoff, on a host that has the log. */
function logOwns(env: WriteEnv, item: Item): boolean {
    return item.type === "handoff" && env.handoffsInStore !== true;
}

/** The member links that put items into a handoff kept in the store, in the slots after its last one ("t1", "t2", …). */
function memberLinks(env: WriteEnv, view: StoreView, handoff: ItemId, items: readonly ItemId[]): NewChange[] {
    const last = view
        .refsFrom(handoff)
        .filter((ref) => ref.kind === "member")
        .reduce((max, ref) => {
            const n = Number.parseInt(ref.slot?.replace(/^\D+/, "") ?? "", 10);
            return Number.isFinite(n) && n > max ? n : max;
        }, 0);

    return items.map((item, index) => ({
        ...base(env, handoff),
        kind: "linked",
        payload: { kind: "member", to: item, slot: `t${last + index + 1}` },
    }));
}

function move(
    env: WriteEnv,
    item: Item,
    to: ItemState,
    extra: { why?: string; note?: string; proof?: { text: string; commits?: string[] } } = {}
): NewChange {
    return { ...base(env, item.id), kind: "moved", payload: { from: item.state, to, ...extra } };
}

function cleanFields<T extends ItemFields | ItemFieldsPatch>(fields: T): T {
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) {
            continue;
        }

        if (typeof value === "string" && value.trim().length === 0) {
            continue;
        }

        out[key] = value;
    }

    return out as T;
}

/** The handoff a spotted item belongs to: --during, else the one live claim of the caller or its lead. */
function pairSpot(
    view: StoreView,
    env: WriteEnv,
    during: string | undefined
): { to: ItemId | null; diagnostics: Diagnostic[]; next: NextAction[] } {
    if (during !== undefined) {
        const resolved = view.resolve(during);

        if (resolved === null) {
            return {
                to: null,
                diagnostics: [errorDiagnostic("NOT_FOUND", `No item ${during} for --during.`, "during")],
                next: [],
            };
        }

        return { to: resolved.item.id, diagnostics: [], next: [] };
    }

    // The claims are stored under their keys (claimKeyOf): an actor of a person keys its lineage with its person.
    for (const session of roleAskOf(env.actor, env.lineage).lineage) {
        const live = view
            .claims({ sessionIds: [session], active: true })
            .map((claim) => view.item(claim.item))
            .filter((item): item is Item => item !== null && isOpenState(item.state));
        const unique = [...new Map(live.map((item) => [item.id, item])).values()];

        if (unique.length === 1) {
            return { to: unique[0].id, diagnostics: [], next: [] };
        }

        if (unique.length > 1) {
            return {
                to: null,
                diagnostics: [
                    warningDiagnostic(
                        "CONTEXT_AMBIGUOUS",
                        `The caller holds ${unique.length} live claims (${unique.map((i) => i.id).join(", ")}); the item stays in the inbox.`,
                        "during"
                    ),
                ],
                next: unique.map((item) => ({
                    do: `pair it with ${item.id} (${item.title})`,
                    call: { method: "edit", params: { during: item.id } },
                })),
            };
        }
    }

    if (env.inferred !== undefined) {
        const resolved = view.resolve(env.inferred.during);

        if (resolved !== null) {
            return {
                to: resolved.item.id,
                diagnostics: [
                    warningDiagnostic(
                        "CONTEXT_INFERRED",
                        `Paired with ${resolved.item.id} by inference: ${env.inferred.evidence}. Pass --during <ref> when that is wrong.`,
                        "during"
                    ),
                ],
                next: [{ do: "pair it with another task", call: { method: "edit", params: { during: "<ref>" } } }],
            };
        }
    }

    return {
        to: null,
        diagnostics: [
            warningDiagnostic(
                "CONTEXT_MISSING",
                "No live claim of this session or its lead was found; the item stays in the project inbox. Pass --during <ref> to pair it.",
                "during"
            ),
        ],
        next: [{ do: "pair it with the task you worked on", call: { method: "spot", params: { during: "<ref>" } } }],
    };
}

const FLAG_OF: Partial<Record<RuleField, string>> = {
    userSees: "--user-sees",
    existedBefore: "--existed-before",
    waitingFor: "--waiting-for",
    closeCheck: "--close-check",
};

/** A text param: absent stays absent, null or blank clears, anything else is kept as given. */
function textPart(given: string | null | undefined, current: string | undefined): string | undefined {
    if (given === undefined) {
        return current;
    }

    return given === null || given.trim().length === 0 ? undefined : given;
}

/**
 * The wait an add or an edit leaves: `undefined` keeps the item's own, `null` clears it. `since` moves when the
 * wait starts or its who or what changes; a new note or link keeps it.
 */
function nextWait(
    current: WaitingFor | undefined,
    patch: WaitPatch | null | undefined,
    now: string
): { value: WaitingFor | null | undefined } | { refused: Decision } {
    if (patch === undefined) {
        return { value: undefined };
    }

    if (patch === null) {
        return { value: current === undefined ? undefined : null };
    }

    const typed = patch.who?.trim();
    const who = typed !== undefined && typed.length > 0 ? typed : current?.who;

    if (who === undefined) {
        return {
            refused: fail(
                "WAIT_NEEDS_WHO",
                "--waiting-what, --waiting-note and --waiting-link need --waiting-for <who> on an item that waits for nobody.",
                "waitingFor"
            ),
        };
    }

    const what: WaitKind = patch.what === null ? "answer" : (patch.what ?? current?.what ?? "answer");
    const note = textPart(patch.note, current?.note);
    const link = textPart(patch.link, current?.link);
    const moved = current === undefined || who !== current.who || what !== current.what;
    const value: WaitingFor = {
        who,
        what,
        ...(note !== undefined ? { note } : {}),
        ...(link !== undefined ? { link } : {}),
        since: moved ? now : current.since,
        // Snooze (w_5ijkz4x5): a new note keeps the snooze; a new who or what ends it.
        ...(!moved && current.until !== undefined ? { until: current.until } : {}),
        ...(!moved && current.remindedAt !== undefined ? { remindedAt: current.remindedAt } : {}),
    };
    const same = current !== undefined && !moved && value.note === current.note && value.link === current.link;
    return { value: same ? undefined : value };
}

function sameDefs(a: readonly TriggerDef[], b: readonly TriggerDef[]): boolean {
    return a.length === b.length && a.every((def, index) => def.id === b[index].id);
}

/** The approved trigger a review wait arms (P3 decision 8); `rev` is the item's revision once it holds the def. */
function reviewTrigger(wait: WaitingFor, target: ReviewTarget | undefined, rev: number, now: string): TriggerDef[] {
    if (wait.what !== "review" || wait.link === undefined || target === undefined) {
        return [];
    }

    return [
        {
            id: `r${rev}`,
            kind: target.kind,
            target: target.target,
            on: "approved",
            effect: "ready",
            fromWait: true,
            addedTs: now,
        },
    ];
}

/** The close check an add or an edit leaves: `undefined` keeps the item's own, `null` clears it. */
function nextCloseCheck(
    current: CloseCheck | undefined,
    patch: CloseCheckPatch | null | undefined
): { value: CloseCheck | null | undefined } | { refused: Decision } {
    if (patch === undefined) {
        return { value: undefined };
    }

    if (patch === null) {
        return { value: current === undefined ? undefined : null };
    }

    const typed = patch.text?.trim();
    const text = typed !== undefined && typed.length > 0 ? patch.text : current?.text;
    const command = textPart(patch.command, current?.command);

    if (text === undefined) {
        return command === undefined
            ? { value: undefined }
            : {
                  refused: fail(
                      "CLOSE_CHECK_NEEDS_TEXT",
                      "--close-check-command needs --close-check <text>: the text is what a person reads.",
                      "closeCheck"
                  ),
              };
    }

    const value: CloseCheck = { text, ...(command !== undefined ? { command } : {}) };
    const same = current !== undefined && value.text === current.text && value.command === current.command;
    return { value: same ? undefined : value };
}

function flagOf(field: RuleField): string {
    return FLAG_OF[field] ?? `--${field}`;
}

function rulesFor(env: WriteEnv, project: string): ResolvedRules {
    return (
        env.rulesByProject?.get(project) ??
        (project === env.project || env.rulesByProject === undefined ? env.rules : undefined) ??
        DEFAULT_RULES
    );
}

/** Checks the field rules of the project: a missing required field refuses; a missing recommended field warns. */
function checkFields({
    rules,
    type,
    values,
    recommendFor,
}: {
    rules: ResolvedRules;
    type: ItemType;
    values: Partial<Record<RuleField, unknown>>;
    /** The item a missing recommended field is said for; without it only the required fields are checked. */
    recommendFor?: ItemId;
}): { errors: Diagnostic[]; warnings: Diagnostic[]; next: NextAction[] } {
    const errors: Diagnostic[] = [];
    const warnings: Diagnostic[] = [];
    const next: NextAction[] = [];

    for (const field of RULE_FIELDS) {
        const value = values[field];

        if (value !== undefined && !(typeof value === "string" && value.trim().length === 0)) {
            continue;
        }

        const rule = rules.field(type, field).value;
        const measure = rule.measure ? `: ${rule.measure}` : "";

        if (rule.level === "required") {
            errors.push(
                errorDiagnostic("FIELD_REQUIRED", `${flagOf(field)} is required for a ${type}${measure}.`, field)
            );
        } else if (rule.level === "recommended" && recommendFor !== undefined) {
            warnings.push(warningDiagnostic("FIELD_RECOMMENDED", `${flagOf(field)} is recommended${measure}.`, field));
            next.push({
                do: `add ${flagOf(field)}`,
                call: { method: "edit", params: { ref: recommendFor, [field]: "<text>" } },
            });
        }
    }

    return { errors, warnings, next };
}

function fieldValues(
    base: { title?: string; body?: string; acceptance?: string; severity?: string; for?: string },
    fields: ItemFields
): Partial<Record<RuleField, unknown>> {
    return { ...fields, ...base };
}

function decideSpot(cmd: Extract<WorkCommand, { verb: "spot" }>, view: StoreView, env: WriteEnv): Decision {
    const title = cmd.title.trim();

    if (title.length === 0) {
        return fail("FIELD_REQUIRED", "A title is required.", "title");
    }

    const id = env.newId();
    const fields = cleanFields(plainFields(cmd.fields));
    const rules = rulesFor(env, cmd.project ?? env.project);
    const route = rules.routeSpotted({
        type: cmd.type,
        ...(cmd.severity !== undefined ? { severity: cmd.severity } : {}),
        ...(fields.existedBefore !== undefined ? { existedBefore: fields.existedBefore } : {}),
        ...(fields.production !== undefined ? { production: fields.production } : {}),
    });
    const payload: CreatedPayload = {
        type: cmd.type,
        state: route.accept === true ? "open" : "spotted",
        project: cmd.project ?? env.project,
        title,
        tags: [],
        fields,
        ...(cmd.severity !== undefined ? { severity: cmd.severity } : {}),
    };
    const changes: NewChange[] = [{ ...base(env, id), kind: "created", payload }];
    const pairing = pairSpot(view, env, cmd.during);

    if (pairing.diagnostics.some((d) => d.severity === "error")) {
        return { ok: false, diagnostics: pairing.diagnostics, next: pairing.next };
    }

    if (pairing.to !== null) {
        changes.push({ ...base(env, id), kind: "linked", payload: { kind: "spotted-in", to: pairing.to } });
    }

    // A routing rule may place the item: "current" is the item it was spotted in, another value names a parent.
    const under =
        route.under === "current"
            ? pairing.to
            : route.under !== undefined && route.under !== "inbox"
              ? (view.resolve(route.under)?.item.id ?? null)
              : null;

    if (under !== null) {
        changes.push({ ...base(env, id), kind: "linked", payload: { kind: "parent", to: under } });
    }

    const diagnostics: Diagnostic[] = [...pairing.diagnostics];
    const next: NextAction[] = pairing.next.map((n) =>
        n.call ? { ...n, call: { method: "edit", params: { ...n.call.params, ref: id } } } : n
    );

    const checked = checkFields({
        rules,
        type: cmd.type,
        values: fieldValues({ title, ...(cmd.severity !== undefined ? { severity: cmd.severity } : {}) }, fields),
        recommendFor: id,
    });

    if (checked.errors.length > 0) {
        return { ok: false, diagnostics: checked.errors, next: [] };
    }

    diagnostics.push(...checked.warnings);
    next.push(...checked.next);

    // An agent's finish of a type it may not close waits for the owner, so say it when the agent files one.
    if (env.actor.kind === "agent" && !allows(rules.mayWrite(cmd.type, "finish").value, ["poster", "worker"])) {
        diagnostics.push(
            warningDiagnostic(
                "OWNER_CLOSES",
                `Only the owner (or a lead) closes items of type ${cmd.type}: when an agent finishes ${id}, it waits for the owner's confirm. Use bug, task or cleanup for work an agent will do.`
            )
        );
    }

    return { ok: true, changes, legacy: [], items: [id], diagnostics, next };
}

function decideAdd(cmd: Extract<WorkCommand, { verb: "add" }>, view: StoreView, env: WriteEnv): Decision {
    const title = cmd.title.trim();

    if (title.length === 0) {
        return fail("FIELD_REQUIRED", "A title is required.", "title");
    }

    const wait = nextWait(undefined, cmd.wait, env.now);

    if ("refused" in wait) {
        return wait.refused;
    }

    const closeCheck = nextCloseCheck(undefined, cmd.closeCheck);

    if ("refused" in closeCheck) {
        return closeCheck.refused;
    }

    // A handoff kept in the store has the handoff prefix, so a slot reference ("h_x:t1") names its members.
    const id =
        env.handoffsInStore === true && cmd.type === "handoff" ? asItemId(`h_${env.newId().slice(2)}`) : env.newId();
    const payload: CreatedPayload = {
        type: cmd.type,
        state: "open",
        project: cmd.project ?? env.project,
        title,
        tags: tagsForState(cmd.tags ?? [], "open"),
        fields: cleanFields({
            ...plainFields(cmd.fields),
            ...(wait.value ? { waitingFor: wait.value } : {}),
            ...(closeCheck.value ? { closeCheck: closeCheck.value } : {}),
            ...(wait.value && reviewTrigger(wait.value, cmd.reviewTarget, 1, env.now).length > 0
                ? { triggers: reviewTrigger(wait.value, cmd.reviewTarget, 1, env.now) }
                : {}),
        }),
        ...(cmd.severity !== undefined ? { severity: cmd.severity } : {}),
        ...(cmd.body !== undefined ? { body: cmd.body } : {}),
        ...(cmd.acceptance !== undefined ? { acceptance: cmd.acceptance } : {}),
        ...(cmd.for !== undefined ? { for: cmd.for } : {}),
    };
    const checked = checkFields({
        rules: rulesFor(env, cmd.project ?? env.project),
        type: cmd.type,
        values: fieldValues(
            {
                title,
                ...(cmd.body !== undefined ? { body: cmd.body } : {}),
                ...(cmd.acceptance !== undefined ? { acceptance: cmd.acceptance } : {}),
                ...(cmd.for !== undefined ? { for: cmd.for } : {}),
                ...(cmd.severity !== undefined ? { severity: cmd.severity } : {}),
            },
            payload.fields
        ),
    });

    if (checked.errors.length > 0) {
        return { ok: false, diagnostics: checked.errors, next: [] };
    }

    const changes: NewChange[] = [{ ...base(env, id), kind: "created", payload }];
    const legacy: LegacyAction[] = [];

    if (cmd.parent !== undefined) {
        const parent = view.resolve(cmd.parent);

        if (parent === null) {
            return notFound(cmd.parent);
        }

        changes.push({ ...base(env, id), kind: "linked", payload: { kind: "parent", to: parent.item.id } });
    }

    if (cmd.under !== undefined) {
        const handoff = view.resolve(cmd.under);

        if (handoff === null) {
            return notFound(cmd.under);
        }

        if (handoff.item.type !== "handoff") {
            return fail("NOT_A_HANDOFF", `${cmd.under} is a ${handoff.item.type}, not a handoff.`, "under");
        }

        if (!isOpenState(handoff.item.state)) {
            return fail(
                "BAD_TRANSITION",
                `${handoff.item.id} is ${handoff.item.state}; reopen it before it takes more tasks.`,
                "under"
            );
        }

        if (env.handoffsInStore === true) {
            changes.push(...memberLinks(env, view, handoff.item.id, [id]));
            return { ok: true, changes, legacy, items: [id], diagnostics: [], next: [] };
        }

        // The old log holds a handoff's tasks while shadow mode lasts; its event carries the item id, so the hook
        // adds the member reference and never makes a second item.
        legacy.push({
            action: "add_tasks",
            handoff: handoff.item.id,
            tasks: [{ text: title, ...(cmd.acceptance ? { acceptanceCriteria: cmd.acceptance } : {}), item: id }],
        });
    }

    return { ok: true, changes, legacy, items: [id], diagnostics: [], next: [] };
}

/** A type change checks the new type's required fields against the item as it will be after this command. */
function typeChangeErrors(env: WriteEnv, item: Item, set: ItemPatch, title: string | undefined): Diagnostic[] | null {
    if (set.type === undefined) {
        return null;
    }

    const severity = set.severity ?? item.severity;
    const owner = set.for ?? item.for;
    // The text as it will be after this write: one edit may supply or clear what the new type needs.
    const body = set.body === undefined ? item.body : set.body;
    const acceptance = set.acceptance === undefined ? item.acceptance : set.acceptance;
    const checked = checkFields({
        rules: rulesFor(env, item.project),
        type: set.type,
        values: fieldValues(
            {
                title: title ?? item.title,
                ...(body !== undefined && body !== null ? { body } : {}),
                ...(acceptance !== undefined && acceptance !== null ? { acceptance } : {}),
                ...(severity !== undefined ? { severity } : {}),
                ...(owner !== undefined ? { for: owner } : {}),
            },
            mergeFields(item.fields, set.fields)
        ),
    });

    return checked.errors.length > 0 ? checked.errors : null;
}

function decideEdit(cmd: Extract<WorkCommand, { verb: "edit" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const set: ItemPatch = {};
    const changes: NewChange[] = [];
    const legacy: LegacyAction[] = [];
    const slots = logSlots(view, resolved, env);

    if (cmd.type !== undefined && cmd.type !== item.type) {
        if (item.type === "handoff" || cmd.type === "handoff") {
            return fail("TYPE_LOCKED", "A handoff stays a handoff; make a new item instead.", "type");
        }

        set.type = cmd.type;
    }

    if (cmd.severity !== undefined && (cmd.severity ?? undefined) !== item.severity) {
        set.severity = cmd.severity;
    }

    if (cmd.for !== undefined && cmd.for !== item.for) {
        set.for = cmd.for;
    }

    const wait = nextWait(item.fields.waitingFor, cmd.wait, env.now);

    if ("refused" in wait) {
        return wait.refused;
    }

    const closeCheck = nextCloseCheck(item.fields.closeCheck, cmd.closeCheck);

    if ("refused" in closeCheck) {
        return closeCheck.refused;
    }

    // Clearing or replacing a wait takes the triggers it made; a review wait with a known link arms a new one.
    const before = item.fields.waitingFor;
    const replaced =
        wait.value === null ||
        (wait.value !== undefined &&
            (before === undefined ||
                wait.value.who !== before.who ||
                wait.value.what !== before.what ||
                wait.value.link !== before.link));
    const held = item.fields.triggers ?? [];
    const triggers = replaced
        ? [
              ...held.filter((def) => def.fromWait !== true),
              ...(wait.value ? reviewTrigger(wait.value, cmd.reviewTarget, item.rev + 1, env.now) : []),
          ]
        : held;
    const fields = cleanFields({
        ...plainFields(cmd.fields),
        ...(wait.value !== undefined ? { waitingFor: wait.value } : {}),
        ...(closeCheck.value !== undefined ? { closeCheck: closeCheck.value } : {}),
        ...(sameDefs(triggers, held) ? {} : { triggers: triggers.length > 0 ? triggers : null }),
    });

    if (Object.keys(fields).length > 0) {
        set.fields = fields;
    }

    if (cmd.title !== undefined && cmd.title.trim() !== item.title) {
        if (slots.length > 0) {
            // The old log is the writer of a handoff task's text until the switch.
            for (const slot of slots) {
                legacy.push({
                    action: "modify_task",
                    handoff: slot.handoff,
                    taskId: slot.slot,
                    text: cmd.title.trim(),
                });
            }
        } else if (logOwns(env, item)) {
            return fail(
                "LEGACY_OWNED",
                "The title of a handoff changes through handoff_action modify_handoff until the switch (P6).",
                "title"
            );
        } else {
            set.title = cmd.title.trim();
        }
    }

    for (const key of ["body", "acceptance"] as const) {
        const given = cmd[key];

        if (given === undefined) {
            continue;
        }

        const next = given === null || given.trim() === "" ? null : given;

        if ((next ?? undefined) === item[key]) {
            continue;
        }

        if (logOwns(env, item)) {
            return fail(
                "LEGACY_OWNED",
                "The text of a handoff changes through handoff_action modify_handoff until the switch (P6).",
                key
            );
        }

        set[key] = next;
    }

    const notes: Diagnostic[] = [];

    if (cmd.tags !== undefined) {
        const typed = [...new Set(cmd.tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0))];
        // A tag that a state gives is the store's: it stays while the item is in that state and is never typed.
        const tags = tagsForState(typed, item.state);
        const stray = typed.filter((tag) => isDerivedTag(tag) && !tags.includes(tag));

        if (stray.length > 0) {
            notes.push(
                infoDiagnostic(
                    "TAG_DERIVED",
                    `The store sets ${stray.join(", ")} from the state, and ${item.id} is ${item.state}; it was left out.`
                )
            );
        }

        if (tags.length !== item.tags.length || tags.some((tag, i) => tag !== item.tags[i])) {
            set.tags = tags;
        }
    }

    const typeErrors = typeChangeErrors(env, item, set, cmd.title?.trim() || undefined);

    if (typeErrors) {
        return { ok: false, diagnostics: typeErrors, next: [] };
    }

    if (Object.keys(set).length > 0) {
        changes.push({ ...base(env, item.id), kind: "edited", payload: { set } });
    }

    if (cmd.parent !== undefined) {
        const placed = placeUnder(view, env, item, cmd.parent);

        if ("refused" in placed) {
            return placed.refused;
        }

        changes.push(...placed.changes);
    }

    if (cmd.during !== undefined) {
        const during = view.resolve(cmd.during);

        if (during === null) {
            return notFound(cmd.during);
        }

        const current = view.refsFrom(item.id).filter((ref) => ref.kind === "spotted-in");

        if (!current.some((ref) => ref.to === during.item.id)) {
            for (const ref of current) {
                changes.push({ ...base(env, item.id), kind: "unlinked", payload: { kind: "spotted-in", to: ref.to } });
            }

            changes.push({
                ...base(env, item.id),
                kind: "linked",
                payload: { kind: "spotted-in", to: during.item.id },
            });
        }
    }

    const noop = changes.length === 0 && legacy.length === 0;
    return { ok: true, changes, legacy, items: [item.id], diagnostics: notes, next: [], ...(noop ? { noop } : {}) };
}

/** The changes that put an item under a parent, or take it out (`null`). A cycle through a parent or a handoff is refused. */
/**
 * The first of `targets` met on the walk up from `start` (itself included), through parents and through the handoffs
 * that hold a node; null when the walk meets none. A new parent or a new handoff member found here would make a cycle.
 */
function firstAbove(view: StoreView, start: ItemId, targets: ReadonlySet<ItemId>): ItemId | null {
    const queue: ItemId[] = [start];
    const seen = new Set<string>();

    for (let cursor = queue.pop(); cursor !== undefined; cursor = queue.pop()) {
        if (targets.has(cursor)) {
            return cursor;
        }

        if (seen.has(cursor)) {
            continue;
        }

        seen.add(cursor);
        const above = view.parentOf(cursor);

        if (above !== null) {
            queue.push(above);
        }

        for (const membership of view.memberships(cursor)) {
            queue.push(membership.handoff);
        }
    }

    return null;
}

function placeUnder(
    view: StoreView,
    env: WriteEnv,
    item: Item,
    parentRef: string | null
): { changes: NewChange[] } | { refused: Decision } {
    const current = view.parentOf(item.id);

    if (parentRef === null) {
        return {
            changes:
                current === null
                    ? []
                    : [{ ...base(env, item.id), kind: "unlinked", payload: { kind: "parent", to: current } }],
        };
    }

    const parent = view.resolve(parentRef);

    if (parent === null) {
        return { refused: notFound(parentRef) };
    }

    if (parent.item.id === item.id) {
        return { refused: fail("PARENT_CYCLE", "An item cannot be its own parent.", "parent") };
    }

    if (firstAbove(view, parent.item.id, new Set([item.id])) !== null) {
        return {
            refused: fail("PARENT_CYCLE", `${parent.item.id} is under ${item.id}; that would make a cycle.`, "parent"),
        };
    }

    if (current === parent.item.id) {
        return { changes: [] };
    }

    const changes: NewChange[] = [];

    if (current !== null) {
        changes.push({ ...base(env, item.id), kind: "unlinked", payload: { kind: "parent", to: current } });
    }

    changes.push({ ...base(env, item.id), kind: "linked", payload: { kind: "parent", to: parent.item.id } });
    return { changes };
}

/** How many items on each side of a crowded spot get a new key; the next reach is tried while the keys stay long. */
const SPREAD_REACH = [64, 512, 4096];

/**
 * The keys at a spot grew long, because many moves went to it. The items around the spot and the moved one get new
 * keys, spread between the first key on each side that stays.
 */
function spreadAround(
    view: StoreView,
    env: WriteEnv,
    item: Item,
    bounds: { low: string | undefined; high: string | undefined }
): NewChange[] {
    let placed: { id: ItemId; from: string | undefined; rank: string }[] = [];

    for (const reach of SPREAD_REACH) {
        const side = (from: string | undefined, where: "below" | "above") =>
            from === undefined ? [] : view.ranksFrom(from, where, reach + 2).filter((row) => row.id !== item.id);
        const below = side(bounds.low, "below");
        const above = side(bounds.high, "above");
        const row: { id: ItemId; rank: string | undefined }[] = [
            ...below.slice(0, reach).reverse(),
            { id: item.id, rank: item.rank },
            ...above.slice(0, reach),
        ];
        const keys = ranksBetween(below[reach]?.rank, above[reach]?.rank, row.length);
        placed = row.map((entry, index) => ({ id: entry.id, from: entry.rank, rank: keys[index] }));

        if (keys.every((key) => key.length <= RANK_ROOMY)) {
            break;
        }
    }

    return placed
        .filter((entry) => entry.from !== entry.rank)
        .map((entry) => ({ ...base(env, entry.id), kind: "ranked", payload: { rank: entry.rank } }));
}

/** The item and every item below it through parent references, the item first. */
export function subtreeOf(view: StoreView, id: ItemId): ItemId[] {
    const out: ItemId[] = [];
    const seen = new Set<string>();
    const queue: ItemId[] = [id];

    for (let cursor = queue.shift(); cursor !== undefined; cursor = queue.shift()) {
        if (seen.has(cursor)) {
            continue;
        }

        seen.add(cursor);
        out.push(cursor);

        for (const ref of view.refsTo(cursor)) {
            if (ref.kind === "parent") {
                queue.push(ref.from);
            }
        }
    }

    return out;
}

/**
 * Re-parents an item and gives it a place in the one manual order. `after` and `before` name the items it sits
 * between; with one of them the other bound is that item's nearest neighbour in the whole order.
 */
function decideMove(cmd: Extract<WorkCommand, { verb: "move" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const changes: NewChange[] = [];
    const stale = staleMove({ cmd, view, id: item.id });

    if (stale !== null) {
        return stale;
    }

    if (cmd.project !== undefined && cmd.project.trim() !== item.project) {
        if (item.type === "handoff" || slotsOf(view, resolved).length > 0) {
            return fail("LEGACY_OWNED", "An item held in a handoff moves with its handoff, not alone.", "project");
        }

        const project = cmd.project.trim();
        const parent = view.parentOf(item.id);
        const parentProject = parent === null ? null : view.item(parent)?.project;

        // The moved top leaves a parent of the old project, unless the same move names a new parent.
        if (cmd.parent === undefined && parent !== null && parentProject !== project) {
            changes.push({ ...base(env, item.id), kind: "unlinked", payload: { kind: "parent", to: parent } });
        }

        for (const id of subtreeOf(view, item.id)) {
            if (view.item(id)?.project !== project) {
                changes.push({ ...base(env, id), kind: "edited", payload: { set: { project } } });
            }
        }
    }

    if (cmd.parent !== undefined) {
        const placed = placeUnder(view, env, item, cmd.parent);

        if ("refused" in placed) {
            return placed.refused;
        }

        changes.push(...placed.changes);
    }

    if (cmd.after !== undefined || cmd.before !== undefined) {
        let last = view.lastRank() ?? undefined;
        // A row an older build made has no rank; it gets the next key at the end, alone.
        const rankOf = (neighbour: Item): string => {
            if (neighbour.rank !== undefined) {
                return neighbour.rank;
            }

            last = rankBetween(last, undefined);
            changes.push({ ...base(env, neighbour.id), kind: "ranked", payload: { rank: last } });
            return last;
        };
        let low: string | undefined;
        let high: string | undefined;

        // Checked before any rank is handed out: an unranked row named twice would get two keys and pass the order test.
        const lower = cmd.after === undefined ? null : view.resolve(cmd.after);
        const upper = cmd.before === undefined ? null : view.resolve(cmd.before);

        if (lower !== null && lower.item.id === upper?.item.id) {
            return fail("MOVE_ORDER", `${cmd.after} and ${cmd.before} name one item.`, "before");
        }

        for (const [side, ref] of [
            ["after", cmd.after],
            ["before", cmd.before],
        ] as const) {
            if (ref === undefined) {
                continue;
            }

            const neighbour = view.resolve(ref);

            if (neighbour === null) {
                return notFound(ref);
            }

            if (neighbour.item.id === item.id) {
                return fail("MOVE_SELF", "An item cannot sit next to itself.", side);
            }

            if (side === "after") {
                low = rankOf(neighbour.item);
            } else {
                high = rankOf(neighbour.item);
            }
        }

        if (low !== undefined && high !== undefined && low >= high) {
            return fail("MOVE_ORDER", `${cmd.after} does not sit before ${cmd.before} in the order.`, "before");
        }

        const between =
            low !== undefined && high !== undefined && item.rank !== undefined && item.rank > low && item.rank < high;

        if (low === undefined && high !== undefined) {
            low = view.rankNear(high, "below") ?? undefined;
        } else if (high === undefined && low !== undefined) {
            high = view.rankNear(low, "above") ?? undefined;
        } else if (low !== undefined && high !== undefined && !between) {
            // Other items may sit between the two bounds: the new rank goes in the first free gap after `after`.
            const next = view.rankNear(low, "above");
            high = next !== null && next < high ? next : high;
        }

        // Its own rank as the found neighbour means it already sits there.
        const inPlace = between || (item.rank !== undefined && (item.rank === low || item.rank === high));

        if (!inPlace) {
            const rank = rankBetween(low, high);

            if (rank.length > RANK_CROWDED) {
                changes.push(...spreadAround(view, env, item, { low, high }));
            } else {
                changes.push({ ...base(env, item.id), kind: "ranked", payload: { rank } });
            }
        }
    }

    const noop = changes.length === 0;
    return { ok: true, changes, legacy: [], items: [item.id], diagnostics: [], next: [], ...(noop ? { noop } : {}) };
}

/** The refusal of a move whose rows no longer sit under the parent the caller saw (`ifParent`), else null. */
function staleMove({
    cmd,
    view,
    id,
}: {
    cmd: Extract<WorkCommand, { verb: "move" }>;
    view: StoreView;
    /** The moved item, already resolved from `cmd.ref`. */
    id: ItemId;
}): Decision | null {
    if (cmd.ifParent === undefined) {
        return null;
    }

    let expected: ItemId | null = null;

    if (cmd.ifParent !== null) {
        const parent = view.resolve(cmd.ifParent);

        if (parent === null) {
            return notFound(cmd.ifParent);
        }

        expected = parent.item.id;
    }

    const neighbours = cmd.parent === undefined ? [cmd.after, cmd.before] : [];
    const rows = [id, ...neighbours.flatMap((ref) => (ref === undefined ? [] : [view.resolve(ref)?.item.id ?? ref]))];
    const moved = rows.find((row) => view.parentOf(row) !== expected);

    if (moved === undefined) {
        return null;
    }

    return fail(
        "MOVE_STALE",
        `${moved} no longer sits under ${cmd.ifParent ?? "the top level"}; read the tree again before you move it.`,
        "ifParent"
    );
}

function decideLink(cmd: Extract<WorkCommand, { verb: "link" | "unlink" }>, view: StoreView, env: WriteEnv): Decision {
    const from = view.resolve(cmd.ref);

    if (from === null) {
        return notFound(cmd.ref);
    }

    const to = view.resolve(cmd.to);

    if (to === null) {
        return notFound(cmd.to);
    }

    if (from.item.id === to.item.id) {
        return fail("SELF_LINK", "An item cannot point at itself.");
    }

    const exists = view.refsFrom(from.item.id).some((ref) => ref.kind === cmd.kind && ref.to === to.item.id);

    if (cmd.verb === "link" ? exists : !exists) {
        return { ok: true, changes: [], legacy: [], items: [from.item.id], diagnostics: [], next: [], noop: true };
    }

    return {
        ok: true,
        changes: [
            {
                ...base(env, from.item.id),
                kind: cmd.verb === "link" ? "linked" : "unlinked",
                payload: { kind: cmd.kind, to: to.item.id },
            },
        ],
        legacy: [],
        items: [from.item.id],
        diagnostics: [],
        next: [],
    };
}

/**
 * Takes an accept back (W3-40): an open item whose last state step was the accept from spotted becomes spotted again.
 * A claim, a release or another move after the accept refuses it, so an undo never rewinds work that started since.
 */
function decideUnaccept(cmd: Extract<WorkCommand, { verb: "unaccept" }>, view: StoreView, env: WriteEnv): Decision {
    const changes: NewChange[] = [];
    const items: ItemId[] = [];
    const diagnostics: Diagnostic[] = [];

    for (const ref of cmd.refs) {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return notFound(ref);
        }

        const item = resolved.item;
        items.push(item.id);

        if (item.state === "spotted") {
            diagnostics.push(infoDiagnostic("NOOP", `${item.id} is spotted already.`));
            continue;
        }

        const steps = view
            .changes(item.id)
            .filter((change) => change.kind === "moved" || change.kind === "claimed" || change.kind === "released");
        const last = steps[steps.length - 1];
        const step = last?.kind === "moved" ? (last.payload as MovedPayload) : undefined;

        if (item.state !== "open" || step?.from !== "spotted" || step.to !== "open") {
            return fail(
                "UNACCEPT_REFUSED",
                `${item.id} is ${item.state} and its last step was not the accept; unaccept takes back only an accept that nothing followed. Drop it with a reason instead.`,
                "refs"
            );
        }

        changes.push(move(env, item, "spotted"));
    }

    return { ok: true, changes, legacy: [], items, diagnostics, next: [] };
}

function decideAccept(cmd: Extract<WorkCommand, { verb: "accept" }>, view: StoreView, env: WriteEnv): Decision {
    const changes: NewChange[] = [];
    const items: ItemId[] = [];
    const diagnostics: Diagnostic[] = [];

    for (const ref of cmd.refs) {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return notFound(ref);
        }

        const item = resolved.item;
        items.push(item.id);
        const to = TRANSITIONS.accept[item.state];

        if (to === undefined) {
            diagnostics.push(
                infoDiagnostic("NOOP", `${item.id} is ${item.state}; accept changes only a spotted item.`)
            );
            continue;
        }

        const set: ItemPatch = {};

        if (cmd.type !== undefined && cmd.type !== item.type) {
            if (item.type === "handoff" || cmd.type === "handoff") {
                return fail("TYPE_LOCKED", "A handoff stays a handoff; make a new item instead.", "type");
            }

            set.type = cmd.type;
        }

        if (cmd.severity !== undefined && cmd.severity !== item.severity) {
            set.severity = cmd.severity;
        }

        const typeErrors = typeChangeErrors(env, item, set, undefined);

        if (typeErrors) {
            return { ok: false, diagnostics: typeErrors, next: [] };
        }

        if (Object.keys(set).length > 0) {
            changes.push({ ...base(env, item.id), kind: "edited", payload: { set } });
        }

        changes.push(move(env, item, to));
    }

    return {
        ok: true,
        changes,
        legacy: [],
        items,
        diagnostics,
        next: [],
        ...(changes.length === 0 ? { noop: true } : {}),
    };
}

function decideDrop(cmd: Extract<WorkCommand, { verb: "drop" }>, view: StoreView, env: WriteEnv): Decision {
    if (cmd.why.trim().length === 0) {
        return fail("FIELD_REQUIRED", "--why is required: say why nobody will do it.", "why");
    }

    const changes: NewChange[] = [];
    const legacy: LegacyAction[] = [];
    const items: ItemId[] = [];
    const diagnostics: Diagnostic[] = [];

    for (const ref of cmd.refs) {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return notFound(ref);
        }

        const item = resolved.item;
        items.push(item.id);
        const to = TRANSITIONS.drop[item.state];

        if (to === undefined) {
            diagnostics.push(infoDiagnostic("NOOP", `${item.id} is ${item.state} already.`));
            continue;
        }

        const slots = logSlots(view, resolved, env);

        if (slots.length > 0) {
            for (const slot of slots) {
                legacy.push({ action: "deny_task", handoff: slot.handoff, taskId: slot.slot, reason: cmd.why });
            }

            continue;
        }

        if (logOwns(env, item)) {
            return fail(
                "LEGACY_OWNED",
                "A handoff is cancelled through handoff_action cancel_handoff until the switch (P6)."
            );
        }

        changes.push(move(env, item, to, { why: cmd.why }));
    }

    const noop = changes.length === 0 && legacy.length === 0;
    return { ok: true, changes, legacy, items, diagnostics, next: [], ...(noop ? { noop } : {}) };
}

function decideFinish(cmd: Extract<WorkCommand, { verb: "finish" }>, view: StoreView, env: WriteEnv): Decision {
    if (cmd.proof.trim().length === 0) {
        return fail("FIELD_REQUIRED", "--proof is required: the command, where it ran, the commit.", "proof");
    }

    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;

    if (item.state === "done") {
        return {
            ok: true,
            changes: [],
            legacy: [],
            items: [item.id],
            diagnostics: [infoDiagnostic("NOOP", `${item.id} is done already.`)],
            next: [],
            noop: true,
        };
    }

    const wait = env.waits?.get(item.id);

    if (wait !== undefined && item.state === "fixed") {
        return {
            ok: true,
            changes: [],
            legacy: [],
            items: [item.id],
            diagnostics: [infoDiagnostic("NOOP", `${item.id} waits for the owner's confirm already.`)],
            next: [],
            noop: true,
        };
    }

    const allowed = TRANSITIONS.finish[item.state];
    // A finish that the role rule refused parks the item for the owner instead of closing it.
    const to = allowed !== undefined && wait !== undefined ? "fixed" : allowed;

    if (to === undefined) {
        return {
            ok: false,
            diagnostics: [errorDiagnostic("BAD_TRANSITION", `${item.id} is ${item.state}; reopen it first.`)],
            next: [{ do: "reopen it", call: { method: "reopen", params: { ref: item.id, why: "<text>" } } }],
        };
    }

    const changes: NewChange[] = [];
    const legacy: LegacyAction[] = [];

    for (const commit of cmd.commits ?? []) {
        changes.push({
            ...base(env, item.id),
            kind: "pointed",
            payload: { pointer: { kind: "commit", target: commit } },
        });
    }

    const slots = logSlots(view, resolved, env);

    if (slots.length > 0) {
        for (const slot of slots) {
            legacy.push({
                action: "check_task",
                handoff: slot.handoff,
                taskId: slot.slot,
                proof: { answer: cmd.proof, ...(cmd.commits?.length ? { commitIds: cmd.commits } : {}) },
            });
        }
    } else if (logOwns(env, item)) {
        return fail(
            "LEGACY_OWNED",
            "A handoff is finished through handoff_action finish_handoff until the switch (P6)."
        );
    } else {
        changes.push(
            move(env, item, to, {
                proof: { text: cmd.proof, ...(cmd.commits?.length ? { commits: cmd.commits } : {}) },
            })
        );
    }

    if (wait !== undefined) {
        const held = wait.held.length > 0 ? wait.held.join(", ") : "none of these";
        return {
            ok: true,
            changes,
            legacy,
            items: [item.id],
            diagnostics: [
                warningDiagnostic(
                    "AWAITS_OWNER",
                    `${item.id} is fixed and waits for the owner's confirm: finish of type ${item.type} needs ${wait.needs.join(" or ")}; this session is ${held}. The proof and the commits are kept.`
                ),
            ],
            next: [
                {
                    do: "ask the owner",
                    ask: `${item.id} (${item.title}) is fixed. Confirm it, or reopen it with the reason?`,
                },
            ],
        };
    }

    return { ok: true, changes, legacy, items: [item.id], diagnostics: [], next: [] };
}

/** The owner closes items that wait for it: each fixed item becomes done, and the journal keeps the agent's proof. */
function decideConfirm(cmd: Extract<WorkCommand, { verb: "confirm" }>, view: StoreView, env: WriteEnv): Decision {
    const changes: NewChange[] = [];
    const items: ItemId[] = [];
    const diagnostics: Diagnostic[] = [];

    for (const ref of cmd.refs) {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return notFound(ref);
        }

        const item = resolved.item;

        if (items.includes(item.id)) {
            continue;
        }

        items.push(item.id);

        if (item.state !== "fixed") {
            diagnostics.push(
                infoDiagnostic(
                    "NOOP",
                    `${item.id} is ${item.state}; confirm closes only an item that waits for the owner (fixed).`
                )
            );
            continue;
        }

        changes.push(move(env, item, "done", cmd.note !== undefined ? { note: cmd.note } : {}));
    }

    return {
        ok: true,
        changes,
        legacy: [],
        items,
        diagnostics,
        next: [],
        ...(changes.length === 0 ? { noop: true } : {}),
    };
}

function decideLog(cmd: Extract<WorkCommand, { verb: "log" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const diagnostics: Diagnostic[] = [];

    if (cmd.result === "limit" && cmd.measured === undefined) {
        diagnostics.push(
            warningDiagnostic(
                "FIELD_RECOMMENDED",
                '--measured is recommended for a limit: "<number, unit, target>".',
                "measured"
            )
        );
    }

    const changes: NewChange[] = [
        {
            ...base(env, resolved.item.id),
            kind: "logged",
            payload: {
                result: cmd.result,
                ...(cmd.note !== undefined ? { note: cmd.note } : {}),
                ...(cmd.measured !== undefined ? { measured: cmd.measured } : {}),
                ...(cmd.hours !== undefined ? { hours: cmd.hours } : {}),
            },
        },
    ];

    if (cmd.measured !== undefined) {
        changes.push({
            ...base(env, resolved.item.id),
            kind: "edited",
            payload: { set: { fields: { measured: cmd.measured } } },
        });
    }

    return { ok: true, changes, legacy: [], items: [resolved.item.id], diagnostics, next: [] };
}

/** The same writer: the owner (or the same person) on any surface, else the same keyed session and subagent. */
/**
 * Whether the actor may change a comment or a proof the author wrote. Its writer may. Besides it, a store without
 * people has one owner, who may change any. In a store with people a human changes only what they or their own agents
 * wrote: every member's browser is owner-kind there, so owner-kind alone is no right over another person's words.
 */
function mayChangeWords(author: Actor, actor: Actor): boolean {
    if (identityOf(actor).ownerKind) {
        return actor.person === undefined || author.person?.id === actor.person.id;
    }

    return sameAuthor(author, actor);
}

function sameAuthor(a: Actor, b: Actor): boolean {
    const left = identityOf(a);
    const right = identityOf(b);

    if (left.ownerKind || right.ownerKind) {
        return left.ownerKind && right.ownerKind && a.person?.id === b.person?.id;
    }

    return left.session !== null && left.session === right.session && a.subagentId === b.subagentId;
}

/**
 * An edit or a delete of one comment. Only its own writer or the owner may do it. The comment's change stays in the
 * journal; the new change keeps the text it replaces, and `show` folds both into the comment.
 */
function decideCommentEdit(
    cmd: Extract<WorkCommand, { verb: "comment-edit" | "comment-delete" }>,
    view: StoreView,
    env: WriteEnv
): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const id = resolved.item.id;
    const seq = Number(cmd.comment);
    const log = view.changes(id);
    const comment = log.find((change) => change.kind === "commented" && change.seq === seq);

    if (comment === undefined) {
        return fail(
            "NOT_FOUND",
            `${id} has no comment ${cmd.comment}; \`${workShowCommand(id)}\` lists them.`,
            "comment"
        );
    }

    let current = commentText(comment.payload);

    for (const change of log) {
        if (change.seq <= seq || commentOf(change.payload) !== seq) {
            continue;
        }

        if (change.kind === "comment-deleted") {
            return fail("COMMENT_DELETED", `Comment ${cmd.comment} on ${id} was deleted.`, "comment");
        }

        if (change.kind === "comment-edited") {
            current = commentText(change.payload);
        }
    }

    if (!mayChangeWords(comment.actor, env.actor)) {
        return fail(
            "NOT_YOUR_COMMENT",
            `Comment ${cmd.comment} on ${id} is another writer's; only its writer or the owner may change it.`,
            "comment"
        );
    }

    const change: NewChange =
        cmd.verb === "comment-delete"
            ? { ...base(env, id), kind: "comment-deleted", payload: { comment: seq, previous: current } }
            : {
                  ...base(env, id),
                  kind: "comment-edited",
                  payload: { comment: seq, text: cmd.text, previous: current, ...mentionsField(cmd.text) },
              };
    return { ok: true, changes: [change], legacy: [], items: [id], diagnostics: [], next: [] };
}

/** The people an edited text names, as the payload field; nothing when it names nobody. */
function mentionsField(text: string): { mentions?: string[] } {
    const mentions = mentionsOf(text);
    return mentions.length > 0 ? { mentions } : {};
}

function commentText(payload: unknown): string {
    const text = payload !== null && typeof payload === "object" ? Reflect.get(payload, "text") : undefined;
    return typeof text === "string" ? text : "";
}

function commentOf(payload: unknown): number | undefined {
    const comment = payload !== null && typeof payload === "object" ? Reflect.get(payload, "comment") : undefined;
    return typeof comment === "number" ? comment : undefined;
}

/** The proof text of a finish's `moved` change, when it carries one. */
function proofText(payload: unknown): string | undefined {
    const proof = payload !== null && typeof payload === "object" ? Reflect.get(payload, "proof") : undefined;
    const text = proof !== null && typeof proof === "object" ? Reflect.get(proof, "text") : undefined;
    return typeof text === "string" ? text : undefined;
}

/**
 * A new text for the proof of the item's newest finish. Only the session that finished it or the owner may change it.
 * The finish stays in the journal as it was; the new change keeps the text it replaces, and `show` folds it in.
 */
function decideProofEdit(cmd: Extract<WorkCommand, { verb: "proof-edit" }>, view: StoreView, env: WriteEnv): Decision {
    if (cmd.text.trim().length === 0) {
        return fail("FIELD_REQUIRED", "The proof needs a text: the command, where it ran, the commit.", "text");
    }

    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const id = resolved.item.id;
    const log = view.changes(id);
    const finish = log.findLast((change) => change.kind === "moved" && proofText(change.payload) !== undefined);

    if (finish === undefined) {
        return fail("NO_PROOF", `${id} has no proof to edit: nobody finished it in the store yet.`, "ref");
    }

    if (!mayChangeWords(finish.actor, env.actor)) {
        return fail(
            "NOT_YOUR_PROOF",
            `The proof of ${id} is another writer's; only the session that finished it or the owner may change it.`,
            "ref"
        );
    }

    let current = proofText(finish.payload) ?? "";

    for (const change of log) {
        const edited = change.payload !== null && typeof change.payload === "object" ? change.payload : {};

        if (change.kind === "proof-edited" && Reflect.get(edited, "finish") === finish.seq) {
            current = commentText(change.payload);
        }
    }

    if (cmd.text === current) {
        return noopDecision([id], "NOOP", `The proof of ${id} has this text already.`);
    }

    const change: NewChange = {
        ...base(env, id),
        kind: "proof-edited",
        payload: { finish: finish.seq, text: cmd.text, previous: current },
    };
    return { ok: true, changes: [change], legacy: [], items: [id], diagnostics: [], next: [] };
}

function decideComment(cmd: Extract<WorkCommand, { verb: "comment" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const slots = logSlots(view, resolved, env);

    if (slots.length > 0) {
        const slot = slots[0];
        return {
            ok: true,
            changes: [],
            legacy: [{ action: "comment", handoff: slot.handoff, text: `[${slot.slot}] ${cmd.text}` }],
            items: [resolved.item.id],
            diagnostics: [],
            next: [],
        };
    }

    if (logOwns(env, resolved.item)) {
        return {
            ok: true,
            changes: [],
            legacy: [{ action: "comment", handoff: resolved.item.id, text: cmd.text }],
            items: [resolved.item.id],
            diagnostics: [],
            next: [],
        };
    }

    return {
        ok: true,
        changes: [
            {
                ...base(env, resolved.item.id),
                kind: "commented",
                payload: {
                    text: cmd.text,
                    ...(cmd.mentions !== undefined && cmd.mentions.length > 0 ? { mentions: cmd.mentions } : {}),
                },
            },
        ],
        legacy: [],
        items: [resolved.item.id],
        diagnostics: [],
        next: [],
    };
}

function decideClaim(
    cmd: Extract<WorkCommand, { verb: "claim" | "release" }>,
    view: StoreView,
    env: WriteEnv
): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const slots = logSlots(view, resolved, env);
    const handoff = slots[0]?.handoff ?? (logOwns(env, item) ? item.id : null);

    // A handoff's claim lives in the old log while shadow mode lasts; a member's claim is its handoff's. A host
    // without the log claims the item itself, a member or a handoff alike.
    if (handoff !== null) {
        return {
            ok: true,
            changes: [],
            legacy: [{ action: cmd.verb === "claim" ? "claim" : "unclaim", handoff }],
            items: [item.id],
            diagnostics: [],
            next: [],
        };
    }

    let to = TRANSITIONS[cmd.verb][item.state];

    if (cmd.verb === "release") {
        const session = claimKeyOf(env.actor);
        const own = view.claims({ item: item.id, sessionIds: [session], active: true });
        const held = view.claims({ item: item.id, active: true });

        // The owner frees an item other sessions hold (a gone session's claim, M3-11): every claim ends, the item is open.
        if (own.length === 0 && identityOf(env.actor).ownerKind && held.length > 0) {
            const payload: ReleasedPayload = {
                sessions: held.map((claim) => claimKeyOf(claim.by)),
            };
            const freed: NewChange[] = [{ ...base(env, item.id), kind: "released", payload }];
            const back = TRANSITIONS.release[item.state];

            if (back !== undefined) {
                freed.push(move(env, item, back));
            }

            return { ok: true, changes: freed, legacy: [], items: [item.id], diagnostics: [], next: [] };
        }

        if (own.length === 0) {
            return { ok: true, changes: [], legacy: [], items: [item.id], diagnostics: [], next: [], noop: true };
        }

        if (view.claims({ item: item.id, active: true }).length > own.length) {
            to = undefined;
        }
    }

    const changes: NewChange[] = [
        { ...base(env, item.id), kind: cmd.verb === "claim" ? "claimed" : "released", payload: {} },
    ];

    if (to !== undefined) {
        changes.push(move(env, item, to));
    } else if (cmd.verb === "claim" && item.state !== "active") {
        return fail("BAD_TRANSITION", `${item.id} is ${item.state}; only an open or reopened item is claimed.`);
    }

    return { ok: true, changes, legacy: [], items: [item.id], diagnostics: [], next: [] };
}

/** The first transaction of a reopen: the reason and the move. The delivery and its receipt come after. */
function decideReopen(cmd: Extract<WorkCommand, { verb: "reopen" }>, view: StoreView, env: WriteEnv): Decision {
    if (cmd.why.trim().length === 0) {
        return fail("FIELD_REQUIRED", "--why is required: what is still wrong, with the evidence.", "why");
    }

    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const to = TRANSITIONS.reopen[item.state];

    if (to === undefined) {
        return {
            ok: false,
            diagnostics: [
                errorDiagnostic(
                    "BAD_TRANSITION",
                    `${item.id} is ${item.state}; only a done, dropped or fixed item reopens.`
                ),
            ],
            next: [
                { do: "comment on it instead", call: { method: "comment", params: { ref: item.id, text: cmd.why } } },
            ],
        };
    }

    const slots = logSlots(view, resolved, env);

    if (slots.length > 0) {
        const legacy: LegacyAction[] = [];

        for (const slot of slots) {
            legacy.push(
                item.state === "done"
                    ? { action: "uncheck_task", handoff: slot.handoff, taskId: slot.slot }
                    : { action: "undeny_task", handoff: slot.handoff, taskId: slot.slot }
            );
        }

        legacy.push({ action: "comment", handoff: slots[0].handoff, text: `[${slots[0].slot}] reopened: ${cmd.why}` });
        return { ok: true, changes: [], legacy, items: [item.id], diagnostics: [], next: [] };
    }

    if (logOwns(env, item)) {
        return fail("LEGACY_OWNED", "A handoff reopens through handoff_action reopen_handoff until the switch (P6).");
    }

    return {
        ok: true,
        // The move carries the reason; a comment with the same words would show it twice in the log (W2-23).
        changes: [move(env, item, to, { why: cmd.why })],
        legacy: [],
        items: [item.id],
        diagnostics: [],
        next: [],
    };
}

/** A pointer on an item: a link, a file, a PR. The same kind and target again updates its meta (its label). */
function decidePoint(cmd: Extract<WorkCommand, { verb: "point" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const id = resolved.item.id;
    return {
        ok: true,
        changes: [{ ...base(env, id), kind: "pointed", payload: { pointer: cmd.pointer } }],
        legacy: [],
        items: [id],
        diagnostics: [],
        next: [],
    };
}

function decideUnpoint(cmd: Extract<WorkCommand, { verb: "unpoint" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const id = resolved.item.id;

    if (!view.pointers(id).some((pointer) => pointer.kind === cmd.kind && pointer.target === cmd.target)) {
        return fail(
            "NOT_FOUND",
            `${id} has no ${cmd.kind} pointer ${cmd.target}; \`${workShowCommand(id, "refs")}\` lists them.`,
            "pointer"
        );
    }

    return {
        ok: true,
        changes: [
            { ...base(env, id), kind: "unpointed", payload: { pointer: { kind: cmd.kind, target: cmd.target } } },
        ],
        legacy: [],
        items: [id],
        diagnostics: [],
        next: [],
    };
}

function decideDelivered(cmd: Extract<WorkCommand, { verb: "delivered" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    return {
        ok: true,
        changes: [
            { ...base(env, resolved.item.id), kind: "delivered", payload: { key: cmd.key, receipt: cmd.receipt } },
        ],
        legacy: [],
        items: [resolved.item.id],
        diagnostics: [],
        next: [],
    };
}

/**
 * `handoff --from`: accept the items here; the old log gets the post, and each of its tasks carries the item id, so
 * the hook (or a later backfill) adds the member references and makes no second item.
 */
/**
 * "Move to my handoff" (P5 decision 5): each item becomes one more task of an open handoff, through the old store's
 * `add_tasks` with the item named, so the fold adds the member reference. Nothing moves; a spotted item is accepted.
 */
/**
 * A closed item goes into no handoff, and neither does one that waits for the owner: the old log owns a member's
 * finish and has no place for the wait.
 */
function intoHandoffRefusal(item: Item): Decision | null {
    if (item.state === "fixed") {
        return fail(
            "BAD_TRANSITION",
            `${item.id} waits for the owner's confirm; confirm or reopen it before it goes into a handoff.`
        );
    }

    return isOpenState(item.state)
        ? null
        : fail("BAD_TRANSITION", `${item.id} is ${item.state}; reopen it before it goes into a handoff.`);
}

function decideAddMember(cmd: Extract<WorkCommand, { verb: "add-member" }>, view: StoreView, env: WriteEnv): Decision {
    const target = view.resolve(cmd.to);

    if (target === null) {
        return notFound(cmd.to);
    }

    const handoff = target.item;

    if (handoff.type !== "handoff") {
        return fail("NOT_A_HANDOFF", `${handoff.id} is a ${handoff.type}; members go into a handoff.`, "to");
    }

    if (!isOpenState(handoff.state)) {
        return fail("BAD_TRANSITION", `${handoff.id} is ${handoff.state}; reopen it before it takes more tasks.`, "to");
    }

    const members = new Set(
        view
            .refsFrom(handoff.id)
            .filter((ref) => ref.kind === "member")
            .map((ref) => ref.to)
    );
    const changes: NewChange[] = [];
    const tasks: { text: string; acceptanceCriteria?: string; item: string }[] = [];
    const items: ItemId[] = [];

    for (const ref of cmd.refs) {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return notFound(ref);
        }

        const item = resolved.item;

        if (item.type === "handoff") {
            return fail("NOT_WORK", `${item.id} is a handoff; a handoff holds work items.`);
        }

        const closed = intoHandoffRefusal(item);

        if (closed !== null) {
            return closed;
        }

        if (members.has(item.id) || items.includes(item.id)) {
            continue;
        }

        items.push(item.id);
        const accept = TRANSITIONS.accept[item.state];

        if (accept !== undefined) {
            changes.push(move(env, item, accept));
        }

        tasks.push({
            text: item.title,
            ...(item.acceptance !== undefined ? { acceptanceCriteria: item.acceptance } : {}),
            item: item.id,
        });
    }

    if (tasks.length === 0) {
        return { ok: true, changes: [], legacy: [], items: [handoff.id], diagnostics: [], next: [] };
    }

    const above = firstAbove(view, handoff.id, new Set(items));

    if (above !== null) {
        return fail("PARENT_CYCLE", `${handoff.id} is under ${above}; that would make a cycle.`, "refs");
    }

    if (env.handoffsInStore === true) {
        changes.push(...memberLinks(env, view, handoff.id, items));
        return { ok: true, changes, legacy: [], items: [handoff.id, ...items], diagnostics: [], next: [] };
    }

    return {
        ok: true,
        changes,
        legacy: [
            {
                action: "add_tasks",
                handoff: handoff.id,
                tasks,
                ...(identityOf(env.actor).ownerKind ? { asOwner: true } : {}),
            },
        ],
        items: [handoff.id, ...items],
        diagnostics: [],
        next: [],
    };
}

function decideHandoff(cmd: Extract<WorkCommand, { verb: "handoff" }>, view: StoreView, env: WriteEnv): Decision {
    const title = cmd.title.trim();

    if (title.length === 0) {
        return fail("FIELD_REQUIRED", "A title is required.", "title");
    }

    if (cmd.from.length === 0) {
        return fail("FIELD_REQUIRED", "--from needs at least one item.", "from");
    }

    const changes: NewChange[] = [];
    const tasks: { text: string; acceptanceCriteria?: string; item: string }[] = [];
    const items: ItemId[] = [];
    const projects = new Set<string>();
    const diagnostics: Diagnostic[] = [];

    for (const ref of cmd.from) {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return notFound(ref);
        }

        const item = resolved.item;
        const closed = intoHandoffRefusal(item);

        if (closed !== null) {
            return closed;
        }

        if (item.type === "handoff") {
            return fail("NOT_WORK", `${item.id} is a handoff; a handoff holds work items.`);
        }

        if (items.includes(item.id)) {
            continue;
        }

        items.push(item.id);
        projects.add(item.project);
        const accept = TRANSITIONS.accept[item.state];

        if (accept !== undefined) {
            changes.push(move(env, item, accept));
        }

        tasks.push({
            text: item.title,
            ...(item.acceptance !== undefined ? { acceptanceCriteria: item.acceptance } : {}),
            item: item.id,
        });

        const fill = fillPlanFields(item, cmd.plan);

        if (Object.keys(fill.set).length > 0) {
            changes.push({ ...base(env, item.id), kind: "edited", payload: { set: { fields: fill.set } } });
        }

        diagnostics.push(...fill.kept);
    }

    const project = projects.size === 1 ? [...projects][0] : env.project;
    const required = checkFields({
        rules: rulesFor(env, project),
        type: "handoff",
        values: fieldValues({ title, ...(cmd.body !== undefined ? { body: cmd.body } : {}) }, {}),
    });

    if (required.errors.length > 0) {
        return { ok: false, diagnostics: required.errors, next: [] };
    }

    if (env.handoffsInStore === true) {
        // A handoff kept in the store: its id has the handoff prefix, so a slot reference ("h_x:t1") names a member.
        const handoffId = asItemId(`h_${env.newId().slice(2)}`);
        const payload: CreatedPayload = {
            type: "handoff",
            state: "open",
            project,
            title,
            tags: [],
            fields: {},
            ...(cmd.body !== undefined ? { body: cmd.body } : {}),
        };
        const unused =
            cmd.target === undefined
                ? []
                : [infoDiagnostic("TARGET_UNUSED", "This host reaches no agent session; the handoff has no target.")];
        return {
            ok: true,
            changes: [
                { ...base(env, handoffId), kind: "created", payload },
                ...changes,
                ...memberLinks(env, view, handoffId, items),
            ],
            legacy: [],
            items: [handoffId, ...items],
            diagnostics: [...diagnostics, ...unused],
            next: [],
        };
    }

    const legacy: LegacyAction[] = [
        {
            action: "post",
            title,
            project,
            tasks,
            ...(cmd.body !== undefined ? { description: cmd.body } : {}),
            ...(cmd.target !== undefined ? { target: { agent: cmd.target } } : {}),
        },
    ];
    return { ok: true, changes, legacy, items, diagnostics, next: [] };
}

const PLAN_WORDS: Record<keyof ItemPlan, string> = { start: "start", due: "due day", estimate: "estimate" };

/** The plan values a task takes from its handoff: only the ones it has none of; the ones it keeps are said. */
function fillPlanFields(item: Item, plan: ItemPlan | undefined): { set: ItemPlan; kept: Diagnostic[] } {
    const set: ItemPlan = {};
    const kept: Diagnostic[] = [];

    for (const key of ["start", "due", "estimate"] as const) {
        const given = plan?.[key];
        const own = item.fields[key];

        if (given === undefined) {
            continue;
        }

        if (own === undefined) {
            Object.assign(set, { [key]: given });
        } else if (own !== given) {
            kept.push(infoDiagnostic("PLAN_KEPT", `${item.id} keeps its own ${PLAN_WORDS[key]} ${own}.`));
        }
    }

    return { set, kept };
}

type GuardResult = { refused: Decision } | { uses: OverrideUse[]; waits: OwnerWait[] };

type OverrideVerdict = { kind: "use" } | { kind: "offer" } | { kind: "refuse"; reason: string } | { kind: "none" };

/**
 * Whether an override lets a refused write go on. It needs a reason, a rule that names someone (a rule of nobody is
 * never overridden), an override rule that allows the caller, and an item outside the old handoff log, which has no
 * place for the trace.
 */
function overrideVerdict(input: {
    given: boolean;
    rule: readonly Role[];
    allowed: boolean;
    inHandoff: boolean;
    verb: WriteVerb;
    type: ItemType;
}): OverrideVerdict {
    const reason =
        input.rule.length === 0
            ? "the rule names nobody"
            : !input.allowed
              ? `the project's rules allow no override of ${input.verb} for type ${input.type}`
              : input.inHandoff
                ? "the item is in a handoff slot"
                : null;

    if (reason !== null) {
        return input.given ? { kind: "refuse", reason } : { kind: "none" };
    }

    return input.given ? { kind: "use" } : { kind: "offer" };
}

/** One edit per item whose tags change; the batch shares one request, so the journal and the sync see plain edits. */
function decideRetag(cmd: Extract<WorkCommand, { verb: "retag" }>, view: StoreView, env: WriteEnv): Decision {
    const changes: NewChange[] = [];
    const items: ItemId[] = [];

    for (const ref of cmd.refs) {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return notFound(ref);
        }

        const item = resolved.item;
        const tags = tagsForState(retagged(item.tags, cmd.from, cmd.to), item.state);

        if (tags.length === item.tags.length && tags.every((tag, i) => tag === item.tags[i])) {
            continue;
        }

        changes.push({ ...base(env, item.id), kind: "edited", payload: { set: { tags } } });
        items.push(item.id);
    }

    return {
        ok: true,
        changes,
        legacy: [],
        items,
        diagnostics: [],
        next: [],
        ...(changes.length === 0 ? { noop: true } : {}),
    };
}

/** The role check of each write (P3), with the role rules an override passed and the finishes that wait. */
function guard(command: WorkCommand, view: StoreView, env: WriteEnv): GuardResult {
    const uses: OverrideUse[] = [];
    const waits: OwnerWait[] = [];
    const refused = guardRoles({ command, view, env, uses, waits });
    return refused !== null ? { refused } : { uses, waits };
}

/**
 * The rule of the item's type, against the roles the rows give the caller. A refused write that an override lets
 * through adds its rule to `uses`; a refused finish with no override asked for adds the item to `waits`.
 */
function guardRoles(input: {
    command: WorkCommand;
    view: StoreView;
    env: WriteEnv;
    uses: OverrideUse[];
    waits: OwnerWait[];
}): Decision | null {
    const { command, view, env, uses, waits } = input;
    const ask = roleAskOf(env.actor, env.lineage);
    const why = env.override?.trim() ?? "";
    const check = (
        ref: string,
        verb: WriteVerb,
        leniency: { workerMay?: boolean; posterMay?: boolean; waitsForOwner?: boolean; asked?: WorkVerb } = {}
    ): Decision | null => {
        const resolved = view.resolve(ref);

        if (resolved === null) {
            return null;
        }

        const item = resolved.item;
        const resolvedRule = rulesFor(env, item.project).mayWrite(item.type, verb);
        const rule = resolvedRule.value;

        if (rule === "anyone") {
            return null;
        }

        // The accept lets an item that an integration filed leave this Mac. A session would else accept it as its lead,
        // through a place that itself or another session gave the item.
        const intake = verb === "accept" && item.fields.origin !== undefined && !view.accepted(item.id);
        const roles = rolesOf(view, item, ask, intake ? "owner" : "all");
        // The built-in rules let a worker defer and a poster close its own unjudged find; a project rule says no more.
        const builtIn = resolvedRule.from === "default";

        if (
            allows(rule, roles) ||
            (builtIn && leniency.workerMay === true && roles.includes("worker")) ||
            (builtIn && leniency.posterMay === true && roles.includes("poster"))
        ) {
            return null;
        }

        const inHandoff = item.type === "handoff" || slotsOf(view, resolved).length > 0;

        // With no override asked for, a refused finish parks the item for the owner instead of failing.
        if (leniency.waitsForOwner === true && why === "" && rule.length > 0 && !inHandoff) {
            waits.push({ item: item.id, needs: [...rule], held: roles });
            return null;
        }

        const verdict = overrideVerdict({
            given: why !== "",
            rule,
            allowed: allows(rulesFor(env, item.project).mayOverride(item.type, verb).value, roles),
            inHandoff,
            verb,
            type: item.type,
        });

        if (verdict.kind === "use") {
            uses.push({ item: item.id, verb, needs: [...rule], held: roles, why });
            return null;
        }

        const needs = rule.length === 0 ? "nobody" : rule.join(" or ");
        // A verb that another verb's rule judges (confirm by finish) is named as the caller asked for it.
        const said = leniency.asked ?? verb;
        const refusal = `${said} of ${item.id} (type ${item.type}) needs ${needs}; this session is ${roles.length > 0 ? roles.join(", ") : "none of these"}.${intake ? " An integration found it, and a place that this session gave it makes no lead." : ""}`;
        const hint =
            verdict.kind === "offer"
                ? ` Repeat with --override "<why this session does it>" (MCP: override) to do it anyway; the journal keeps who did it and why.`
                : verdict.kind === "refuse"
                  ? ` The override cannot apply: ${verdict.reason}.`
                  : "";
        return {
            ok: false,
            diagnostics: [errorDiagnostic("ROLE_REFUSED", `${refusal}${hint}`)],
            next: [
                ...(verdict.kind === "offer"
                    ? [{ do: `repeat the ${said} with --override "<why this session does it>" (MCP: override)` }]
                    : []),
                { do: "ask the owner", ask: `May this session ${said} ${item.id} (${item.title})?` },
            ],
        };
    };
    const first = (checks: (Decision | null)[]): Decision | null => checks.find((c) => c !== null) ?? null;

    switch (command.verb) {
        case "spot": {
            const rule = rulesFor(env, command.project ?? env.project).mayWrite(command.type, "spot").value;
            const roles: Role[] = [];

            if (ask.ownerKind) {
                roles.push("owner");
            }

            if (ask.sessionId !== null) {
                roles.push("poster");
            }

            return allows(rule, roles)
                ? null
                : fail("ROLE_REFUSED", `This actor may not spot items of type ${command.type}.`);
        }
        case "add":
        case "delivered":
        // A reminder is the triggers run's own notice (w_q6oyrv10): it changes nothing on the item.
        case "remind":
            return null;
        case "trigger-fired": {
            // A firing is the trigger's own write, as a delivery receipt is: the edit that armed it passed the rule. One
            // that ends the item is a finish too: where the rule wants a role, the item waits for the owner.
            const item = view.resolve(command.ref)?.item;
            const def = item?.fields.triggers?.find((held) => held.id === command.trigger);

            if (item !== undefined && def?.effect === "finish" && check(command.ref, "finish") !== null) {
                waits.push({ item: item.id, needs: ["owner"], held: [] });
            }

            return null;
        }
        case "take-in":
            return env.actor.kind === "connector"
                ? null
                : fail("ROLE_REFUSED", "Only the intake of an integration files items this way. Use spot or add.");
        case "trigger":
        case "untrigger":
        // Snooze (w_5ijkz4x5): a wait and a trigger, so the edit rule judges it.
        case "snooze":
        case "unsnooze":
        // Outside blockers (w_v164gb6b): a field and its triggers, so the edit rule judges it.
        case "block":
        case "unblock":
            return check(command.ref, "edit");
        case "reminded":
            return first(command.marks.map(({ ref }) => check(ref, "edit")));
        case "edit": {
            const stored = view.resolve(command.ref)?.item;
            const titleChanges = command.title !== undefined && command.title.trim() !== stored?.title;
            const onlyParent =
                command.parent !== undefined &&
                command.type === undefined &&
                command.for === undefined &&
                !titleChanges &&
                command.severity === undefined &&
                command.body === undefined &&
                command.acceptance === undefined &&
                command.tags === undefined &&
                command.during === undefined &&
                command.wait === undefined &&
                command.closeCheck === undefined &&
                Object.keys(command.fields ?? {}).length === 0;

            // A move under another parent changes nothing in the item, so it is judged as a reference.
            if (onlyParent) {
                return check(command.ref, "reference");
            }

            const onlyDeferral =
                command.type === undefined &&
                command.parent === undefined &&
                command.for === undefined &&
                command.title === undefined &&
                command.severity === undefined &&
                command.body === undefined &&
                command.acceptance === undefined &&
                command.tags === undefined &&
                command.during === undefined &&
                command.wait === undefined &&
                command.closeCheck === undefined &&
                Object.keys(command.fields ?? {}).every((key) => key === "why" || key === "userSees" || key === "cost");
            return check(command.ref, "edit", { workerMay: onlyDeferral });
        }
        case "link":
        case "unlink":
        case "point":
        case "unpoint":
            return check(command.ref, "reference");
        case "accept":
            return first(
                command.refs.map((ref) => {
                    const item = view.resolve(ref)?.item;
                    const changesFields =
                        item?.state === "spotted" &&
                        ((command.type !== undefined && command.type !== item.type) ||
                            (command.severity !== undefined && command.severity !== item.severity));

                    return check(ref, "accept") ?? (changesFields ? check(ref, "edit") : null);
                })
            );
        case "unaccept":
            return first(command.refs.map((ref) => check(ref, "accept")));
        case "drop":
            return first(command.refs.map((ref) => check(ref, "drop")));
        case "handoff":
            return first(
                command.from.map((ref) => (view.resolve(ref)?.item.state === "spotted" ? check(ref, "accept") : null))
            );
        case "add-member":
            return first([
                check(command.to, "reference"),
                ...command.refs.map((ref) =>
                    view.resolve(ref)?.item.state === "spotted" ? check(ref, "accept") : null
                ),
            ]);
        case "move": {
            // A place in the order and a place under a parent are references, not edits of the item; a move to another
            // project changes the item and everything below it, so the edit rule judges each of them.
            if (command.project === undefined) {
                return check(command.ref, "reference");
            }

            const project = command.project.trim();
            const top = view.resolve(command.ref)?.item;
            const rewritten =
                top === undefined || top.project === project
                    ? []
                    : subtreeOf(view, top.id).filter((id) => id !== top.id && view.item(id)?.project !== project);

            return first([check(command.ref, "edit"), ...rewritten.map((id) => check(id, "edit"))]);
        }
        case "finish": {
            // The poster may close its own find for real while the owner never accepted it, when it names a commit.
            const spotted = view.resolve(command.ref)?.item.state === "spotted";
            const named = (command.commits ?? []).some((commit) => commit.trim() !== "");
            return check(command.ref, "finish", { posterMay: spotted && named, waitsForOwner: true });
        }
        case "confirm":
            // A confirm closes a finish, so the finish rule judges it.
            return first(command.refs.map((ref) => check(ref, "finish", { asked: "confirm" })));
        case "log":
            return check(command.ref, "log");
        case "comment":
            return check(command.ref, "comment");
        case "release":
            return check(command.ref, "release");
        case "claim":
        case "reopen": {
            const item = view.resolve(command.ref)?.item;
            // To take up what an integration found and nobody accepted is the accept: from then on a connector gets it.
            const accepts = item?.fields.origin !== undefined && !view.accepted(item.id);
            return check(command.ref, accepts ? "accept" : command.verb, { asked: command.verb });
        }
        case "retag":
            return first(command.refs.map((ref) => check(ref, "edit")));
        case "comment-edit":
        case "comment-delete":
        // A proof edit is judged as a comment edit: the role rule of a comment, then the writer rule of the decision.
        case "proof-edit":
            return check(command.ref, "comment");
    }
}

/** The fields a change touched, for the reply of a refused stale write. */
function fieldsOfChange(change: Change): string[] {
    const payload = change.payload;
    const read = (key: string): unknown =>
        payload !== null && typeof payload === "object" ? Reflect.get(payload, key) : undefined;

    switch (change.kind) {
        case "edited": {
            const set = read("set");

            if (set === null || typeof set !== "object") {
                return [];
            }

            return Object.entries(set).flatMap(([key, value]) =>
                key === "fields" && value !== null && typeof value === "object" ? Object.keys(value) : [key]
            );
        }
        case "moved":
            return ["state"];
        case "claimed":
        case "released":
            return ["worker"];
        case "linked":
        case "unlinked":
            return [read("kind") === "parent" ? "parent" : "links"];
        case "commented":
        case "comment-edited":
        case "comment-deleted":
            return ["comments"];
        case "proof-edited":
            return ["proof"];
        case "logged":
            return ["log"];
        default:
            return [change.kind];
    }
}

/**
 * A write that names the revision it read (`ifRev`) is refused when the item changed since: the reply carries the
 * current revision, who changed it last, when, and which fields the later changes touched. Nothing is written.
 */
function revConflict(command: WorkCommand, view: StoreView): Decision | null {
    if (!("ifRev" in command) || command.ifRev === undefined) {
        return null;
    }

    const refs = "ref" in command ? [command.ref] : "refs" in command ? command.refs : [];

    if (refs.length !== 1) {
        return fail("BAD_PARAMS", "ifRev names the revision of one item; give one ref with it.", "ifRev");
    }

    const item = view.resolve(refs[0])?.item;

    if (item === undefined || item.rev === command.ifRev) {
        return null;
    }

    // Every change but a create and a rank raises the revision by one, so the newest ones are the ones after ifRev.
    // A revision the item has not reached yet has no changes after it; slice(-0) would name the whole history.
    const newer = item.rev - command.ifRev;
    const later =
        newer > 0
            ? view
                  .changes(item.id)
                  .filter((change) => change.kind !== "created" && change.kind !== "ranked")
                  .slice(-newer)
            : [];
    const last = later.at(-1);
    const by =
        last === undefined
            ? undefined
            : identityOf(last.actor).ownerKind
              ? (last.actor.person?.name ?? "the owner")
              : (last.actor.sessionTitle ?? last.actor.harness);
    const data = {
        rev: item.rev,
        ...(by !== undefined ? { changedBy: by } : {}),
        ...(last !== undefined ? { changedTs: last.ts } : {}),
        fields: [...new Set(later.flatMap(fieldsOfChange))],
    };
    return {
        ok: false,
        diagnostics: [
            {
                ...errorDiagnostic(
                    "REV_CONFLICT",
                    `${item.id} is at revision ${item.rev}, not ${command.ifRev}${by !== undefined ? `; ${by} changed it` : ""}. Read it again; nothing was written.`,
                    "ifRev"
                ),
                data,
            },
        ],
        next: [{ do: "read the item again", call: { method: "show", params: { ref: item.id } } }],
    };
}

/** Pure. The one judge of every write: transitions, field rules, the parent rule, the routing to the old log. */
export function decide(command: WorkCommand, view: StoreView, env: WriteEnv): Decision {
    const conflict = revConflict(command, view);

    if (conflict !== null) {
        return conflict;
    }

    const guarded = guard(command, view, env);

    if ("refused" in guarded) {
        return guarded.refused;
    }

    const decision = decideVerb(command, view, {
        ...env,
        overrides: overrideFacts(guarded.uses),
        waits: new Map(guarded.waits.map((wait) => [wait.item, wait])),
    });

    if (!decision.ok || decision.noop === true || env.override === undefined || env.override.trim() === "") {
        return decision;
    }

    const notes =
        guarded.uses.length > 0
            ? guarded.uses.map((use) =>
                  infoDiagnostic(
                      "ROLE_OVERRIDE",
                      `${use.verb} of ${use.item}: the role rule (${use.needs.join(" or ")}) was overridden; the journal keeps the reason.`
                  )
              )
            : [
                  infoDiagnostic(
                      "OVERRIDE_NOT_NEEDED",
                      `this session may ${command.verb} ${decision.items.join(", ")}; --override was not used.`
                  ),
              ];
    return { ...decision, diagnostics: [...decision.diagnostics, ...notes] };
}

function decideVerb(command: WorkCommand, view: StoreView, env: WriteEnv): Decision {
    switch (command.verb) {
        case "spot":
            return decideSpot(command, view, env);
        case "add":
            return decideAdd(command, view, env);
        case "edit":
            return decideEdit(command, view, env);
        case "move":
            return decideMove(command, view, env);
        case "link":
        case "unlink":
            return decideLink(command, view, env);
        case "accept":
            return decideAccept(command, view, env);
        case "unaccept":
            return decideUnaccept(command, view, env);
        case "drop":
            return decideDrop(command, view, env);
        case "finish":
            return decideFinish(command, view, env);
        case "confirm":
            return decideConfirm(command, view, env);
        case "log":
            return decideLog(command, view, env);
        case "comment":
            return decideComment(command, view, env);
        case "claim":
        case "release":
            return decideClaim(command, view, env);
        case "reopen":
            return decideReopen(command, view, env);
        case "delivered":
            return decideDelivered(command, view, env);
        case "handoff":
            return decideHandoff(command, view, env);
        case "add-member":
            return decideAddMember(command, view, env);
        case "retag":
            return decideRetag(command, view, env);
        case "comment-edit":
        case "comment-delete":
            return decideCommentEdit(command, view, env);
        case "proof-edit":
            return decideProofEdit(command, view, env);
        case "point":
            return decidePoint(command, view, env);
        case "unpoint":
            return decideUnpoint(command, view, env);
        case "trigger":
            return decideTrigger(command, view, env);
        case "untrigger":
            return decideUntrigger(command, view, env);
        case "trigger-fired":
            return decideTriggerFired(command, view, env);
        case "snooze":
            return decideSnooze(command, view, env);
        case "unsnooze":
            return decideUnsnooze(command, view, env);
        case "reminded":
            return decideReminded(command, view, env);
        case "block":
            return decideBlock(command, view, env);
        case "unblock":
            return decideUnblock(command, view, env);
        case "remind":
            return decideRemind(command, view, env);
        case "take-in":
            return decideTakeIn(command, view, env);
    }
}

/** The item that the store already holds for an entry, in any state: also a dropped one, and a ticket paired by hand. */
export function itemOfEntry(
    integration: string,
    { origin, formerly }: Pick<IntakeEntry, "origin" | "formerly">,
    view: Pick<StoreView, "itemOfOrigin" | "itemOfPairing">
): ItemId | null {
    for (const key of [origin.key, ...formerly]) {
        const held = view.itemOfOrigin(key);

        if (held !== null) {
            return held;
        }
    }

    return origin.remote === null ? null : view.itemOfPairing(integration, origin.remote);
}

/**
 * Every new item is spotted: a routing rule of the project accepts nothing here, because the accept is what lets an item
 * leave this Mac. A second sighting changes nothing of a known one but its keys: it takes the names that nobody holds, so
 * that each of them is known from then on (a recording that was joined from parts, and then its other part).
 */
function decideTakeIn(cmd: Extract<WorkCommand, { verb: "take-in" }>, view: StoreView, env: WriteEnv): Decision {
    const made = new Map<string, ItemId>();
    const known: ItemId[] = [];
    const changes: NewChange[] = [];
    const more = new Map<ItemId, string[]>();

    for (const entry of cmd.entries) {
        const { origin, formerly, title, type, project, due, waitsFor, watch, severity } = entry;
        const keys = [origin.key, ...formerly];
        const held =
            keys.map((key) => made.get(key)).find((id) => id !== undefined) ??
            itemOfEntry(cmd.integration, entry, view);

        if (held !== null) {
            const free = keys.filter((key) => !made.has(key) && view.itemOfOrigin(key) === null);

            for (const key of free) {
                made.set(key, held);
            }

            more.set(held, [...(more.get(held) ?? []), ...free]);
            known.push(held);
            continue;
        }

        const id = env.newId();
        const payload: CreatedPayload = {
            type,
            state: "spotted",
            project,
            title,
            ...(severity !== undefined ? { severity } : {}),
            tags: [],
            fields: {
                origin: formerly.length > 0 ? { ...origin, also: [...formerly] } : origin,
                ...(due !== undefined ? { due } : {}),
                ...(waitsFor !== undefined ? { waitingFor: { who: waitsFor, what: "other", since: env.now } } : {}),
                ...(watch !== undefined ? { triggers: [{ id: INTAKE_TRIGGER_ID, ...watch, addedTs: env.now }] } : {}),
            },
        };

        for (const key of keys) {
            made.set(key, id);
        }

        changes.push({
            ...base(env, id),
            // The journal's word for a change from outside: a sync does not look at such a change.
            origin: { via: "connector", id: `intake:${cmd.integration}` },
            kind: "created",
            payload,
        });
    }

    for (const [id, keys] of more) {
        const { origin } =
            changes
                .map(({ item, payload }) => (item === id ? (payload as CreatedPayload).fields : {}))
                .find((fields) => fields?.origin) ??
            view.item(id)?.fields ??
            {};

        // An item that somebody paired by hand has no origin, and its ticket names it.
        if (origin !== undefined && keys.length > 0) {
            const also = [...(origin.also ?? []), ...keys];
            changes.push({
                ...base(env, id),
                origin: { via: "connector", id: `intake:${cmd.integration}` },
                kind: "edited",
                payload: { set: { fields: { origin: { ...origin, also } } } },
            });
        }
    }

    return changes.length === 0
        ? noopDecision(known, "ALREADY_KNOWN", `The store holds all ${known.length} of them.`)
        : {
              ok: true,
              changes,
              legacy: [],
              items: [...new Set([...made.values(), ...known])],
              diagnostics: [],
              next: [],
          };
}

function noopDecision(items: ItemId[], code: string, message: string): Decision {
    return {
        ok: true,
        changes: [],
        legacy: [],
        items,
        diagnostics: [infoDiagnostic(code, message)],
        next: [],
        noop: true,
    };
}

function decideTrigger(cmd: Extract<WorkCommand, { verb: "trigger" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const held = item.fields.triggers ?? [];
    const same = held.find(
        (def) =>
            def.kind === cmd.def.kind &&
            def.target === cmd.def.target &&
            def.on === cmd.def.on &&
            def.arg === cmd.def.arg &&
            def.effect === cmd.def.effect
    );

    if (same !== undefined) {
        return noopDecision([item.id], "TRIGGER_EXISTS", `${item.id} holds this trigger already as ${same.id}.`);
    }

    // The id is the revision the item has once it holds the def, so an id is never reused.
    const def: TriggerDef = {
        id: `r${item.rev + 1}`,
        kind: cmd.def.kind,
        target: cmd.def.target,
        on: cmd.def.on,
        ...(cmd.def.arg !== undefined ? { arg: cmd.def.arg } : {}),
        effect: cmd.def.effect,
        ...(cmd.def.fromWait === true ? { fromWait: true as const } : {}),
        addedTs: env.now,
    };
    return {
        ok: true,
        changes: [
            { ...base(env, item.id), kind: "edited", payload: { set: { fields: { triggers: [...held, def] } } } },
        ],
        legacy: [],
        items: [item.id],
        diagnostics: [],
        next: [],
    };
}

function decideUntrigger(cmd: Extract<WorkCommand, { verb: "untrigger" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const held = item.fields.triggers ?? [];
    const rest = held.filter((def) => def.id !== cmd.id);

    if (rest.length === held.length) {
        return fail(
            "NO_TRIGGER",
            `${item.id} has no trigger ${cmd.id}; its triggers: ${held.map((def) => def.id).join(", ") || "none"}.`,
            "id"
        );
    }

    // Outside blockers (w_v164gb6b): a blocker forgets a trigger removed by hand; then only unblock clears it.
    const blockers = item.fields.blockers ?? [];
    const forgets = blockers.some((blocker) => blocker.triggers.includes(cmd.id));
    const kept = blockers.map((blocker) => ({
        ...blocker,
        triggers: blocker.triggers.filter((id) => id !== cmd.id),
    }));

    return {
        ok: true,
        changes: [
            {
                ...base(env, item.id),
                kind: "edited",
                payload: {
                    set: {
                        fields: { triggers: rest.length > 0 ? rest : null, ...(forgets ? { blockers: kept } : {}) },
                    },
                },
            },
        ],
        legacy: [],
        items: [item.id],
        diagnostics: [],
        next: [],
    };
}

/** The states that an event outside can end. A fixed item waits for the owner already. */
const ENDED_BY_EVENT: ReadonlySet<ItemState> = new Set(["spotted", "open", "active", "reopened"]);

/**
 * The finish that an event proves ("auto: acme/web#12 was merged"); null when nothing ends here. A close check is a
 * question that a person wrote, and an event cannot answer it, so such an item waits for the owner with the proof. A task
 * of a handoff in the old log is ticked there. A refusal means that the log cannot take the finish, and then the whole
 * firing is refused, so the trigger stays.
 */
function endedByEvent(
    cmd: Extract<WorkCommand, { verb: "trigger-fired" }>,
    def: TriggerDef,
    view: StoreView,
    env: WriteEnv
): Decision | null {
    const resolved = view.resolve(cmd.ref);

    if (def.effect !== "finish" || resolved === null) {
        return null;
    }

    const { item } = resolved;

    if (!ENDED_BY_EVENT.has(item.state)) {
        return null;
    }

    // The old log ticks a task as done and cannot hold a question for the owner.
    if (item.fields.closeCheck !== undefined && logSlots(view, resolved, env).length > 0) {
        return fail("LEGACY_OWNED", `${item.id} has a close check, and its handoff in the old log cannot wait for it.`);
    }

    const url = cmd.url ?? (/^https?:/.test(def.target) ? def.target : undefined);
    const proof = `${EVENT_PROOF}${url === undefined ? cmd.text : `[${cmd.text}](${url})`}`;
    const asks: OwnerWait = { item: item.id, needs: ["owner"], held: [] };
    const waits = item.fields.closeCheck === undefined ? env.waits : new Map([...(env.waits ?? []), [item.id, asks]]);
    const finished = decideFinish({ verb: "finish", ref: item.id, proof }, view, { ...env, waits });
    return finished.ok || finished.diagnostics.some(({ code }) => code === "LEGACY_OWNED") ? finished : null;
}

/**
 * A firing reads the item inside the write's transaction: a def that is gone (fired by another run, removed) writes
 * nothing, so two runs at once fire once. Effect `ready` clears the wait and the triggers that wait made; `finish`
 * ends the item in the same decision.
 */
function decideTriggerFired(
    cmd: Extract<WorkCommand, { verb: "trigger-fired" }>,
    view: StoreView,
    env: WriteEnv
): Decision {
    const item = view.resolve(cmd.ref)?.item;
    const def = item?.fields.triggers?.find((held) => held.id === cmd.trigger);

    if (item === undefined || def === undefined) {
        return noopDecision([], "TRIGGER_GONE", `${cmd.ref} holds no trigger ${cmd.trigger} any more.`);
    }

    const wait = item.fields.waitingFor;
    const clears = def.effect === "ready" && wait !== undefined;
    // Outside blockers (w_v164gb6b): a firing of a blocker's trigger clears that blocker and its other triggers.
    const blockers = item.fields.blockers ?? [];
    const cleared = blockers.filter((blocker) => blocker.triggers.includes(def.id));
    const clearedTriggers = new Set(cleared.flatMap((blocker) => blocker.triggers));
    const rest = (item.fields.triggers ?? []).filter(
        (held) => held.id !== def.id && !(clears && held.fromWait === true) && !clearedTriggers.has(held.id)
    );
    const left = blockers.filter((blocker) => !cleared.includes(blocker));
    const fields: ItemFieldsPatch = {
        triggers: rest.length > 0 ? rest : null,
        ...(clears ? { waitingFor: null } : {}),
        ...(cleared.length > 0 ? { blockers: left.length > 0 ? left : null } : {}),
    };
    const ended = endedByEvent(cmd, def, view, env);

    if (ended !== null && !ended.ok) {
        return ended;
    }

    const did = clears
        ? wait.until !== undefined
            ? "the snooze ends"
            : `the wait for ${wait.who} (${wait.what}) is cleared`
        : ended === null
          ? null
          : ended.diagnostics.some(({ code }) => code === "AWAITS_OWNER")
            ? "the item is fixed and waits for the owner's confirm"
            : "the item is done";
    const said = did === null ? cmd.text : `${cmd.text}; ${did}`;
    const payload: TriggeredPayload = {
        trigger: def,
        event: cmd.event,
        text:
            cleared.length > 0
                ? `${said}; the outside blocker ${cleared.map((blocker) => blocker.label).join(", ")} is cleared`
                : said,
        ...(cmd.url !== undefined ? { url: cmd.url } : {}),
        set: { fields },
    };
    return {
        ok: true,
        changes: [{ ...base(env, item.id), kind: "triggered", payload }, ...(ended?.changes ?? [])],
        legacy: ended?.legacy ?? [],
        items: [item.id],
        diagnostics: ended?.diagnostics ?? [],
        next: ended?.next ?? [],
    };
}

// Snooze (w_5ijkz4x5).
/**
 * A snooze is a wait on "me" with an `until`, and a date trigger (fromWait, effect ready) that clears it on the day. It
 * never replaces a real wait: an item that waits for somebody refuses it. A second snooze moves the day.
 */
function decideSnooze(cmd: Extract<WorkCommand, { verb: "snooze" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;

    if (!isOpenState(item.state)) {
        return fail("ITEM_CLOSED", `${item.id} is ${item.state}; only an open item can be snoozed.`, "ref");
    }

    const current = item.fields.waitingFor;

    if (current !== undefined && current.until === undefined) {
        return fail(
            "WAIT_EXISTS",
            `${item.id} waits for ${current.who} (${current.what}); a snooze would replace that wait. Clear it with edit --no-waiting-for first.`,
            "ref"
        );
    }

    const note = cmd.note?.trim() || current?.note;
    const held = item.fields.triggers ?? [];

    if (
        current?.until === cmd.until &&
        note === current.note &&
        held.some((def) => def.fromWait === true && def.target === cmd.def.target)
    ) {
        return noopDecision([item.id], "SNOOZED_ALREADY", `${item.id} is snoozed until ${cmd.until} already.`);
    }

    const wait: WaitingFor = {
        who: SNOOZE_WHO,
        what: "other",
        ...(note !== undefined ? { note } : {}),
        since: current?.since ?? env.now,
        until: cmd.until,
    };
    // The id is the revision the item has once it holds the def, as `trigger` makes it.
    const def: TriggerDef = { id: `r${item.rev + 1}`, ...cmd.def, effect: "ready", fromWait: true, addedTs: env.now };
    const triggers = [...held.filter((armed) => armed.fromWait !== true), def];
    return {
        ok: true,
        changes: [
            { ...base(env, item.id), kind: "edited", payload: { set: { fields: { waitingFor: wait, triggers } } } },
        ],
        legacy: [],
        items: [item.id],
        diagnostics: [
            infoDiagnostic(
                "SNOOZED",
                `${item.id} is left out of list and outline until ${cmd.until.replace("T", " ")}; unsnooze brings it back now.`
            ),
        ],
        next: [],
    };
}

/** Ends a snooze now: the wait and the trigger it made go. A real wait stays; it is no snooze. */
function decideUnsnooze(cmd: Extract<WorkCommand, { verb: "unsnooze" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const wait = item.fields.waitingFor;

    if (wait?.until === undefined) {
        return noopDecision(
            [item.id],
            "NOT_SNOOZED",
            wait === undefined
                ? `${item.id} is not snoozed.`
                : `${item.id} is not snoozed; it waits for ${wait.who} (${wait.what}), which edit --no-waiting-for clears.`
        );
    }

    const rest = (item.fields.triggers ?? []).filter((def) => def.fromWait !== true);
    return {
        ok: true,
        changes: [
            {
                ...base(env, item.id),
                kind: "edited",
                payload: { set: { fields: { waitingFor: null, triggers: rest.length > 0 ? rest : null } } },
            },
        ],
        legacy: [],
        items: [item.id],
        diagnostics: [],
        next: [],
    };
}

// Outside blockers (w_v164gb6b).
/**
 * An outside blocker and one trigger (effect note) per event that clears it. A target no kind read gets no trigger,
 * so only unblock clears it. The same target twice answers a noop.
 */
function decideBlock(cmd: Extract<WorkCommand, { verb: "block" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;

    if (!isOpenState(item.state)) {
        return fail("ITEM_CLOSED", `${item.id} is ${item.state}; a closed item needs no blocker.`, "ref");
    }

    const held = item.fields.blockers ?? [];
    const same = held.find((blocker) => blocker.target === cmd.blocker.target);

    if (same !== undefined) {
        return noopDecision(
            [item.id],
            "BLOCKER_EXISTS",
            `${item.id} is blocked by ${same.label} already, as ${same.id}.`
        );
    }

    // Every id names the revision the item has once it holds them, as `trigger` makes its ids.
    const rev = item.rev + 1;
    const kind = cmd.blocker.kind;
    const defs: TriggerDef[] =
        kind === undefined
            ? []
            : cmd.clears.map((clear, index) => ({
                  id: index === 0 ? `r${rev}` : `r${rev}.${index + 1}`,
                  kind,
                  target: cmd.blocker.target,
                  on: clear.on,
                  ...(clear.arg !== undefined ? { arg: clear.arg } : {}),
                  effect: "note",
                  addedTs: env.now,
              }));
    const note = cmd.blocker.note?.trim();
    const blocker: OutsideBlocker = {
        id: `b${rev}`,
        ...(kind !== undefined ? { kind } : {}),
        target: cmd.blocker.target,
        label: cmd.blocker.label,
        ...(note !== undefined && note.length > 0 ? { note } : {}),
        triggers: defs.map((def) => def.id),
        addedTs: env.now,
    };
    const fields: ItemFieldsPatch = {
        blockers: [...held, blocker],
        ...(defs.length > 0 ? { triggers: [...(item.fields.triggers ?? []), ...defs] } : {}),
    };
    return {
        ok: true,
        changes: [{ ...base(env, item.id), kind: "edited", payload: { set: { fields } } }],
        legacy: [],
        items: [item.id],
        diagnostics: [],
        next: [],
    };
}

/** Removes an outside blocker now, with the triggers it armed. */
function decideUnblock(cmd: Extract<WorkCommand, { verb: "unblock" }>, view: StoreView, env: WriteEnv): Decision {
    const resolved = view.resolve(cmd.ref);

    if (resolved === null) {
        return notFound(cmd.ref);
    }

    const item = resolved.item;
    const held = item.fields.blockers ?? [];
    const named = cmd.blocker.trim();
    const gone = held.find((blocker) => blocker.id === named || blocker.target === named || blocker.label === named);

    if (gone === undefined) {
        return fail(
            "NO_BLOCKER",
            `${item.id} has no outside blocker ${named}; its blockers: ${held.map((blocker) => `${blocker.id} ${blocker.label}`).join(", ") || "none"}.`,
            "blocker"
        );
    }

    const left = held.filter((blocker) => blocker !== gone);
    const triggers = item.fields.triggers ?? [];
    const rest = triggers.filter((def) => !gone.triggers.includes(def.id));
    const fields: ItemFieldsPatch = {
        blockers: left.length > 0 ? left : null,
        ...(rest.length !== triggers.length ? { triggers: rest.length > 0 ? rest : null } : {}),
    };
    return {
        ok: true,
        changes: [{ ...base(env, item.id), kind: "edited", payload: { set: { fields } } }],
        legacy: [],
        items: [item.id],
        diagnostics: [],
        next: [],
    };
}

/** The owner sent a reminder (or took the note back): each wait keeps the time, its start stays. */
function decideReminded(cmd: Extract<WorkCommand, { verb: "reminded" }>, view: StoreView, env: WriteEnv): Decision {
    const changes: NewChange[] = [];
    const items: ItemId[] = [];
    const marks: ReminderMark[] = [];
    const kept: string[] = [...(cmd.gone ?? [])];

    for (const { ref, to, expect } of cmd.marks) {
        const item = view.resolve(ref)?.item;

        if (item === undefined) {
            return notFound(ref);
        }

        const wait = item.fields.waitingFor;
        items.push(item.id);

        const held = wait?.remindedAt ?? null;

        // A newer reminder stays: an undo takes back only what its own write left.
        if (expect !== undefined && held !== to && (wait === undefined || held !== expect)) {
            kept.push(item.id);
            continue;
        }

        marks.push({ ref: item.id, from: held, to });

        if (wait === undefined || held === to) {
            continue;
        }

        const { remindedAt: _before, ...rest } = wait;
        const waitingFor = { ...rest, ...(to === null ? {} : { remindedAt: to }) };
        changes.push({ ...base(env, item.id), kind: "edited", payload: { set: { fields: { waitingFor } } } });
    }

    const reminded = { marks, ...(kept.length > 0 ? { kept } : {}) };
    return { ok: true, changes, legacy: [], items, diagnostics: [], next: [], reminded };
}

/**
 * A reminder of the triggers run (w_q6oyrv10): one `reminded` change per item, reminder and key. The journal is the only
 * "told" fact, read inside the write's transaction, so two runs at once tell it once.
 */
function decideRemind(cmd: Extract<WorkCommand, { verb: "remind" }>, view: StoreView, env: WriteEnv): Decision {
    const item = view.resolve(cmd.ref)?.item;

    if (item === undefined) {
        return noopDecision([], "REMINDER_GONE", `No item ${cmd.ref}.`);
    }

    const told = view.changes(item.id).some((change) => {
        const held = change.kind === "reminded" ? (change.payload as RemindedPayload) : null;
        return held !== null && held.reminder === cmd.reminder && held.key === cmd.key;
    });

    if (told) {
        return noopDecision(
            [item.id],
            "REMINDER_TOLD",
            `${item.id} was told its ${cmd.reminder} reminder ${cmd.key} already.`
        );
    }

    const payload: RemindedPayload = { reminder: cmd.reminder, key: cmd.key, text: cmd.text };
    return {
        ok: true,
        changes: [{ ...base(env, item.id), kind: "reminded", payload }],
        legacy: [],
        items: [item.id],
        diagnostics: [],
        next: [],
    };
}

export function newItemId(random: () => string): ItemId {
    return asItemId(`w_${random()}`);
}
