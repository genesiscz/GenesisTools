/**
 * Every rule that can produce or score a meeting item. An item's `rules` lists the ones that applied, so a person can
 * see why it was suggested. Speaker rules are R* (transcript and attendance) and E* (the recording's evidence); the
 * rest score terms or mark who added an item. A stored record may hold an id that is no longer here; readers keep it
 * as a plain string.
 */
export enum MeetingRule {
    PlatformPrehistory = "platform-prehistory",
    LocalSpeech = "local-speech",
    /** Confirmed local voice enrolment passed its cosine threshold and competing-person margin. */
    Voice = "voice",
    /**
     * RA, attendance. The platform's join and leave times (Teams per person, FaceTime for the whole call) say who was
     * in the call. A label whose person was not in the call during a range cannot be theirs; with one other person
     * present, the voice is that person. Confidence 0.95: attendance is a record, not a guess. Needs
     * `tools meetings attendance` or the automatic collection.
     */
    Attendance = "RA",
    /**
     * R1, leave phrase. A label says goodbye ("už musím", "mějte se", "I have to drop") and keeps talking afterwards,
     * so the later lines are someone else's voice under that label. Confidence 0.4 on its own. The phrases are
     * `LEAVE_PHRASES` in `@genesiscz/utils/transcribe/speakers`, whole words in Czech, Slovak and English.
     */
    LeavePhrase = "R1",
    /**
     * R5, talks after leaving. Always paired with R1: the lines of the label after its own goodbye form the
     * `speaker-range` item. The range ends at the label's next goodbye or its last line. Without R13 or R14 the item
     * stays low and becomes a listen question.
     */
    ContinuesAfterLeave = "R5",
    /**
     * R13, farewell answered. Another label answers the goodbye within 15 s ("čau", "měj se", "díky"), which confirms
     * that someone really left at that moment, so the label's later lines are a different voice. Raises an R1/R5 item
     * to 0.75.
     */
    FarewellAnswered = "R13",
    /**
     * R14, echoed farewell. The goodbye is only an echo ("taky", "já taky") of another label's goodbye said just
     * before. The person who leaves is the other label's, so this label is not the one leaving. Recorded as
     * `notThisPerson` in the item's evidence.
     */
    EchoedFarewell = "R14",
    /**
     * R15, label drift. An attendee is in the call but silent under their own label for 15 minutes or more, while
     * other labels talk. Their voice is probably filed under other labels. A hint in `speakers stats`; it does not
     * write an item by itself.
     */
    LabelDrift = "R15",
    /**
     * R16, arrival. Within 60 s after a person joins, a greeting ("čus", "ahoj", "zdravím") or a newcomer's question
     * ("o co jsem přišel", "slyšíte mě") under another label is theirs (0.65), and so is the line where the platform
     * first shows them speaking (0.55, catches a misheard "Plus." for "čus"). E1 or E3 against it lowers it to 0.35.
     */
    Arrival = "R16",
    /**
     * R17, own label. A person the platform named a label after talks under that label within 10 s of a line under
     * another label: in that dialogue the line is the other voice. When the speaking indicator (E3) shows that person
     * and exactly one other present, the line is the other (0.65), and the live name (E4) for that person loses.
     */
    OwnLabel = "R17",
    /**
     * R18, a second person in the room. A platform-named label that holds a quarter or more of the microphone's sure
     * lines (at least 30) next to call lines of its own is a second person talking into the user's microphone. Its sure
     * microphone lines are not the user's: the people in the call are the candidates (0.4, to listen). With such a
     * person in the room, the user's own sure microphone lines are capped at 0.7 and asked.
     */
    LocalVoice = "R18",
    /**
     * R19, label voice. Where the channels say nothing (the call's channel stayed silent for 5 min while two labels
     * talked, `evidence.channels.callSilent`), the label with the most sure microphone lines elsewhere, leading the
     * next by 1.25 times, stands for the user (0.5, to listen).
     */
    LabelVoice = "R19",
    /**
     * R20, swapped labels. In 5 min windows of a calibrated recording, the user's label sits on the call's channel
     * (median microphone share 0.3 or less) while one platform-named label sits on the microphone (0.7 or more), for
     * 10 min or more (from the first swapped line's start to the last one's end, within 30 s), and the two read the
     * other way elsewhere in the call: the recorder swapped their names for that stretch (2026-11-09: from 1:45:15 to
     * the end).
     * The other label's lines there are the user's, the user's label's lines are the other person's (0.5 + half the
     * gap of the medians, at most 0.9), and R16, R18 and the per-line rules leave those lines alone.
     */
    LabelSwap = "R20",
    /**
     * RM, muted. A person the platform shows muted in every reading over a line did not say it in the call. Muted
     * people are never candidates and never "shown speaking"; with one person left whom E3 shows, the line is theirs
     * (0.9). It never overrules E1: Wispr records the microphone itself, so a muted user can still be on it.
     */
    Muted = "RM",
    /**
     * E1, audio channel. The recorder keeps the user's microphone and the call's sound apart. A line the microphone
     * won (90 % or more) is the user, at most 0.95, lower on an echo of the call's words or a loud call; a line the
     * call won under the user's label is someone else. A mixed line asks to listen.
     */
    Channel = "E1",
    /**
     * E3, speaking indicator. The platform's own "who is speaking" readings (Teams, Google Meet through Wispr, about
     * every 5 s). Names a voice together with E4, or alone among the people present. Skipped for a platform without
     * an indicator (FaceTime). Teams never shows the user speaking, so E3 never counts against the user.
     */
    SpeakingIndicator = "E3",
    /** A canonical isolated-call embedding passed its cosine and runner-up margin gates; scores are not probabilities. */
    VoiceEmbedding = "voice-embedding",
    /**
     * E4, live name. The recorder's live voice id carries the platform's name for the call sound. It lags: a live id
     * keeps a departed person's name, so attendance (RA) and the speaking indicator (E3) overrule it. The weakest of
     * the evidence rules.
     */
    LiveName = "E4",
    /**
     * Energy. The audio's loudness per channel agrees with E1 (+0.05) or shows a loud call (-0.15). A sure share beats
     * the live segments, which are coarse: the microphone's 90 % or more is the user (0.85, or 0.75 where the segments
     * said the call; E3 and E4 never overrule it), 10 % or less is never the user. Used only when the channel layout
     * was calibrated on this recording's tagged segments (`evidence.channels`); a mono file or an unknown layout
     * leaves it out.
     */
    Energy = "energy",
    /**
     * Phonetic term. A word in the transcript sounds like a known term (the meeting's vocabulary, the dictionary, the
     * summary) but is spelled differently. The candidate list and its source are in the item's evidence. Owned by the
     * term check (`@genesiscz/utils/transcribe/terms`).
     */
    PhoneticTerm = "phonetic",
    /**
     * Dictionary fuzzy. A word whose stem (Czech endings stripped, `languages/cs.ts`) is close to a dictionary term or
     * one of its spoken forms. At `fuzzy.apply` or above it is replaced while rendering; between `fuzzy.suggest` and
     * `fuzzy.apply` it becomes a term item with the score as its confidence.
     */
    DictionaryFuzzy = "dictionary-fuzzy",
    /**
     * Summary name. The term check proposes a person's name that only the meeting's summary knows. It needs a
     * person's confirmation and is never applied by `--fix-term all`.
     */
    SummaryName = "summary-name",
    /**
     * Unknown word. No layer of the word check accepts the word (the spelling dictionary, the spoken word list and
     * its rules, English loan stems) and no vocabulary term matches it. Its weak candidates, if any, give
     * `proposed`; without one the item has no proposal and is asked as a free-text question. Owned by the term
     * check (`@genesiscz/utils/transcribe/languages/word-check`).
     */
    UnknownWord = "unknown-word",
    /**
     * Fixed before. The old spelling of a fix an earlier meeting of the project confirmed "everywhere" (the corrections
     * ledger) is said again. `proposed` is that fix; the evidence says how often it was confirmed and whether by a
     * person. Owned by the term rules (src/meetings/lib/suggest-terms.ts).
     */
    FixedBefore = "fixed-before",
    /**
     * Read aloud. A passage says a line of a context document in order, densely on both sides (the reader may skip
     * its code spans). The item carries the line as `quote`: the transcript shows the exact text with its source
     * (`@genesiscz/utils/transcribe/doc-match`).
     */
    ReadAloud = "read-aloud",
    /**
     * Spoken identifier. Two or more words say a document identifier in order ("employee only" for `employeesOnly`),
     * or one path segment follows "lomeno" or a slash. The words stay; the item's `meaning` names the identifier.
     */
    SpokenIdentifier = "spoken-identifier",
    /**
     * Agent. An agent judged the item from the raw evidence (`tools meetings evidence --raw`) and the meeting's
     * context, and stored it with `items add` and a reason (`evidence.reason`). Its confidence is the agent's own.
     * It stays suggested, so a person still confirms it; a low one becomes a listen question like any other.
     */
    Agent = "agent",
    /**
     * User. The item was added by hand (`tools meetings items add`) with no reason, for example a question the
     * polisher wants answered by ear. No rule scored it, so it has no confidence.
     */
    User = "user",
}

const RULE_NAMES: Readonly<Record<MeetingRule, string>> = {
    [MeetingRule.PlatformPrehistory]: "The name appears before the call first shows that person.",
    [MeetingRule.LocalSpeech]: "The computer read these words aloud.",
    [MeetingRule.Voice]: "The voice matches a confirmed voice sample.",
    [MeetingRule.Attendance]: "The attendance record shows who was there.",
    [MeetingRule.LeavePhrase]: "Someone says goodbye.",
    [MeetingRule.ContinuesAfterLeave]: "More lines appear under the same name after the goodbye.",
    [MeetingRule.FarewellAnswered]: "Another speaker answers the goodbye.",
    [MeetingRule.EchoedFarewell]: "This speaker echoes someone else's goodbye.",
    [MeetingRule.LabelDrift]: "A participant is present but has no lines under their name for a long stretch.",
    [MeetingRule.Arrival]: "This line comes just after someone joins the call.",
    [MeetingRule.OwnLabel]: "The person speaks under their own name on a nearby line.",
    [MeetingRule.LocalVoice]: "More than one person may be using the same microphone.",
    [MeetingRule.LabelVoice]: "This name usually appears on the microphone track.",
    [MeetingRule.LabelSwap]: "The transcript appears to have swapped two speakers' names.",
    [MeetingRule.Muted]: "The call shows someone was muted during this line.",
    [MeetingRule.Channel]: "The recording separates microphone audio from call audio.",
    [MeetingRule.SpeakingIndicator]: "The call shows who is speaking.",
    [MeetingRule.VoiceEmbedding]: "The call audio was compared with saved voice samples.",
    [MeetingRule.LiveName]: "The recorder attached a name to the voice during the call.",
    [MeetingRule.Energy]: "The recording shows how loud each audio track was.",
    [MeetingRule.PhoneticTerm]: "The word sounds like a known term.",
    [MeetingRule.DictionaryFuzzy]: "The spelling is close to a dictionary term.",
    [MeetingRule.SummaryName]: "The meeting summary mentions this name.",
    [MeetingRule.UnknownWord]: "The word is missing from the known vocabulary.",
    [MeetingRule.FixedBefore]: "This spelling was fixed in an earlier meeting of the project.",
    [MeetingRule.ReadAloud]: "These words match a passage in a document.",
    [MeetingRule.SpokenIdentifier]: "The spoken words match a name or path in a document.",
    [MeetingRule.Agent]: "An agent suggested this after reviewing the meeting.",
    [MeetingRule.User]: "Someone added this by hand.",
};

/** Every rule's one plain sentence by its id, for a client that shows an item's rules (`rules.names`). */
export function meetingRuleSentences(): Record<string, string> {
    return { ...RULE_NAMES };
}

/** Older records can contain IDs without a known explanation. */
export function meetingRuleNames(ids: readonly string[]): string[] {
    return ids.filter((id): id is MeetingRule => Object.hasOwn(RULE_NAMES, id)).map((id) => RULE_NAMES[id]);
}
