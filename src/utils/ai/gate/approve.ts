import { endOf, HOW_LONG } from "@genesiscz/utils/ai/consent/types";
import { logger } from "@genesiscz/utils/logger";
import { type GenesisAppRpcOutcome, genesisAppRpc } from "@genesiscz/utils/macos/genesis-app-rpc";
import type { ApprovalDecision, ApprovalMethod, ClientIdentity, GateProvider, TokenKind } from "./types";
import { GRANT_ALWAYS_UNTIL } from "./types";

const { log } = logger.scoped("ai-gate");

/** A span the window never offered is "allow once". The length counts from `answeredAt`. */
function allowForSpan(span: string, method: ApprovalMethod, answeredAt: Date): ApprovalDecision {
    const howLong = HOW_LONG.find((entry) => entry === span);

    if (howLong === undefined) {
        log.warn({ rememberSpan: span }, "approval window replied with a length it never offered: allow once");
    }

    if (howLong === undefined || howLong === "once") {
        return { decision: "allow", rememberSeconds: 0, method };
    }

    const end = endOf(howLong, answeredAt);
    const rememberUntil = end === null ? GRANT_ALWAYS_UNTIL : Date.parse(end);
    const rememberSeconds = Math.ceil((rememberUntil - answeredAt.getTime()) / 1000);

    return { decision: "allow", rememberSeconds, rememberUntil, method };
}

/** A human has to read the window and touch the sensor; three minutes is generous, not lax. */
export const APPROVAL_TIMEOUT_MS = 180_000;

/** For an app older than `rememberSpans`, which offers these. "Allow once" is 0; the rest remember for that long. */
export const REMEMBER_CHOICES_SECONDS = [0, 8 * 3600, 7 * 24 * 3600] as const;

/**
 * When the person answered, as the window says it. An app older than `answeredAt` sends none, and a moment in the future
 * or older than the window can wait is not one of this window: then the time of reading counts.
 */
function answerMoment(answeredAt: number | undefined, readAt: Date): Date {
    if (answeredAt === undefined) {
        return readAt;
    }

    const age = typeof answeredAt === "number" ? readAt.getTime() - answeredAt : Number.NaN;

    if (!(age >= 0 && age <= APPROVAL_TIMEOUT_MS)) {
        log.warn({ answeredAt }, "approval window replied with an answer time it cannot have: count from now");
        return readAt;
    }

    return new Date(answeredAt);
}

export interface ApprovalRequest {
    client: ClientIdentity;
    provider: GateProvider;
    account: { id: string; name: string; label?: string };
    /** What the window says will be shared, decided before it opens. */
    tokenKind: TokenKind;
}

export type Approver = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export interface GateApproveReply {
    decision: "allow" | "deny";
    rememberSeconds?: number;
    /** The chosen id of `HOW_LONG`; absent from an app older than `rememberSpans`. */
    rememberSpan?: string;
    /** The moment of the person's answer, in milliseconds since 1970. */
    answeredAt?: number;
    method?: string;
    reason?: string;
}

function isGateApproveReply(value: unknown): value is GateApproveReply {
    return typeof value === "object" && value !== null && "decision" in value;
}

function asMethod(value: string | undefined): ApprovalMethod {
    return value === "touch-id" || value === "password" ? value : "none";
}

/**
 * Ask GenesisTools.app to show the approval window and run Touch ID.
 *
 * Every failure is a deny with a reason. The app being absent, a timeout, or a reply the client
 * cannot read must never fall through to "allowed": the gate exists to make a silent grant
 * impossible.
 */
export const appApprover: Approver = async (request) => {
    const outcome = await genesisAppRpc<GateApproveReply>(
        "gate.approve",
        {
            client: request.client,
            provider: request.provider,
            account: request.account,
            tokenKind: request.tokenKind,
            rememberSpans: HOW_LONG,
            rememberChoicesSeconds: REMEMBER_CHOICES_SECONDS,
        },
        { timeoutMs: APPROVAL_TIMEOUT_MS, isResult: isGateApproveReply }
    );

    if (!outcome.ok) {
        log.warn({ error: outcome.error, client: request.client.name }, "approval window did not answer");
    }

    return decisionFromReply(outcome);
};

/**
 * The window's reply as a decision, the part of the native flow that decides anything. Only an
 * exact `"allow"` allows; everything else (no app, a timeout, a non-JSON or unknown-shape reply, a
 * cancel, a failed Touch ID) is a deny with its reason. A remember duration the window never
 * offered (`REMEMBER_CHOICES_SECONDS`) is treated as "allow once", so a malformed reply can never
 * mint a grant longer than Martin chose.
 */
export function decisionFromReply(
    outcome: GenesisAppRpcOutcome<GateApproveReply>,
    now: Date = new Date()
): ApprovalDecision {
    if (!outcome.ok) {
        return { decision: "deny", reason: `${outcome.error.code}: ${outcome.error.message}` };
    }

    if (outcome.result.decision !== "allow") {
        return { decision: "deny", reason: outcome.result.reason ?? "denied in the approval window" };
    }

    if (outcome.result.rememberSpan !== undefined) {
        const answeredAt = answerMoment(outcome.result.answeredAt, now);

        return allowForSpan(outcome.result.rememberSpan, asMethod(outcome.result.method), answeredAt);
    }

    const asked = outcome.result.rememberSeconds;
    const offered = (REMEMBER_CHOICES_SECONDS as readonly number[]).includes(asked ?? Number.NaN);

    if (asked !== undefined && asked !== 0 && !offered) {
        log.warn({ rememberSeconds: asked }, "approval window replied with a duration it never offered: allow once");
    }

    return {
        decision: "allow",
        rememberSeconds: offered && asked !== undefined ? asked : 0,
        method: asMethod(outcome.result.method),
    };
}
