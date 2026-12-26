import type { QuestionItem } from "../questions";
import { answeredWith, type SharedVoice, type SharedVoiceMember, sharedVoiceOf, waitsElsewhere } from "./evidence";

/** A voice of a group, with its question as the record holds it now. */
export interface GroupMember extends SharedVoiceMember {
    readonly item?: QuestionItem;
}

/** What the question of one member has to say from now on. */
export interface SharedChange {
    readonly meeting: string;
    readonly question: string;
    readonly shared: SharedVoice | undefined;
    /** The answer elsewhere is new or was taken back, so this meeting has to compare its voice again. */
    readonly rerun?: boolean;
}

/** Whether a question can still ask: it is open, or it only waits for another one. */
function canAsk(item: QuestionItem | undefined): item is QuestionItem {
    return item !== undefined && (item.status === "suggested" || waitsElsewhere(item));
}

/** A clean clip teaches the voice of the person who is named, so such a question is worth more than a longer voice. */
const teaches = ({ item }: GroupMember) => Number(Boolean(item?.evidence?.cleanWindow));

/**
 * The question of a group that asks: the one that asks already, then one with a clean clip, then the voice with the most
 * speech.
 */
export function askerOf<M extends GroupMember & { readonly item: QuestionItem }>(open: readonly M[]): M | undefined {
    const asks = ({ item }: M) => Number(item.status === "suggested" && sharedVoiceOf(item) !== undefined);
    return open.toSorted(
        (a, b) =>
            asks(b) - asks(a) ||
            teaches(b) - teaches(a) ||
            b.seconds - a.seconds ||
            a.meeting.localeCompare(b.meeting) ||
            a.voice.localeCompare(b.voice)
    )[0];
}

/**
 * Which question of one group asks, and what the others wait for. The question that asks already goes on, so a new
 * meeting never moves it. Without one it is the voice with a clean clip and the most speech. A question that somebody
 * skipped or answered "somebody else" was a decision about its own meeting, and the next one asks.
 *
 * When the question that others wait for was answered with a person, they go on waiting: their next run compares the
 * voice again and either knows the person or asks (`refreshVoiceQuestions`). `rerun` says whether that run comes at all.
 */
export function planGroup(
    members: readonly GroupMember[],
    options: { rerun: (meeting: string) => boolean }
): SharedChange[] {
    const voices = members
        .map(
            ({ item, meeting, voice, seconds }): SharedVoiceMember => ({
                meeting,
                voice,
                seconds,
                ...(item ? { question: item.id } : {}),
            })
        )
        .sort((a, b) => b.seconds - a.seconds || a.meeting.localeCompare(b.meeting) || a.voice.localeCompare(b.voice));
    const answers = new Map(
        members.flatMap(({ meeting, item }) => {
            const answer = item && answeredWith(item);
            return answer === undefined ? [] : [[`${meeting}/${item!.id}`, answer] as const];
        })
    );
    const changes: SharedChange[] = [];
    const open: Array<GroupMember & { item: QuestionItem }> = [];
    for (const member of members) {
        const { item, meeting } = member;
        if (!canAsk(item)) {
            continue;
        }

        const askedIn = sharedVoiceOf(item)?.askedIn;
        const answer = askedIn && answers.get(`${askedIn.meeting}/${askedIn.question}`);
        if (askedIn && answer !== undefined && options.rerun(meeting)) {
            changes.push({
                meeting,
                question: item.id,
                shared: { voices, askedIn: { ...askedIn, answer } },
                ...(askedIn.answer === answer ? {} : { rerun: true }),
            });
        } else {
            open.push({ ...member, item });
        }
    }

    const asker = askerOf(open);
    for (const { item, meeting } of open) {
        const own = asker?.item === item;
        // The name that an answer gave here goes when the answer goes, and only a run takes it away.
        const lost = sharedVoiceOf(item)?.askedIn?.answer !== undefined && options.rerun(meeting);
        changes.push({
            meeting,
            question: item.id,
            shared: { voices, ...(own ? {} : { askedIn: { meeting: asker!.meeting, question: asker!.item.id } }) },
            ...(lost ? { rerun: true } : {}),
        });
    }

    return changes;
}
