import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { logger } from "@genesiscz/utils/logger";
import { AiConfigStore } from "../config/AiConfigStore";
import { assertPersonConsent, type PersonConsent } from "./consent";
import { findRecordingBySha, getRecording, noteSendsOfRecording, type VoiceRecording } from "./recordings";
import { getLearnedVoice, noteSendsOfVoice } from "./store";
import type { LearnedVoice, Send, SendSubjectRef, VoiceLearner } from "./types";

/**
 * Some sound goes to a service only after its own yes: a recording with lines of meetings, and a voice whose recording is
 * older than the library. The yes holds for one recording (or voice), one site and one account, and it can be taken back.
 */

export type SendSubject = { kind: "recording"; record: VoiceRecording } | { kind: "voice"; voice: LearnedVoice };

export interface SendTarget {
    site: string;
    accountId: string;
    accountName: string;
}

/** What the person is asked, in the words that each surface shows. */
export interface SendQuestion {
    subject: SendSubjectRef["kind"];
    id: string;
    site: string;
    accountId: string;
    title: string;
    text: string;
    confirm: string;
    decline: string;
}

/** The sound itself, or the codes of a voice, which go with each sentence and can be turned back into sound. */
export type SentThing = "sound" | "codes";

export class SendNotAllowed extends Error {
    constructor(readonly question: SendQuestion) {
        super(`${question.text} Nobody said yes to that yet, so nothing was sent.`);
        this.name = "SendNotAllowed";
    }
}

export const refOf = (subject: SendSubject): SendSubjectRef =>
    subject.kind === "recording"
        ? { kind: "recording", id: subject.record.id }
        : { kind: "voice", id: subject.voice.id };

export const subjectOfRef = ({ kind, id }: SendSubjectRef): SendSubject =>
    kind === "recording" ? { kind, record: getRecording(id) } : { kind, voice: getLearnedVoice(id) };

/** The recording of the library that a voice came from, else the voice itself: nothing else says where it was recorded. */
export function subjectOfVoice(voice: LearnedVoice): SendSubject {
    const { id, sha256 } = voice.recording;
    let record: VoiceRecording | undefined;

    if (id) {
        try {
            record = getRecording(id);
        } catch (error) {
            // The same bytes can be in the library under another id.
            logger.debug({ error, recording: id }, "[voices] the recording of the voice cannot be read by its id");
        }
    }

    record ??= findRecordingBySha(sha256);
    return record ? { kind: "recording", record } : { kind: "voice", voice };
}

/** The recording of the library that this file or id is, if it is one. */
export async function keptRecordingOf({
    recording,
    from,
}: {
    recording: string;
    from?: string;
}): Promise<VoiceRecording | undefined> {
    return from ? getRecording(from) : findRecordingBySha(await sha256FileAsync(recording));
}

/** False: the consent to learn or to copy is all it takes. */
export const needsSendYes = (subject: SendSubject): boolean =>
    subject.kind === "voice" || subject.record.source.kind === "meetings";

export const sendsOf = (subject: SendSubject): readonly Send[] =>
    (subject.kind === "recording" ? subject.record.sends : subject.voice.sends) ?? [];

export const maySend = (subject: SendSubject, { site, accountId }: Pick<SendTarget, "site" | "accountId">): boolean =>
    !needsSendYes(subject) || sendsOf(subject).some((send) => send.site === site && send.accountId === accountId);

function factsOf(subject: SendSubject, thing: SentThing): string {
    const seconds = Math.round(subject.kind === "recording" ? subject.record.seconds : subject.voice.recording.seconds);
    const source = subject.kind === "recording" ? subject.record.source : null;
    const meetings = source?.kind === "meetings" ? new Set(source.pieces.map((piece) => piece.meeting)).size : 0;
    const from = meetings > 0 ? `, with lines from ${meetings} ${meetings === 1 ? "meeting" : "meetings"}` : "";
    const name = subject.kind === "voice" ? ` "${subject.voice.name}"` : "";
    const goes =
        thing === "sound"
            ? `What goes: ${seconds} seconds of sound${from}.`
            : `What goes with each sentence: the codes of the voice${name}, which can be turned back into sound. They hold ${seconds} seconds of sound${from}.`;
    const unknown =
        subject.kind === "voice" ? " It is older than the library, so nobody knows where it was recorded." : "";
    return `${goes}${unknown}`;
}

export function sendQuestion({
    subject,
    thing,
    to,
}: {
    subject: SendSubject;
    thing: SentThing;
    to: SendTarget;
}): SendQuestion {
    const { kind, id } = refOf(subject);
    return {
        subject: kind,
        id,
        site: to.site,
        accountId: to.accountId,
        title: `Send it to ${to.site}?`,
        text: `${factsOf(subject, thing)} To: ${to.site}, with your account "${to.accountName}".`,
        confirm: `Send it to ${to.site}`,
        decline: "Keep it here",
    };
}

export async function accountNameOf(accountId: string): Promise<string> {
    return (await AiConfigStore.readOnly()).account(accountId)?.name ?? accountId;
}

/** Who would get the sound of a new voice. Null: the learner works on this Mac. */
async function targetOf(learner: VoiceLearner): Promise<SendTarget | null> {
    if (!learner.sendsTo) {
        return null;
    }

    if (!learner.account) {
        throw new Error(`${learner.title} does not say which account it uses, so nothing is sent.`);
    }

    const { id, name } = await learner.account();
    return { site: learner.sendsTo, accountId: id, accountName: name };
}

/** What has to be asked before this learner gets this recording, and the account that a yes holds for. */
export async function recordingSend(
    record: VoiceRecording | undefined,
    learner: VoiceLearner
): Promise<{ question: SendQuestion | null; accountId?: string }> {
    const subject: SendSubject | null = record ? { kind: "recording", record } : null;

    if (!subject || !needsSendYes(subject)) {
        return { question: null };
    }

    const to = await targetOf(learner);

    if (!to) {
        return { question: null };
    }

    const question = maySend(subject, to) ? null : sendQuestion({ subject, thing: "sound", to });
    return { question, accountId: to.accountId };
}

/** Throws unless the sound may go. It answers the account that the yes names, so no other one gets the sound. */
export async function assertMaySendRecording(
    record: VoiceRecording | undefined,
    learner: VoiceLearner
): Promise<string | undefined> {
    const { question, accountId } = await recordingSend(record, learner);

    if (question) {
        throw new SendNotAllowed(question);
    }

    return accountId;
}

function writeSends(subject: SendSubject, sends: Send[]): void {
    if (subject.kind === "recording") {
        noteSendsOfRecording(subject.record.id, sends);
        return;
    }

    noteSendsOfVoice(subject.voice.id, sends);
}

/** Only a person gives a yes: `personConsent` makes none for an agent. */
export function allowSend(
    { subject: kind, id, site, accountId }: Pick<SendQuestion, "subject" | "id" | "site" | "accountId">,
    consent: PersonConsent
): void {
    assertPersonConsent(consent, site);
    const subject = subjectOfRef({ kind, id });
    const others = sendsOf(subject).filter((send) => send.site !== site || send.accountId !== accountId);
    writeSends(subject, [...others, { site, accountId, at: consent.at }]);
}

/** Anybody may take a yes back. Without a site or an account, each one of them goes. */
export function takeBackSend(ref: SendSubjectRef, { site, accountId }: { site?: string; accountId?: string } = {}) {
    const subject = subjectOfRef(ref);
    const all = sendsOf(subject);
    const kept = all.filter((send) => (site && send.site !== site) || (accountId && send.accountId !== accountId));

    if (kept.length < all.length) {
        writeSends(subject, kept);
    }

    return all.length - kept.length;
}

/** What a copy on a rented GPU still needs before its codes go. `gone`: what the yes was stored with is not here. */
export async function copySend(
    copyId: string
): Promise<{ kind: "allowed" } | { kind: "ask"; question: SendQuestion } | { kind: "gone" }> {
    const copy = getLearnedVoice(copyId);
    const gate = copy.rented?.gate;

    if (!gate) {
        return { kind: "allowed" };
    }

    let subject: SendSubject;

    try {
        subject = subjectOfRef(gate);
    } catch (error) {
        logger.warn({ error, gate }, "[voices] what the yes of a copy was stored with cannot be read");
        return { kind: "gone" };
    }

    const to = { site: copy.consent.sendsTo ?? "the rented GPU", accountId: copy.rented?.accountId ?? "" };

    if (maySend(subject, to)) {
        return { kind: "allowed" };
    }

    const accountName = await accountNameOf(to.accountId);
    return { kind: "ask", question: sendQuestion({ subject, thing: "codes", to: { ...to, accountName } }) };
}
