import { ACCOUNT_PROVIDER_ALIASES } from "@genesiscz/utils/ai/providers/alias-list";
import { logger } from "@genesiscz/utils/logger";
import { videoSettingsSchema } from "@genesiscz/utils/video/types";
import { z } from "zod";

/** The providers a widget row can name: every harness, plus "unknown" for a row nothing claimed. */
const WIDGET_PROVIDERS = [...ACCOUNT_PROVIDER_ALIASES, "unknown"] as const;

export const widgetTargetSchema = z.object({
    hostId: z.literal("local").default("local"),
    provider: z.enum(WIDGET_PROVIDERS),
    sessionId: z.string().min(1),
    sourceHome: z.string().default(""),
    cwd: z.string().default(""),
});
export type WidgetTarget = z.infer<typeof widgetTargetSchema>;
export function widgetSessionKey(target: WidgetTarget): string {
    return [target.hostId, target.provider, target.sessionId, target.sourceHome].map(encodeURIComponent).join(":");
}

/** The session id the item stores of `tools question` file a post under when no session sent it. */
export const EXTERNAL_SESSION_ID = "unknown";

/** Every post without a session is one row, whatever harness, home or folder it came from. */
export function canonicalWidgetTarget(target: WidgetTarget): WidgetTarget {
    return target.sessionId === EXTERNAL_SESSION_ID
        ? { ...target, provider: "unknown", sourceHome: "", cwd: "" }
        : target;
}

/** A saved key of a post without a session, written before those posts shared one row, names that row now. */
export function canonicalWidgetSessionKey(key: string): string {
    const target = parseWidgetSessionKey(key);
    return target?.sessionId === EXTERNAL_SESSION_ID ? widgetSessionKey(canonicalWidgetTarget(target)) : key;
}

export function parseWidgetSessionKey(key: string): WidgetTarget | undefined {
    try {
        const parts = key.split(":").map(decodeURIComponent);
        if (parts.length !== 4) {
            return undefined;
        }
        const [hostId, provider, sessionId, sourceHome] = parts;
        const result = widgetTargetSchema.safeParse({ hostId, provider, sessionId, sourceHome });
        return result.success ? result.data : undefined;
    } catch (error) {
        logger.debug({ error }, "Invalid widget session identity");
        return undefined;
    }
}

const PANEL_BACKGROUNDS = ["dark", "glass", "theme", "ember"] as const;

export const widgetPreferencesSchema = z.object({
    excludedKeys: z.array(z.string()).default([]),
    projects: z.array(z.string()).default([]),
    sessions: z.array(z.string()).default([]),
    showChanges: z.boolean().default(true),
    /** "Show the widget" in the Widget settings: the top and side panels exist only while it is on. */
    showWidget: z.boolean().default(false),
    placement: z.enum(["top", "side", "both"]).default("both"),
    side: z.enum(["left", "right"]).default("right"),
    topModules: z
        .array(z.string().regex(/^[a-z][a-z0-9-]{0,47}$/))
        .max(12)
        .default(["agents"]),
    sideGroups: z
        .array(z.array(z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)).max(12))
        .length(3)
        .default([["agents"], ["capture", "shelf"], ["focus", "voice", "tasks"]]),
    sideLayout: z.enum(["joined", "separated"]).default("joined"),
    sideStyle: z.enum(["modular", "classic"]).default("modular"),
    joinedEdges: z.boolean().default(true),
    sidePosition: z.number().min(0).max(1).default(0.5),
    /** The top bar's horizontal center: 0 is the left edge and 1 the right edge of the room the display leaves it. */
    topPosition: z.number().min(0).max(1).default(0.5),
    hoverPreviews: z.boolean().default(true),
    glassEffect: z.boolean().default(true),
    /**
     * The widget panel's own background: "dark" (solid near-black), "glass", "theme" (the app-wide theme) or "ember"
     * (warm near-black). Any name is read and kept, so a look that a newer build stored does not make the state
     * unreadable; the app shows the default for one it does not know. A write names one of these.
     */
    panelBackground: z.string().max(40).default("dark"),
    /** The hover list's rows show their waiting question under the session. */
    previewQuestion: z.boolean().default(true),
    display: z.string().default(""),
    providers: z.array(z.enum(WIDGET_PROVIDERS)).default([]),
    quietSeconds: z.number().int().min(3).max(300).default(15),
    voiceProvider: z.string().default("xai"),
    voiceAccount: z.string().nullable().optional(),
    voiceModel: z.string().nullable().optional(),
    voiceLanguage: z.string().default(""),
    /** Alert when a new decision reaches the inbox. */
    alertDecisions: z.boolean().default(true),
    /** Alert when a new answer or message reaches the inbox. */
    alertAnswers: z.boolean().default(true),
    /** The system sound an alert plays, by name; "none" plays no sound. */
    alertSound: z.string().trim().min(1).max(40).default("Glass"),
    /** Show the widget's own popup with an alert. */
    alertPopup: z.boolean().default(true),
    /** Show the question's summary in the alert popup. */
    alertSummary: z.boolean().default(true),
    /** Show a compact answer field instead of a footer button in the alert popup. */
    alertCompactAnswer: z.boolean().default(true),
    /** Show session rows or a newest-first feed of inbox entries in the hover list. */
    previewView: z.enum(["sessions", "items"]).default("sessions"),
    /** The agents hover list: only sessions that need you, or every active session too. */
    previewFilter: z.enum(["needs-you", "active"]).default("needs-you"),
    /** The agents hover list's order: waiting for you first, newest activity first, or by project. */
    previewSort: z.enum(["attention", "recent", "project"]).default("attention"),
    /**
     * Hours the hover list's Items view keeps the messages and answers already read, dimmed below the unread ones; 0
     * lists none. They never count in the badge, the unread count or an alert.
     */
    previewReadHours: z.number().int().min(0).max(168).default(24),
    /** The sound an answer or message plays; "same" uses `alertSound`, "none" plays no sound. */
    alertAnswerSound: z.string().trim().min(1).max(40).default("same"),
    /** Seconds the session that raised an alert flashes in the widget; 0 does not flash it. */
    alertFlashSeconds: z.number().int().min(0).max(30).default(5),
    /**
     * What a reply names as the item it answers ("Reply to: <title>"): the selected card, else the agent's newest item
     * ("selected-or-newest"); the selected card only; or nothing.
     */
    replyNames: z.enum(["selected-or-newest", "selected", "never"]).default("selected-or-newest"),
    /** Where a session inbox puts its reply composer: under the tabs, or below the list. */
    inboxComposer: z.enum(["top", "bottom"]).default("top"),
    /** A rail session bubble's tooltip: only while hover previews are off ("auto"), always, or never. */
    bubbleTooltip: z.enum(["auto", "always", "never"]).default("auto"),
    /** The rail's session bubbles: in the hover list's order ("list"), or each keeps its place ("stable"). */
    railOrder: z.enum(["list", "stable"]).default("list"),
    /** A click on a decision option: stages the pick to send later with others ("stage"), or sends it at once. */
    decisionClick: z.enum(["stage", "send"]).default("stage"),
    /** ⌘-click on an option (and ⌘-Return in a decision's own answer) does the other: sends while a click stages. */
    decisionCommandSwaps: z.boolean().default(true),
    /** Return in a decision's own answer field: stages the text as its note ("stage"), or sends it as the answer. */
    ownAnswerReturn: z.enum(["stage", "send"]).default("stage"),
    /**
     * Return on a staged decision's empty own answer field: sends the staged decision ("send"), asks first in a note
     * with Send ("confirm"), or only says the field is empty ("nothing").
     */
    ownAnswerEmptyReturn: z.enum(["send", "confirm", "nothing"]).default("send"),
    /**
     * An answer to an agent's own question dialog (an inbox item from a dialog record, such as Claude's
     * AskUserQuestion): press the option's key in the live dialog ("press"), or refuse and leave it to the terminal.
     */
    dialogAnswer: z.enum(["press", "refuse"]).default("press"),
    /** Width in points of the rail's hover list (the agents preview). */
    previewWidth: z.number().min(260).max(560).default(324),
    /**
     * An item opened in the hover list: the list grows wider and taller and stays so until it closes ("wide"), or
     * keeps its width ("same").
     */
    previewEntryWidth: z.enum(["wide", "same"]).default("wide"),
    tasks: z
        .object({
            /** How claimed handoffs appear when Tasks opens. An unset preference starts each handoff folded. */
            handoffs: z.enum(["folded", "expanded", "hidden"]).optional(),
            showTooltips: z.boolean().optional(),
        })
        .optional(),
    /**
     * The Usage module's own preferences. Optional with no default, so a state saved before the module keeps its
     * bytes; the widget reads a missing key as its default.
     */
    usage: z
        .object({
            /** The window an account's ring fills by while the module is collapsed: the week, or the 5 hours. */
            ringWindow: z.enum(["weekly", "session"]).optional(),
        })
        .optional(),
    /** When the widget starts with staged decisions, a popup lists them with Send now, until it is closed. */
    stagedReminder: z.boolean().default(true),
    /** Leaving the inbox with staged decisions: ask what to do ("ask"), keep them staged, or send them. */
    stagedOnLeave: z.enum(["ask", "keep", "send"]).default("ask"),
    /** Seconds before a successful send-and-close folds the panel; 0 keeps it open. */
    sendCloseSeconds: z.number().min(0).max(60).default(2.5),
    /** The newest-first feed, all entries of each session together, or one waiting-first list. */
    inboxGrouping: z.enum(["feed", "session", "list"]).default("feed"),
    inboxFeedRuns: z.enum(["session", "project"]).default("session"),
    inboxFeedHeaders: z.enum(["groups", "all"]).default("all"),
    /**
     * What marks the message or answer the widget shows as read: a click on its card ("click"), or also the panel
     * opening on it ("panel-open", the behaviour before 2026-11-25). "Mark all read" marks every item either way.
     */
    markReadOn: z.enum(["click", "panel-open"]).default("click"),
    /** The filter a session's inbox opens with: every entry ("all"), the inbox entries, or the decisions. */
    inboxFilter: z.enum(["all", "inbox", "decisions"]).default("all"),
    /** The filter the inbox of every session opens with: every entry ("all"), the ones that need you, or unread. */
    overviewFilter: z.enum(["all", "needs", "unread"]).default("all"),
    /**
     * An open decision in the inbox of every session shows its question's description (the item's `summary`) above its
     * options, as the alert popup does with `alertSummary`.
     */
    overviewSummary: z.boolean().default(true),
    /** The composer's microphone: records a voice note and puts its transcript in the field ("note"), or live dictation. */
    composerVoice: z.enum(["ask", "note", "live"]).default("ask"),
    /** Seconds the alert popup stays while the pointer is not on it; 0 keeps it until it is closed or answered. */
    alertPopupSeconds: z.number().int().min(0).max(60).default(7),
    /** A click outside the widget closes the alert popup. */
    alertPopupClickAway: z.boolean().default(false),
    /** Another alert while the popup is open: listed under the first ("list"), shown after it ("queue"), or replacing it. */
    alertPopupMany: z.enum(["list", "queue", "newest"]).default("list"),
    /** After a pick sent from the alert popup: stay in the popup with its result ("stay"), or open its session. */
    popupSendOpens: z.enum(["stay", "session"]).default("stay"),
    /** The alert sounds' volume, in percent of the system volume. */
    alertVolume: z.number().int().min(0).max(100).default(100),
    /** A decision answered outside the widget (an agent recorded the chat answer, or a reply was read) pops up. */
    autoDecisionPopup: z.boolean().default(true),
    /** Seconds that popup stays while the pointer is not on it; 0 keeps it until it is closed. */
    autoDecisionSeconds: z.number().int().min(0).max(60).default(5),
    /** The sound it plays: a system sound name, "same" for `alertSound`, or "none". */
    autoDecisionSound: z.string().trim().min(1).max(40).default("Tink"),
    /** Seconds a widget note stays before it fades; 0 keeps it until it is closed. A note with a button stays 10 s or more. */
    noteSeconds: z.number().int().min(0).max(60).default(6),
    /** A global shortcut opens and closes the widget from any app. */
    openShortcutEnabled: z.boolean().default(true),
    /** That shortcut: a Carbon virtual key code and modifier mask (GenesisKit `HotkeyChord`); ⌃⌥⌘W by default. */
    openShortcut: z
        .object({
            keyCode: z.number().int().min(0).max(255),
            modifiers: z.number().int().min(0).max(0xffff),
        })
        .default({ keyCode: 0x0d, modifiers: 0x1900 }),
    /**
     * A click on a file link in a card, a prompt or a transcript: a note in Genesis Markdown when it is installed and
     * any other file in its default app ("genesis-markdown"), every file in its default app, or a menu at the click.
     */
    fileLinkClick: z.enum(["genesis-markdown", "default-app", "ask"]).default("genesis-markdown"),
    /**
     * A decision card's Context section (the findings that lead to it): folded at the hub card's height with Show all
     * ("folded"), or open in full.
     */
    decisionContext: z.enum(["folded", "open"]).default("folded"),
    /** A decision card's Code section (the lines of each file it cites, read from disk): shown, or left out. */
    decisionCode: z.enum(["show", "hide"]).default("show"),
    /**
     * Where a decision card puts the agent's reason for its pick (the proposal, a lightbulb line): under the
     * recommended option ("option"), or above the options as the hub's Inbox card does ("above").
     */
    decisionProposal: z.enum(["option", "above"]).default("option"),
});

// Zod defaults also run inside partial objects; a patch must retain only supplied keys. A key the schema does not
// know is refused, so a misspelled write fails instead of being stripped while the write reports success.
export const widgetPreferencesPatchSchema = z.record(z.string(), z.unknown()).transform((input, context) => {
    const parsed = widgetPreferencesSchema
        .extend({ panelBackground: z.enum(PANEL_BACKGROUNDS).default("dark") })
        .partial()
        .strict()
        .safeParse(input);
    if (!parsed.success) {
        for (const issue of parsed.error.issues) {
            context.addIssue({ ...issue });
        }
        return z.NEVER;
    }
    return Object.fromEntries(Object.entries(parsed.data).filter(([key]) => Object.hasOwn(input, key))) as Partial<
        z.infer<typeof widgetPreferencesSchema>
    >;
});

const attachmentBase = {
    id: z.string().uuid(),
    name: z.string(),
    path: z.string(),
    sha256: z.string(),
};
export const widgetAssetSchema = z.discriminatedUnion("type", [
    z.object({
        ...attachmentBase,
        type: z.literal("image"),
        mimeType: z.string(),
        width: z.number(),
        height: z.number(),
        bytes: z.number(),
    }),
    z.object({
        ...attachmentBase,
        type: z.literal("video"),
        durationUs: z.number(),
        width: z.number(),
        height: z.number(),
        settings: videoSettingsSchema,
        revision: z.number().int().positive(),
        confirmedRevision: z.number().int().optional(),
        status: z.enum(["pending", "preparing", "ready", "failed"]),
        manifestPath: z.string().optional(),
        error: z.string().optional(),
        progress: z.object({ phase: z.string(), completed: z.number(), total: z.number() }).optional(),
    }),
]);
export type WidgetAsset = z.infer<typeof widgetAssetSchema>;

export const widgetReplyToSchema = z.object({
    id: z.string().min(1),
    kind: z.string().min(1),
    title: z.string().max(500).optional(),
    excerpt: z.string().max(500).optional(),
    number: z.number().int().positive().optional(),
});
export type WidgetReplyTo = z.infer<typeof widgetReplyToSchema>;

export const widgetPayloadSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("followup"),
        text: z.string().max(64_000),
        /** The inbox item the user looked at while writing: delivered as a "Reply to:" line (`replyNames`). */
        replyTo: widgetReplyToSchema.optional(),
    }),
    z.object({
        kind: z.literal("decision"),
        id: z.string(),
        number: z.number().int().positive(),
        expectedRevision: z.number().int().positive(),
        option: z.string().optional(),
        text: z.string().max(64_000).default(""),
    }),
    z.object({
        kind: z.literal("form"),
        id: z.string(),
        /** What the user wrote in the composer beside the answers: sent with them as context, kept on Edit. */
        text: z.string().max(64_000).default(""),
        answers: z.array(
            z.object({
                itemId: z.string(),
                freeText: z.string().optional(),
                selectedChoices: z.array(z.string()).optional(),
                fileTags: z.array(z.string()).optional(),
            })
        ),
    }),
]);
export type WidgetPayload = z.infer<typeof widgetPayloadSchema>;
export const outgoingStates = [
    "preparing",
    "review",
    "queued",
    "dispatching",
    "sent",
    "waiting-route",
    "unknown",
    "failed",
    "cancelled",
] as const;
export const widgetOutgoingSchema = z.object({
    id: z.string().uuid(),
    target: widgetTargetSchema,
    payload: widgetPayloadSchema,
    assetIds: z.array(z.string()).max(24),
    createdAt: z.number(),
    sequence: z.number().int(),
    state: z.enum(outgoingStates),
    error: z.string().optional(),
    receipt: z
        .object({
            channel: z.string(),
            delivered: z.boolean(),
            at: z.number(),
            detail: z.string().optional(),
            entryId: z.string().optional(),
            payloadHash: z.string().optional(),
            payloadRevision: z.string().optional(),
        })
        .optional(),
    dispatchedAt: z.number().optional(),
});
export type WidgetOutgoing = z.infer<typeof widgetOutgoingSchema>;
export const SHOWN_OUTGOING_HISTORY = 20;

/**
 * The outgoing messages the widget lists for one conversation: the last 20, plus every older message that is not yet
 * sent or cancelled. An unsettled message blocks its whole conversation (`nextOutgoingByConversation`), so its Retry,
 * Edit and review controls must stay reachable however many follow-ups queue behind it. Mirrors
 * `WidgetOutgoing.shown` in WidgetWireModels.swift.
 */
export function shownOutgoing(messages: WidgetOutgoing[]): WidgetOutgoing[] {
    const start = messages.length - SHOWN_OUTGOING_HISTORY;
    return messages.filter(
        (message, index) => index >= start || (message.state !== "sent" && message.state !== "cancelled")
    );
}
export const widgetDraftSchema = z.object({
    text: z.string().max(64_000).default(""),
    assetIds: z.array(z.string()).max(24).default([]),
});
export const widgetStateSchema = z.object({
    selectedKey: z.string().nullable().default(null),
    version: z.literal(1).default(1),
    revision: z.number().int().default(0),
    preferences: widgetPreferencesSchema.prefault({}),
    assets: z.record(z.string(), widgetAssetSchema).default({}),
    drafts: z.record(z.string(), widgetDraftSchema).default({}),
    outgoing: z.array(widgetOutgoingSchema).default([]),
    inboxRead: z.record(z.string(), z.number().finite().nonnegative()).default({}),
    /** "Mark all read": items at or before this time stop counting in the badges; they stay in their sessions. */
    inboxClearedAt: z.number().finite().nonnegative().optional(),
    /** `tools hub widget show-decision`: the running widget shows this decision once per `at` (a decision link). */
    showDecision: z.object({ id: z.string().min(1), at: z.number().finite() }).optional(),
    /** Maintained by the meetings watcher while a required recording grant is unavailable. */
    meetingRecordingWarning: z.string().min(1).optional(),
});
export type WidgetState = z.infer<typeof widgetStateSchema>;
