/**
 * What the chat integrations share: who speaks to whom, the lines before and after, the question to the model and the
 * page of one read. Each one brings a reader of its own copy on this Mac. A message has no field for a task, so each line
 * of a named chat is a "maybe" for the model.
 */
import type {
    Blocked,
    Finding,
    NamesAsk,
    ReadContext,
    ReadPage,
    Thing,
} from "@genesiscz/utils/work/integrations/types";

/** A pasted log is no ask, and its first words say what it is. */
const TEXT_MAX = 1_500;
/** So many messages stand beside the first and the last line of a chat in a page. */
const BESIDE = 3;

export const CHAT_TASK = `Each row is a chat message, and "place" is its chat.
mine is true when somebody asks the owner to do a thing, or the owner promises to do a thing, and it is still to do.
mine is false for thanks, news, small talk, a wish, a question that needs only an answer in the chat, a thing that only made sense at that moment ("call me now"), a task of another person, a request to a group that does not name the owner, and a thing that a later message shows as done or as not needed. When in doubt, mine is false.`;
/** A title that repeats the message is not taken (`repeatsWords`), so the model is told. */
export const PRIVATE_CHAT_TASK = `${CHAT_TASK}
The messages are private: write the title in words of your own, and repeat no part of a message in it.`;

export interface ChatPlace {
    id: string;
    /** Unique among the chats of this Mac: the owner names a chat by it. */
    name: string;
    /** One other person and nobody else. */
    direct: boolean;
    /** null: the copy does not say how many are in it. */
    people: number | null;
}

export interface ChatLine<C extends ChatPlace = ChatPlace> {
    row: number;
    id: string;
    chat: C;
    /** null: the copy kept no name. */
    who: string | null;
    mine: boolean;
    mentionsMe: boolean;
    /** null: the text was not opened, because no model reads it. */
    text: string | null;
    at: string;
}

/** The chats a reader lists also when they are silent: by the name the owner gave, or by the id that has it. */
export interface ChatKeep {
    names: ReadonlySet<string>;
    ids: ReadonlySet<string>;
}

export const isKept = (keep: ChatKeep | undefined, { id, name }: Pick<ChatPlace, "id" | "name">) =>
    keep !== undefined && (keep.ids.has(id) || keep.names.has(name));

export interface ChatReader<C extends ChatPlace = ChatPlace> {
    /** The name of the owner. */
    me: string | null;
    lastRow: number;
    /**
     * What stands at a row. A copy that was made again or restored can give a row to another message, and then the saved
     * row is no position. Absent: the rows of this copy are never given twice.
     */
    markAt?(row: number): string | null;
    /** The chats somebody wrote in lately, and the ones in `keep` also when they are silent. No message is opened. */
    chats(keep?: ChatKeep): C[];
    /** In the order of the rows. `opens` false: the text stays closed and each line has null. */
    lines(ask: { chats: readonly C[]; row: number; from: Date; limit: number; opens: boolean }): ChatLine<C>[];
    beside(line: ChatLine<C>, side: "before" | "after", limit: number): ChatLine<C>[];
    /** Absent: this copy does not say which message was edited. */
    edits?: {
        /** The newest edit in the copy, as a number that only grows. */
        last: number;
        /** The lines up to `row` that were edited after `edited`, in the order of the edits. */
        after(ask: {
            chats: readonly C[];
            row: number;
            edited: number;
            from: Date;
            limit: number;
        }): { edited: number; line: ChatLine<C> }[];
    };
    close(): void;
}

export interface ChatCursor {
    row: number;
    mark?: string;
    /** Each edit up to here was looked at. */
    edited?: number;
}

export type ChatRaw<C extends ChatPlace = ChatPlace> = ChatLine<C> & {
    me: string | null;
    before?: string;
    after?: string;
};

const hashOf = (id: string) => new Bun.CryptoHasher("sha256").update(id).digest("hex");
const marked = (name: string, hash: string, length: number) => `${name || "A chat"} (${hash.slice(0, length)})`;

/**
 * Two chats with one name would let a yes for the one open the other, so both then carry a mark of their id. No two of
 * these are equal, also when a chat is called what another one got with its mark.
 */
export function uniqueNames<T extends { id: string }>(chats: readonly T[], shown: (chat: T) => string): string[] {
    const hashes = chats.map(({ id }) => hashOf(id));
    let names = chats.map((chat) => shown(chat).replace(/\s+/g, " ").trim());

    // The mark grows in each further round, so also two ids that share its start come apart.
    for (let length = 6; ; length += 6) {
        const times = new Map<string, number>();

        for (const name of names) {
            times.set(name, (times.get(name) ?? 0) + 1);
        }

        if (names.every((name) => name !== "" && times.get(name) === 1)) {
            return names;
        }

        names = names.map((name, index) =>
            name !== "" && times.get(name) === 1 ? name : marked(name, hashes[index] ?? "", length)
        );
    }
}

type ChatNames = Pick<ReadContext<unknown, unknown>, "named" | "bound">;

/**
 * The chats of a reader under the names the owner gave. A name belongs to the chat that had it when he gave it (`bound`,
 * by name): that chat answers to it whatever it is called now, and another chat of that name never does, also when the
 * first one is gone. A name without an id opens nothing.
 */
export function scopedChats<C extends ChatPlace>(
    chats: ChatReader<C>,
    { named, bound }: ChatNames
): {
    all: C[];
    /** The chats that a name of `named` opens. */
    answers: C[];
    /** The names whose chat is not there any more. */
    gone: string[];
} {
    const held = [...bound].filter(([name]) => named.has(name));
    const saved = new Map(held.map(([name, id]) => [id, name]));
    const listed = chats.chats({ names: named, ids: new Set(saved.keys()) });
    const taken = new Set([...bound.keys(), ...listed.map(({ name }) => name)]);
    const all = listed.map((chat) => {
        const own = saved.get(chat.id);

        if (own !== undefined) {
            return { ...chat, name: own };
        }

        if (!bound.has(chat.name)) {
            return chat;
        }

        const hash = hashOf(chat.id);
        let length = 6;

        while (length < hash.length && taken.has(marked(chat.name, hash, length))) {
            length += 6;
        }

        return { ...chat, name: marked(chat.name, hash, length) };
    });
    const there = new Set(listed.map(({ id }) => id));

    return {
        all,
        answers: all.filter(({ id }) => saved.has(id)),
        gone: held.filter(([, id]) => !there.has(id)).map(([name]) => name),
    };
}

/** The ids behind these names now (`ReadsSpec.idsOf`). It closes the chats, and it opens no message. */
export function chatIds<C extends ChatPlace>(
    chats: ChatReader<C> | Blocked,
    { names, bound }: NamesAsk
): ReadonlyMap<string, string> | Blocked {
    if ("kind" in chats) {
        return chats;
    }

    try {
        const { all } = scopedChats(chats, { named: names, bound });
        return new Map(all.filter(({ name }) => names.has(name)).map(({ name, id }) => [name, id]));
    } finally {
        chats.close();
    }
}

const clip = (text: string) => (text.length <= TEXT_MAX ? text : `${text.slice(0, TEXT_MAX - 1)}…`);

/** "Petr to the owner: …", so the model knows whom "you" means. */
export function spoken({ who, mine, mentionsMe, chat, text }: ChatLine, me: string | null): string {
    const owner = me === null ? "the owner" : `the owner ${me}`;
    const from = mine ? owner : (who ?? "somebody");
    const group = chat.people === null ? "a group" : `a group of ${chat.people}`;
    const to = chat.direct
        ? mine
            ? chat.name
            : owner
        : mine
          ? group
          : `${group} with ${owner}${mentionsMe ? " (it mentions the owner)" : ""}`;
    return clip(`${from} to ${to}: ${text ?? ""}`);
}

/** With `toMeOnly` no model reads what a group says without a mention of the owner, also not as context. */
const notForHim = ({ chat, mentionsMe }: ChatLine, toMeOnly: boolean) => toMeOnly && !chat.direct && !mentionsMe;

export function chatFindings<C extends ChatPlace>(
    raw: ChatRaw<C> | null,
    rules: {
        /** In a group, only the lines that mention the owner go to the model. */
        toMeOnly?: boolean;
        /** False for a personal chat: no quote of it stands in an item. */
        quotes: boolean;
        link(line: ChatLine<C>): string | null;
        /** The source's own id of the message. Default: chat and message. */
        idOf?(line: ChatLine<C>): string;
    }
): Finding<never>[] {
    // An empty text is a picture or a file with no words; null is a line that nobody opened.
    if (raw === null || raw.text === "") {
        return [];
    }

    const { chat, who, mine, text, at, me, before, after } = raw;
    const id = rules.idOf?.(raw) ?? `${chat.id}/${raw.id}`;

    if (notForHim(raw, rules.toMeOnly === true)) {
        return [{ kind: "withheld", id, why: "another-person" }];
    }

    const name = who ?? (mine ? me : null);
    return [
        {
            kind: "maybe",
            id,
            text: text === null ? "" : spoken(raw, me),
            ...(rules.quotes ? {} : { title: `Message in ${chat.name}`, unquoted: true }),
            ...(before !== undefined ? { before } : {}),
            ...(after !== undefined ? { after } : {}),
            said: {
                who: name === null ? null : { name, self: mine },
                place: chat.name,
                quote: rules.quotes ? text : null,
                link: rules.link(raw),
                remote: null,
                at,
            },
        },
    ];
}

/** The first line of a chat gets what stood before it, and the last one what came after it. */
function withContext<C extends ChatPlace>(
    chats: ChatReader<C>,
    lines: readonly ChatLine<C>[],
    toMeOnly: boolean
): ChatRaw<C>[] {
    const byChat = Map.groupBy(lines, ({ chat }) => chat.id);
    const words = (line: ChatLine<C> | undefined, side: "before" | "after") => {
        const beside = line === undefined || line.text === null ? [] : chats.beside(line, side, BESIDE);
        return beside
            .filter((one) => !notForHim(one, toMeOnly))
            .map((one) => spoken(one, chats.me))
            .join("\n");
    };
    const context = new Map<ChatLine<C>, Pick<ChatRaw<C>, "before" | "after">>();

    for (const ofChat of byChat.values()) {
        const sorted = ofChat.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
        const [first, last] = [sorted[0], sorted.at(-1)];
        const [before, after] = [words(first, "before"), words(last, "after")];

        if (first !== undefined && before !== "") {
            context.set(first, { before });
        }

        if (last !== undefined && after !== "") {
            context.set(last, { ...context.get(last), after });
        }
    }

    return lines.map((line) => ({ ...line, me: chats.me, ...context.get(line) }));
}

/**
 * One read. Each chat that nobody named is one thing with its name only, so the owner can pick it. With no model
 * (`model` "none") a personal source opens no text and keeps its position, so the lines wait for a reader.
 */
export function chatPage<C extends ChatPlace>(
    chats: ChatReader<C>,
    ask: ChatNames & {
        cursor: ChatCursor | null;
        from: Date;
        limit: number;
        personal: boolean;
        model: ReadContext<unknown, unknown>["model"];
        /** As `chatFindings` has it, for the lines around the ones that are read. */
        toMeOnly?: boolean;
    }
): ReadPage<ChatCursor, ChatRaw<C> | null> {
    const { cursor, from, named, limit, personal, model, toMeOnly = false } = ask;
    const markAt = (row: number) => chats.markAt?.(row) ?? null;
    const position = (row: number, edited: number | undefined): ChatCursor => {
        const mark = markAt(row);
        return { row, ...(mark !== null ? { mark } : {}), ...(edited !== undefined ? { edited } : {}) };
    };
    // A copy that was made anew counts its rows from the start again. A row that holds another message, or none, says
    // so. A deleted message says it too, and then what is filed already makes nothing.
    const other = (saved: ChatCursor) => saved.mark !== undefined && markAt(saved.row) !== saved.mark;
    const saved = cursor !== null && cursor.row <= chats.lastRow && !other(cursor) ? cursor : null;
    const row = saved?.row ?? 0;
    const { all, answers, gone } = scopedChats(chats, ask);
    const offered: Thing<ChatCursor, null>[] = all
        .filter(({ name }) => !named.has(name))
        .map(({ id, name }) => ({
            id,
            after: position(row, saved?.edited),
            scope: name,
            at: from.toISOString(),
            raw: null,
        }));
    const thingOf = (raw: ChatRaw<C>, after: ChatCursor) => ({
        id: `${raw.chat.id}/${raw.id}`,
        after,
        scope: raw.chat.name,
        at: raw.at,
        raw,
    });
    // Only "to me" keeps a line from the model for a reason that an edit can take away: the owner was not mentioned yet.
    const looksAtEdits = toMeOnly && saved?.edited !== undefined;
    const edits = looksAtEdits
        ? (chats.edits?.after({ chats: answers, row, edited: saved.edited ?? 0, from, limit }) ?? [])
        : [];
    const moreEdits = edits.length === limit;
    const edited = moreEdits ? edits.at(-1)?.edited : chats.edits?.last;
    const nowToHim = edits.filter(({ line }) => !line.chat.direct && line.mentionsMe);
    const opens = !personal || model === "reads";
    // New lines wait until the edits are through, else the next page would take them for edits.
    const left = moreEdits ? 0 : limit - nowToHim.length;
    const lines = left > 0 ? chats.lines({ chats: answers, row, from, limit: left, opens }) : [];
    const mentioned = nowToHim.map(({ line }) => line);
    const read = [
        ...withContext(chats, mentioned, toMeOnly).map((raw, n) => thingOf(raw, position(row, nowToHim[n]?.edited))),
        ...withContext(chats, lines, toMeOnly).map((raw) => thingOf(raw, position(raw.row, edited))),
    ];
    const waits = personal && model === "none";
    const more = !waits && lines.length === left;
    const last = lines.at(-1)?.row ?? row;

    return {
        kind: "page",
        things: [...offered, ...read],
        unreadable: [],
        end: waits ? null : position(more ? last : Math.max(last, chats.lastRow), edited),
        more,
        gone,
    };
}
