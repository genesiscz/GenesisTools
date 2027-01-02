/**
 * The dialog that asks a person for a yes, as a question of the `person` area. Pure: every word comes from the
 * request, and only "today or another day" of a time looks at the clock (`now`).
 */
import type { NoticeInput } from "@genesiscz/utils/genesis-tools/areas/person/request";
import { aiConsentRevokeCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { sourcesWords, startedByWords } from "./facts";
import { type ConsentAccount, type ConsentRequest, HOW_LONG, type HowLong, type StoppedAccount } from "./types";

const PROVIDER_WORDS: Record<string, string> = {
    "anthropic-sub": "Claude",
    "openai-sub": "Codex",
    "grok-sub": "Grok",
};

export const HOW_LONG_TITLES: Record<HowLong, string> = {
    once: "Just this once",
    "1h": "For 1 hour",
    "2h": "For 2 hours",
    "4h": "For 4 hours",
    "8h": "For 8 hours",
    today: "Today until midnight",
    "1d": "For 1 day",
    "3d": "For 3 days",
    "7d": "For 7 days",
    "30d": "For 30 days",
    always: "Always",
};

/** The most rows one question takes. */
const MAX_ROWS = 40;
/** More accounts with an expired plan than this are one row. */
const MAX_EXPIRED_ROWS = 3;
const EXPIRED_ROW = "expired-plans";

/** Two significant figures: the number is a guess, so no more. */
function roughly(tokens: number): string {
    return Number(tokens.toPrecision(2)).toLocaleString("en-US");
}

function tokensWords(guess: ConsentRequest["guess"]): string {
    if (!guess) {
        return "tokens not known yet";
    }

    if (guess.from === "counted") {
        return `about ${roughly(guess.tokens)} tokens`;
    }

    const runs = guess.runs ?? 5;
    return `about ${roughly(guess.tokens)} tokens (as its last ${runs === 1 ? "run" : `${runs} runs`})`;
}

/**
 * "3 notes, 2 mails, about 960 tokens": what goes out, and how much. A text that does not exist yet, with nothing
 * counted, says only what kind of thing goes out ("new mails").
 */
function sendsLine({ sends, guess }: ConsentRequest): string {
    const counted = sourcesWords(sends.sources);
    const kinds = "later" in sends.text ? sends.sources.map((source) => source.many).join(", ") : "";
    const what = counted ?? (kinds || null);
    const tokens = counted === null && kinds && guess === null ? null : tokensWords(guess);
    const words = [what, tokens].filter((part) => part !== null).join(", ");
    return `${words[0].toUpperCase()}${words.slice(1)}`.slice(0, 500);
}

const TURNS = "The ticked accounts are used in turn: the first until its limit, then the next.";
const TAKE_BACK = `You take a yes back in Settings, AI usage, AI accounts, or with ${aiConsentRevokeCommand()}.`;

function dollars(amount: number): string {
    return `$${amount.toFixed(2)}`;
}

/** Local time of day, with the date when it is another day. */
export function clockTime(iso: string, now: Date): string {
    const at = new Date(iso);
    const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    return at.toDateString() === now.toDateString()
        ? time
        : `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}

function stoppedLine(stopped: StoppedAccount, now: Date): string {
    if (stopped.why === "plan") {
        return "Its plan is expired";
    }

    if (stopped.why === "login") {
        return "Needs a new login";
    }

    return stopped.until
        ? `At its limit until ${clockTime(stopped.until, now)}`
        : "At its limit, when it ends is not known";
}

/** The one model every account would answer with, when none of them offers a pick; else null. */
function sharedModel(accounts: readonly ConsentAccount[]): string | null {
    const titles = new Set(accounts.flatMap((account) => account.models.map((model) => model.title)));
    return titles.size === 1 && accounts.every((account) => account.models.length === 1) ? [...titles][0] : null;
}

/** `model` is the title the row says; null for an account with a menu (the menu says it) or one that cannot work. */
function accountDetail(account: ConsentAccount, model: string | null, now: Date): string | null {
    const parts = [
        model,
        account.costs === "money" && account.usd
            ? `Costs real money: about ${dollars(account.usd.about)}, and it stops near ${dollars(account.usd.cap)} for this yes`
            : null,
        account.stopped ? stoppedLine(account.stopped, now) : account.room,
    ].filter((part): part is string => Boolean(part));
    return parts.length ? parts.join(". ").slice(0, 500) : null;
}

function costLine(accounts: readonly ConsentAccount[]): string {
    if (accounts.every((account) => account.costs === "plan")) {
        return "In your plan, no money";
    }

    return accounts.every((account) => account.costs === "money")
        ? "Costs real money, see each account"
        : "Your plans cost no money. Some accounts below cost real money";
}

export function providerWord(accounts: readonly Pick<ConsentAccount, "provider">[]): string {
    const words = new Set(accounts.map((account) => PROVIDER_WORDS[account.provider] ?? "AI"));
    return words.size === 1 ? [...words][0] : "AI";
}

/** The question after a stop: which account, until when, and what is not finished. */
function stoppedReason(request: ConsentRequest, stopped: StoppedAccount[], now: Date): string {
    const lines = stopped.map((account) => {
        const name = request.accounts.find((entry) => entry.id === account.id)?.name ?? "An account";
        if (account.why === "plan") {
            return `The plan of "${name}" is expired.`;
        }

        if (account.why === "login") {
            return `"${name}" needs a new login.`;
        }

        return account.until
            ? `"${name}" is at its limit until ${clockTime(account.until, now)}.`
            : `"${name}" is at its limit, when it ends is not known.`;
    });
    return [...lines, `Not finished yet: ${request.purpose}`].join("\n");
}

function stoppedTitle(word: string, stopped: readonly StoppedAccount[]): string {
    const all = (why: StoppedAccount["why"]) => stopped.every((account) => account.why === why);
    if (all("login")) {
        return `Your ${word} account needs a new login`;
    }

    if (all("plan")) {
        return `Your ${word} plan is expired`;
    }

    return stopped.some((account) => account.why === "limit")
        ? `Your ${word} account is at its limit`
        : `Your ${word} account cannot be used`;
}

export function consentNotice(request: ConsentRequest, now: Date = new Date()): NoticeInput {
    const { use, accounts, why } = request;
    const word = providerWord(accounts);
    let title = `${use.toolTitle} wants to use your ${word} account`;
    let reason = request.purpose;
    if (why.kind === "stopped") {
        title = stoppedTitle(word, why.accounts);
        reason = stoppedReason(request, why.accounts, now);
    }

    const ticked = new Set(
        accounts
            .filter((account) => account.costs === "plan" && !account.stopped && request.ticked.includes(account.id))
            .map((account) => account.id)
    );
    const position = (account: ConsentAccount) =>
        ticked.has(account.id) ? request.ticked.indexOf(account.id) : Number.MAX_SAFE_INTEGER;
    const expired = accounts.filter((account) => account.stopped?.why === "plan");
    const folded = expired.length > MAX_EXPIRED_ROWS ? expired : [];
    const rows: NonNullable<NoticeInput["rows"]> = accounts
        .filter((account) => !folded.includes(account))
        .sort((a, b) => position(a) - position(b))
        .slice(0, folded.length ? MAX_ROWS - 1 : MAX_ROWS)
        .map((account) => {
            // An expired plan or a dead login uses no model. One at a limit takes its turn when the limit ends.
            const usable = !account.stopped || account.stopped.why === "limit";
            const pickable = usable && account.models.length > 1;
            const detail = accountDetail(account, usable && !pickable ? account.models[0].title : null, now);
            return {
                id: account.id,
                title: account.name.slice(0, 200),
                ...(detail ? { detail } : {}),
                ticked: ticked.has(account.id),
                available: !account.stopped,
                ...(usable ? {} : { selectable: false }),
                ...(pickable ? { choice: { label: "Model", options: account.models } } : {}),
            };
        });
    if (folded.length) {
        rows.push({
            id: EXPIRED_ROW,
            title: `${folded.length} accounts with an expired plan`,
            detail: folded
                .map((account) => account.name)
                .join(", ")
                .slice(0, 500),
            ticked: false,
            available: false,
            selectable: false,
        });
    }

    const cap = Math.max(0, ...accounts.map((account) => (account.costs === "money" ? (account.usd?.cap ?? 0) : 0)));
    const hasMoney = accounts.some((account) => account.costs === "money");
    // "Always" for a paid account too: its yes ends at the cap, whatever its length.
    const remember = HOW_LONG.map((howLong) => ({
        id: howLong,
        title: hasMoney ? `${HOW_LONG_TITLES[howLong]}, up to about ${dollars(cap)}` : HOW_LONG_TITLES[howLong],
    }));

    const model = sharedModel(accounts);
    const { text } = request.sends;
    const later = "later" in text ? text.later : null;

    return {
        kind: "notice",
        id: request.id,
        title: title.slice(0, 200),
        reason,
        fields: [
            { label: "Asked by", value: startedByWords(request.startedBy).slice(0, 500) },
            { label: "Yes is for", value: `${use.toolTitle}: ${use.covers}`.slice(0, 500) },
            ...(use.notCovered.length ? [{ label: "Not for", value: use.notCovered.join(", ").slice(0, 500) }] : []),
            { label: "Sends", value: sendsLine(request) },
            ...(later ? [{ label: "The text", value: later }] : []),
            ...(model ? [{ label: "Model", value: model }] : []),
            { label: "Cost", value: costLine(accounts) },
        ],
        ...("file" in text ? { textFile: { title: "The text that is sent", ...text } } : {}),
        buttons: { confirm: "Use it", decline: "Not now" },
        rows,
        remember,
        footnote: rows.length > 1 ? `${TURNS} ${TAKE_BACK}` : TAKE_BACK,
        picture: "person.crop.circle",
        pictureAccent: "sparkles",
    };
}
