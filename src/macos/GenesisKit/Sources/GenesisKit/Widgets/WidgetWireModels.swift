import Foundation

public enum WidgetJSON: Codable, Sendable, Equatable, ExpressibleByStringLiteral,
    ExpressibleByBooleanLiteral,
    ExpressibleByIntegerLiteral, ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral
{
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: WidgetJSON])
    case array([WidgetJSON])
    case null
    public init(stringLiteral value: String) { self = .string(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(dictionaryLiteral elements: (String, WidgetJSON)...) {
        self = .object(Dictionary(uniqueKeysWithValues: elements))
    }
    public init(arrayLiteral elements: WidgetJSON...) { self = .array(elements) }
    public init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if box.decodeNil() {
            self = .null
        } else if let value = try? box.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? box.decode(String.self) {
            self = .string(value)
        } else if let value = try? box.decode(Double.self) {
            self = .number(value)
        } else if let value = try? box.decode([String: WidgetJSON].self) {
            self = .object(value)
        } else {
            self = .array(try box.decode([WidgetJSON].self))
        }
    }
    public func encode(to encoder: Encoder) throws {
        var box = encoder.singleValueContainer()
        switch self {
        case .string(let value): try box.encode(value)
        case .number(let value): try box.encode(value)
        case .bool(let value): try box.encode(value)
        case .object(let value): try box.encode(value)
        case .array(let value): try box.encode(value)
        case .null: try box.encodeNil()
        }
    }
    public static func value<T: Encodable>(_ value: T) throws -> WidgetJSON {
        try JSONDecoder().decode(WidgetJSON.self, from: JSONEncoder().encode(value))
    }
}

public struct WidgetTarget: Codable, Equatable, Sendable {
    public var hostId: String
    public var provider: String
    public var sessionId: String
    public var sourceHome: String
    public var cwd: String
    public func hasSameIdentity(as other: WidgetTarget?) -> Bool {
        guard let other else { return false }
        return hostId == other.hostId && provider == other.provider && sessionId == other.sessionId
            && sourceHome == other.sourceHome
    }
}
public struct WidgetSession: Codable, Identifiable, Equatable, Sendable {
    public var key: String
    public var target: WidgetTarget
    public var title: String
    public var project: String
    public var activityAt: Double
    public var status: String
    public var pinned: Bool
    public var visible: Bool
    public var hiddenByFilter: Bool
    public var parentSessionId: String?
    public var agentId: String?
    public var transcriptPath: String?
    public var parentKey: String?
    public var role: String?
    public var model: String?
    public var account: String?
    public var startedAt: Double?
    public var toolCalls: Int?
    public var agentStatus: String?
    public var id: String { key }
    /// The posts of scripts and monitors, which the hub lists under one placeholder session (`EXTERNAL_SESSION_ID` in
    /// src/question/lib/inbox/unread.ts): no conversation, no terminal, nobody to reply to.
    public var hasNoAgent: Bool { target.sessionId == "unknown" }
    public var visualStatus: AgentWidgetStatus {
        switch status {
        case "working": return .working
        case "waiting": return .waiting
        case "finished": return .finished
        default: return .recent
        }
    }
}
public struct WidgetChoice: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var recommended: Bool
    /// Why this option, when the agent gave a reason (the hub's `InboxChoice.rationale`); nil from an older hub.
    public var rationale: String? = nil
}
/// A decision-log card's details, in the shape of the hub's Inbox decision (`WidgetDecisionDetails` in
/// src/hub/lib/widget/snapshot.ts, read through `fromRecord` like the hub's): each field is nil when the decision has
/// none, and nil all together from an older hub. The card's `body` holds only the question's own text.
public struct WidgetDecisionDetails: Codable, Equatable, Sendable {
    /// The findings that lead to the decision, markdown.
    public var context: String? = nil
    /// Text under the options about this decision.
    public var notes: String? = nil
    /// The agent's pick with its reason ("a): it matches both of your instructions").
    public var proposal: String? = nil
    /// "high", "medium" or "low".
    public var confidence: String? = nil
    /// The recommended option's letter.
    public var recommended: String? = nil
    public var blocking: Bool? = nil
    /// The asking session, when another agent's thread started it ("Review of the cache PR, a sub-agent of Overnight
    /// lead"; `decisionAskedIn` in src/question/lib/decisions/store.ts), so its DECISION 1 reads apart from its lead's.
    public var askedIn: String? = nil
    /// The cited `file:line` refs: the lines read from disk, or a file that could not be found.
    public var refs: [DecisionRef]? = nil
    /// Where the last send took the answer ("Sent 18:31 to …").
    public var delivery: DecisionDelivery? = nil
}
public struct WidgetFormChoice: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var label: String
}
public struct WidgetFormItem: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var promptMarkdown: String
    public var choices: [WidgetFormChoice]?
    public var allowMultiple: Bool?
    public var allowFreeText: Bool?
    public var allowFileTags: Bool?
    public var allowImagePaste: Bool?
    public var required: Bool?
}
public struct WidgetFormAnswer: Codable, Equatable, Sendable {
    public var itemId: String
    public var freeText: String?
    public var selectedChoices: [String]?
    public var fileTags: [String]?
    public var mediaContext: String?
}
public struct WidgetImageReference: Codable, Identifiable, Equatable, Sendable {
    public struct Comparison: Codable, Equatable, Sendable {
        public var group: String
        public var role: String
    }
    public var id: String
    public var path: String
    public var name: String
    public var width: Int
    public var height: Int
    public var label: String?
    public var comparison: Comparison?
}
/// A ref an answer or a card lists (`ShownRef` in src/question/lib/ref-links.ts): the value as the agent wrote it, and
/// the target the hub found for it. A ref with neither `link` nor `path` opens nothing and is drawn as text.
public struct WidgetReference: Codable, Equatable, Sendable {
    public var type: String
    public var value: String
    /// An http(s) page, or the hub at a commit (`https://<link host>/hub?…` or `genesis-tools://hub?…`).
    public var link: String? = nil
    /// A file or a plan found on this Mac, absolute.
    public var path: String? = nil
    public var line: Int? = nil

    /// What a click on the ref does.
    public enum Target: Equatable, Sendable {
        case file(path: String, line: Int?)
        case link(URL)
        case text
    }

    /// The schemes a ref's link may open: web pages, and the app's own hub and markdown links. Anything else
    /// (`javascript:`, `file:`) stays text.
    static let openableSchemes: Set<String> = ["https", "http", "genesis-tools", "genesis-md"]

    public var target: Target {
        if let path, path.hasPrefix("/") { return .file(path: path, line: line) }
        if let link, let url = URL(string: link), let scheme = url.scheme?.lowercased(),
           Self.openableSchemes.contains(scheme) {
            return .link(url)
        }
        return .text
    }

    /// The tooltip of a linked ref: what the click opens.
    public var linkTooltip: String {
        switch type {
        case "commit": return "Open this commit in the hub"
        default:
            if case .link(let url) = target, let host = url.host(), url.scheme?.hasPrefix("http") == true {
                return "Open " + host
            }
            return "Open " + value
        }
    }
}
/// A card's kind as the hub writes it: the `WidgetCard["kind"]` union in src/hub/lib/widget/snapshot.ts. A kind this
/// build does not know decodes to `unknown` with its text, so one new hub kind does not fail the whole snapshot; the
/// golden snapshot tests (`WidgetGoldenSnapshotTests`) fail on it instead. A string literal makes a kind, so
/// `card.kind == "decision"` reads as before.
public enum WidgetCardKind: Codable, Hashable, Sendable, ExpressibleByStringLiteral, CustomStringConvertible {
    case decision, dialog, todo, form, answer, result
    case unknown(String)

    public init(rawValue: String) {
        switch rawValue {
        case "decision": self = .decision
        case "dialog": self = .dialog
        case "todo": self = .todo
        case "form": self = .form
        case "answer": self = .answer
        case "result": self = .result
        default: self = .unknown(rawValue)
        }
    }

    public init(stringLiteral value: String) { self.init(rawValue: value) }

    public init(from decoder: Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    /// The kind's text on the wire.
    public var rawValue: String {
        switch self {
        case .decision: return "decision"
        case .dialog: return "dialog"
        case .todo: return "todo"
        case .form: return "form"
        case .answer: return "answer"
        case .result: return "result"
        case .unknown(let value): return value
        }
    }

    public var description: String { rawValue }
}
public struct WidgetCard: Codable, Identifiable, Equatable, Sendable {
    public var messageOrigin: String? = nil
    public var task: WidgetTask? = nil
    public var hiddenFromInbox: Bool? = nil
    public var sourceContext: WidgetSourceContext? = nil
    public var transcriptAnchor: WidgetTranscriptAnchor? = nil
    public var id: String
    public var kind: WidgetCardKind
    public var sessionKey: String
    public var sourceId: String
    public var at: Double
    public var title: String
    public var body: String
    public var status: String
    public var revision: Int?
    public var number: Int?
    public var choices: [WidgetChoice]
    public var formItems: [WidgetFormItem]?
    public var formAnswers: [String: WidgetFormAnswer]?
    public var attachments: [WidgetImageReference]
    public var refs: [WidgetReference]
    public var read: Bool
    public var entryId: String?
    /// The decision that replaced this one (`question_update` with `supersededBy`).
    public struct SupersededBy: Codable, Equatable, Sendable {
        public var id: String
        public var number: Int
        public var sessionKey: String?
        public var title: String?
    }
    /// A decision's recorded answer: the option letters, the text, and who recorded it ("inbox" or "agent").
    public var option: String? = nil
    public var answer: String? = nil
    public var answeredVia: String? = nil
    /// The agent that stored the answer; nil when none did, and from an older hub.
    public var answeredBy: WidgetAnsweredBy? = nil
    public var comments: [String]? = nil
    public var supersededBy: SupersededBy? = nil
    /// A staged decision's unsent pick and note (the decision log's `drafted` state); sent with the other staged ones.
    public var draftOption: String? = nil
    public var draft: String? = nil
    /// When the pick or note was staged (epoch ms; the store's `draftedTs`): a staged row's age counts from it, not
    /// from the ask. A comment on the decision does not move it. Nil from an older hub.
    public var draftedAt: Double? = nil
    /// A decision-log card's context, proposal, notes, confidence, cited code and delivery; nil from an older hub.
    public var decision: WidgetDecisionDetails? = nil
    /// A decision that takes any set of its options (`takesSeveral` in src/question/lib/decisions/option-labels.ts):
    /// check boxes, a click ticks or unticks a letter, and one Send answers the set. The hub sends it only when true,
    /// so a card without it (or from an older hub) takes one option.
    public var multiple: Bool? = nil
    /// `multiple`, false when the hub left it out.
    public var takesSeveral: Bool { kind == "decision" && multiple == true }
    public var isStaged: Bool { kind == "decision" && needsAnswer && (draftOption != nil || draft != nil) }
    public var needsAnswer: Bool {
        (kind == "decision" && ["open", "drafted"].contains(status))
            || (kind == "dialog" && status == "waiting")
            || (kind == "form" && status == "pending")
    }

    /// The card's text for the readers that preview it (a row's preview line, a reply's excerpt, the staged list): the
    /// body, then a decision's context, proposal and notes, which the snapshot carries apart from the body since the
    /// decision details came in. Its options are on their own buttons there, so they are not in it.
    public var fullText: String {
        [body, decision?.context, decision?.proposal, decision?.notes]
            .compactMap { $0 }
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .joined(separator: "\n\n")
    }

    /// The card as one text for a reader that takes it whole (read aloud): `fullText`, then "Options:" and a line per
    /// option ("a) words", the recommended one marked, its reason under it). A decision's body leaves out the "a) …"
    /// lines that only repeat its buttons, so without this a listener hears the question and never its options. The
    /// hub's handoff writes the same lines (`widgetCardText` in src/hub/lib/widget/snapshot.ts).
    public var wholeText: String {
        guard !choices.isEmpty else { return fullText }
        let options = choices.map { choice -> String in
            let line = "\(choice.id)) \(choice.title)" + (choice.recommended ? " (recommended)" : "")
            guard let why = choice.rationale?.trimmingCharacters(in: .whitespacesAndNewlines), !why.isEmpty else {
                return line
            }
            return line + "\n   Why: " + why
        }
        let list = (["Options:"] + options).joined(separator: "\n")
        return fullText.isEmpty ? list : fullText + "\n\n" + list
    }
}
public struct WidgetVideoSettings: Codable, Equatable, Sendable {
    public var fps: Int
    public var framesPerImage: Int
    public var minimumDifferencePct: Double
    public var startUs: Double? = nil
    public var endUs: Double? = nil

    func sampleRange(durationUs: Double) -> ClosedRange<Double> {
        let duration = max(1, durationUs)
        let end = min(duration, max(1, endUs ?? duration))
        let start = min(end - 1, max(0, startUs ?? 0))
        return start...end
    }

    mutating func setSampleStart(seconds: Double, durationUs: Double) {
        guard seconds.isFinite, durationUs > 0 else { return }
        let range = sampleRange(durationUs: durationUs)
        let value = max(0, min((seconds * 1_000_000).rounded(), range.upperBound - min(10_000, durationUs)))
        startUs = value == 0 ? nil : value
    }

    mutating func setSampleEnd(seconds: Double, durationUs: Double) {
        guard seconds.isFinite, durationUs > 0 else { return }
        let range = sampleRange(durationUs: durationUs)
        let value = min(durationUs, max((seconds * 1_000_000).rounded(), range.lowerBound + min(10_000, durationUs)))
        endUs = value == durationUs ? nil : value
    }
}
public struct WidgetAsset: Codable, Identifiable, Equatable, Sendable {
    public struct Progress: Codable, Equatable, Sendable {
        public var phase: String
        public var completed: Int
        public var total: Int
    }
    public var id: String
    public var type: String
    public var name: String
    public var path: String
    public var sha256: String
    public var width: Int
    public var height: Int
    public var bytes: Int?
    public var mimeType: String?
    public var durationUs: Double?
    public var settings: WidgetVideoSettings?
    public var revision: Int?
    public var confirmedRevision: Int?
    public var status: String?
    public var manifestPath: String?
    public var error: String?
    public var progress: Progress?
}
public struct WidgetCounts: Codable, Equatable, Sendable {
    public var candidates: Int
    public var kept: Int
    public var skipped: Int
    public var images: Int
    public var lastImageFrames: Int
}
public struct WidgetVideoManifest: Codable, Equatable, Sendable {
    public struct Frame: Codable, Identifiable, Equatable, Sendable {
        public var id: String
        public var requestedUs: Double
        public var actualUs: Double
        public var path: String
        public var kept: Bool
        public var differencePct: Double?
        public var comparedToId: String?
    }
    public struct Sheet: Codable, Identifiable, Equatable, Sendable {
        public var path: String
        public var frameIds: [String]
        public var firstUs: Double
        public var lastUs: Double
        public var id: String { path }
    }
    public var id: String
    public var frames: [Frame]
    public var sheets: [Sheet]
    public var counts: WidgetCounts
    public var settings: WidgetVideoSettings
}
public struct WidgetDraft: Codable, Equatable, Sendable {
    public var text: String = ""
    public var assetIds: [String] = []
    public init(text: String = "", assetIds: [String] = []) {
        self.text = text
        self.assetIds = assetIds
    }
}
/// The widget Usage module's preferences (`usage` in the widget schema, src/utils/widget/types.ts).
public struct WidgetUsagePreferences: Codable, Equatable, Sendable {
    /// The window an account's ring shows: the week (default) or the 5 hours.
    public var ringWindow: WidgetUsageRingWindow?

    public init(ringWindow: WidgetUsageRingWindow? = nil) { self.ringWindow = ringWindow }
}

public enum WidgetHandoffDisplay: String, Codable, Sendable {
    case folded, expanded, hidden
}

public struct WidgetTasksPreferences: Codable, Equatable, Sendable {
    public var handoffs: WidgetHandoffDisplay?
    public var showTooltips: Bool?
}

/// An integer preference added after the original widget wire format.
@propertyWrapper
public struct WidgetReadHoursPreference: Codable, Equatable, Sendable {
    public var wrappedValue: Int
    public init(wrappedValue: Int) { self.wrappedValue = wrappedValue }
    public init(from decoder: Decoder) throws {
        wrappedValue = try decoder.singleValueContainer().decode(Int.self)
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(wrappedValue)
    }
}

/// A string preference added after the original widget wire format. Older snapshots omit these keys.
@propertyWrapper
public struct WidgetInboxPreference: Codable, Equatable, Sendable {
    public var wrappedValue: String
    public init(wrappedValue: String) { self.wrappedValue = wrappedValue }
    public init(from decoder: Decoder) throws {
        wrappedValue = try decoder.singleValueContainer().decode(String.self)
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(wrappedValue)
    }
}

private extension KeyedDecodingContainer {
    func decode(_ type: WidgetReadHoursPreference.Type, forKey key: Key) throws -> WidgetReadHoursPreference {
        if contains(key) { return try WidgetReadHoursPreference(from: superDecoder(forKey: key)) }
        return .init(wrappedValue: WidgetPreferences.hubDefaults.previewReadHours)
    }

    func decode(_ type: WidgetInboxPreference.Type, forKey key: Key) throws -> WidgetInboxPreference {
        if contains(key) { return try WidgetInboxPreference(from: superDecoder(forKey: key)) }
        let defaults = WidgetPreferences.hubDefaults
        switch key.stringValue {
        case "inboxGrouping": return .init(wrappedValue: defaults.inboxGrouping)
        case "inboxFeedRuns": return .init(wrappedValue: defaults.inboxFeedRuns)
        case "inboxFeedHeaders": return .init(wrappedValue: defaults.inboxFeedHeaders)
        case "previewView": return .init(wrappedValue: defaults.previewView)
        case "markReadOn": return .init(wrappedValue: defaults.markReadOn)
        case "previewEntryWidth": return .init(wrappedValue: defaults.previewEntryWidth)
        case "workingMark": return .init(wrappedValue: defaults.workingMark)
        default: throw DecodingError.keyNotFound(key, .init(codingPath: codingPath, debugDescription: "Missing inbox preference"))
        }
    }
}

/// The widget's stored settings. The hub resolves every default before a snapshot leaves it (`widgetPreferencesSchema`
/// in src/utils/widget/types.ts, `prefault({})` in the state schema), so only the settings the hub keeps optional are
/// optional here. Writes go through `WidgetPreferencesStore`, by field.
public struct WidgetPreferences: Codable, Equatable, Sendable {
    public var excludedKeys: [String]
    public var projects: [String]
    public var sessions: [String]
    public var showChanges: Bool
    /// "Show the widget".
    public var showWidget: Bool
    public var placement: String
    public var side: String
    public var topModules: [String]
    public var sideGroups: [[String]]
    public var sideLayout: String
    public var sidePosition: Double
    /// The top bar's horizontal center, 0 (left) to 1 (right).
    public var topPosition: Double
    public var hoverPreviews: Bool
    public var sideStyle: String
    public var joinedEdges: Bool
    public var glassEffect: Bool
    /// "dark", "glass" or "theme".
    public var panelBackground: String
    /// The hover list's rows show their waiting question.
    public var previewQuestion: Bool
    public var display: String
    public var providers: [String]
    /// Widget alerts for new items: a chime (`alertSound`, a system sound name or "none") and a popup.
    public var alertDecisions: Bool
    public var alertAnswers: Bool
    public var alertSound: String
    public var alertPopup: Bool
    /// Alert summary and compact answer field.
    public var alertSummary: Bool
    public var alertCompactAnswer: Bool
    @WidgetInboxPreference public var previewView: String = "sessions"
    /// The agents hover list: "needs-you" (default) or "active" (sessions that work now too).
    public var previewFilter: String
    /// The agents hover list's order: "attention" (default), "recent" or "project".
    public var previewSort: String
    /// Hours the Items list keeps the messages and answers already read, dimmed below the unread ones; 0 lists none.
    /// Default 24.
    @WidgetReadHoursPreference public var previewReadHours: Int = 24
    /// An answer's sound: "same" (default, `alertSound`), "none" or a system sound name.
    public var alertAnswerSound: String
    /// Seconds the session that raised an alert flashes; 0 does not flash it. Default 5.
    public var alertFlashSeconds: Double
    /// What a follow-up names as the item it answers: "selected-or-newest" (default: the selected card, else the
    /// agent's newest item), "selected" (the selected card only) or "never".
    public var replyNames: String
    /// A session inbox's composer: "top" (default, under the tabs) or "bottom".
    public var inboxComposer: String
    /// A rail bubble's tooltip: "auto" (default, only without hover previews), "always" or "never".
    public var bubbleTooltip: String
    /// The rail's session bubbles: "list" (default, the hover list's order) or "stable" (each keeps its place).
    public var railOrder: String
    /// A click on a decision option: "stage" (default, sent later with the other staged ones) or "send" (at once).
    public var decisionClick: String
    /// ⌘-click on an option and ⌘-Return in a decision's own answer do the other action. Default true.
    public var decisionCommandSwaps: Bool
    /// Return in a decision's own answer field: "stage" (default, the text becomes its note) or "send".
    public var ownAnswerReturn: String
    /// Return on a staged decision's empty own answer: "send" (default), "confirm" (a note with Send) or "nothing".
    public var ownAnswerEmptyReturn: String
    /// An answer to an agent's own question dialog (Claude's AskUserQuestion): "press" (default, the option's key in
    /// the live dialog) or "refuse" (answer it in the terminal).
    public var dialogAnswer: String
    /// Width in points of the rail's hover list (the agents preview). Default 324, 260 to 560.
    public var previewWidth: Double
    /// At start, a popup lists the staged decisions with Send now until it is closed. Default true.
    public var stagedReminder: Bool
    /// Leaving the inbox with staged decisions: "ask" (default), "keep" or "send".
    public var stagedOnLeave: String
    /// Seconds to show a delivered note before a send-and-close folds the panel; 0 keeps it open. Default 2.5.
    public var sendCloseSeconds: Double
    /// The newest-first feed, the grouped session list, or the waiting-first list.
    @WidgetInboxPreference public var inboxGrouping: String = "feed"
    @WidgetInboxPreference public var inboxFeedRuns: String = "session"
    @WidgetInboxPreference public var inboxFeedHeaders: String = "all"
    /// What marks the message or answer the widget shows as read: "click" (default, a click on its card) or
    /// "panel-open" (also the panel opening on it). "Mark all read" marks every item either way.
    @WidgetInboxPreference public var markReadOn: String = "click"
    /// The hover list while an item was opened in it: "wide" (default, wider and taller until it closes) or "same".
    @WidgetInboxPreference public var previewEntryWidth: String = "wide"
    /// How a working session's ring moves (`WorkingMotion`): "smooth" (default), "steps" or "still".
    @WidgetInboxPreference public var workingMark: String = "smooth"
    /// The filter a session's inbox opens with: "all" (default), "inbox" or "decisions".
    public var inboxFilter: String
    /// The filter the inbox of every session opens with: "all" (default), "needs" or "unread".
    public var overviewFilter: String
    /// An open decision in the inbox of every session shows its question's description above its options, as the
    /// alert popup does. Default on.
    public var overviewSummary: Bool
    /// The composer's microphone: "note" (default, a voice note whose transcript fills the field) or "live".
    public var composerVoice: String
    /// Seconds the alert popup stays when the pointer is not on it; 0 keeps it until it is closed. Default 7.
    public var alertPopupSeconds: Double
    /// A click outside the widget closes the alert popup. Default off.
    public var alertPopupClickAway: Bool
    /// Another alert while the popup is open: "list" (default, listed under it), "queue" (after it) or "newest".
    public var alertPopupMany: String
    /// After a pick sent from the alert popup: "stay" (default, the popup shows its result) or "session" (opens it).
    public var popupSendOpens: String
    /// The alert sounds' volume in percent of the system volume. Default 100.
    public var alertVolume: Double
    /// A decision answered outside the widget pops up with a sound (Automatic decisions). Default on.
    public var autoDecisionPopup: Bool
    /// Seconds that popup stays while the pointer is not on it; 0 keeps it until it is closed. Default 5.
    public var autoDecisionSeconds: Double
    /// Its sound: a system sound name, "same" (`alertSound`) or "none". Default "Tink".
    public var autoDecisionSound: String
    /// Seconds a widget note stays before it fades; 0 keeps it until it is closed. Default 6. A note with a button
    /// stays at least 10 s.
    public var noteSeconds: Double
    /// A global shortcut opens and closes the widget (`openShortcut`). Default on, with ⌃⌥⌘W.
    public var openShortcutEnabled: Bool
    /// The shortcut, as a Carbon key code and modifier mask (`HotkeyChord`).
    public var openShortcut: WidgetShortcutChord
    /// A click on a file link in a card, a prompt or a transcript (`FileLinkClick`): "genesis-markdown" (default, a
    /// note in Genesis Markdown when it is installed, any other file in its default app), "default-app" or "ask".
    public var fileLinkClick: String
    /// A decision card's Context section: "folded" (default, at the hub card's height with Show all) or "open".
    public var decisionContext: String
    /// A decision card's Code section, the lines of each file it cites: "show" (default) or "hide".
    public var decisionCode: String
    /// Where a decision card puts the agent's reason for its pick: "option" (default, under the recommended option)
    /// or "above" (above the options, as the hub's Inbox card).
    public var decisionProposal: String
    /// The Usage module's own preferences; nil (a state saved before the module) reads as the defaults.
    public var usage: WidgetUsagePreferences?
    public var tasks: WidgetTasksPreferences?

    public var layout: WidgetLayoutConfiguration {
        WidgetLayoutConfiguration(
            topModules: topModules, sideGroups: sideGroups, separated: sideLayout == "separated",
            sidePosition: sidePosition, topPosition: topPosition, hoverPreviews: hoverPreviews)
    }
    public var quietSeconds: Int
    public var voiceProvider: String
    public var voiceAccount: String?
    public var voiceModel: String?
    public var voiceLanguage: String

    /// What the hub stores before anything is set (`widgetPreferencesSchema.parse({})`), for a reader that has no
    /// snapshot yet. `WidgetPreferencesStoreTests` holds it to the hub's own output (GenesisKitFixtures/Widget
    /// `preferences-defaults.json`), so it cannot drift from zod.
    public static let hubDefaults = WidgetPreferences(
            excludedKeys: [],
            projects: [],
            sessions: [],
            showChanges: true,
            showWidget: false,
            placement: "both",
            side: "right",
            topModules: ["agents"],
            sideGroups: [["agents"], ["capture", "shelf"], ["focus", "voice", "tasks"]],
            sideLayout: "joined",
            sidePosition: 0.5,
            topPosition: 0.5,
            hoverPreviews: true,
            sideStyle: "modular",
            joinedEdges: true,
            glassEffect: true,
            panelBackground: "dark",
            previewQuestion: true,
            display: "",
            providers: [],
            alertDecisions: true,
            alertAnswers: true,
            alertSound: "Glass",
            alertPopup: true,
            alertSummary: true,
            alertCompactAnswer: true,
            previewFilter: "needs-you",
            previewSort: "attention",
            previewReadHours: 24,
            alertAnswerSound: "same",
            alertFlashSeconds: 5,
            replyNames: "selected-or-newest",
            inboxComposer: "top",
            bubbleTooltip: "auto",
            railOrder: "list",
            decisionClick: "stage",
            decisionCommandSwaps: true,
            ownAnswerReturn: "stage",
            ownAnswerEmptyReturn: "send",
            dialogAnswer: "press",
            previewWidth: 324,
            stagedReminder: true,
            stagedOnLeave: "ask",
            sendCloseSeconds: 2.5,
            markReadOn: "click",
            previewEntryWidth: "wide",
            inboxFilter: "all",
            overviewFilter: "all",
            overviewSummary: true,
            composerVoice: "ask",
            alertPopupSeconds: 7,
            alertPopupClickAway: false,
            alertPopupMany: "list",
            popupSendOpens: "stay",
            alertVolume: 100,
            autoDecisionPopup: true,
            autoDecisionSeconds: 5,
            autoDecisionSound: "Tink",
            noteSeconds: 6,
            openShortcutEnabled: true,
            openShortcut: WidgetShortcutChord(keyCode: 13, modifiers: 6400),
            fileLinkClick: "genesis-markdown",
            decisionContext: "folded",
            decisionCode: "show",
            decisionProposal: "option",
            quietSeconds: 15,
            voiceProvider: "xai",
            voiceLanguage: "")
}
/// The inbox item a follow-up answers, sent as its payload's `replyTo` and delivered as a "Reply to: <title>" line.
public struct WidgetReplyTo: Codable, Equatable, Sendable {
    public var id: String
    public var kind: String
    public var title: String?
    /// The start of the item's text, for an item with no title.
    public var excerpt: String?
    public var number: Int?

    public init(card: WidgetCard) {
        id = card.sourceId
        kind = card.kind.rawValue
        number = card.kind == "decision" ? card.number : nil
        let title = Self.line(card.title)
        self.title = title.isEmpty ? nil : title
        let excerpt = title.isEmpty ? Self.line(card.fullText) : ""
        self.excerpt = excerpt.isEmpty ? nil : excerpt
    }

    /// What the composer and the message show: the title, else the excerpt.
    public var label: String { title ?? excerpt ?? kind }

    /// One line of at most 160 characters: the wire takes 500, and a reply needs only enough to recognise the item.
    private static func line(_ text: String) -> String {
        let flat = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return flat.count > 160 ? String(flat.prefix(159)) + "…" : flat
    }
}
/// A global shortcut as the widget preferences store it: a Carbon virtual key code and a Carbon modifier mask.
public struct WidgetShortcutChord: Codable, Equatable, Sendable {
    public var keyCode: UInt32
    public var modifiers: UInt32

    public init(keyCode: UInt32, modifiers: UInt32) {
        self.keyCode = keyCode
        self.modifiers = modifiers
    }

    /// ⌃⌥⌘W: the dictation shortcut's family (⌃⌥⌘D), and no macOS or common app shortcut.
    public static let defaultOpen = WidgetShortcutChord(
        keyCode: 0x0D, modifiers: HotkeyChord.control | HotkeyChord.option | HotkeyChord.command)

    public var hotkey: HotkeyChord { HotkeyChord(keyCode: keyCode, modifiers: modifiers) }
}

extension WidgetPreferences {
    /// The shortcut that opens the widget, or nil while it is off. A stored chord without ⌘, ⌥ or ⌃ would take a
    /// plain key from every app, so the default stands in for it.
    public var openShortcutChord: WidgetShortcutChord? {
        guard openShortcutEnabled else { return nil }
        let chord = openShortcut
        let required = HotkeyChord.command | HotkeyChord.option | HotkeyChord.control
        return chord.modifiers & required != 0 ? chord : .defaultOpen
    }

    /// Whether the top notch and the side widget show: "Show the widget" and "Visible edges" (`placement`) together.
    public var shownEdges: (top: Bool, side: Bool) {
        (showWidget && placement != "side", showWidget && placement != "top")
    }

    /// Shows or hides each edge through those two preferences. Both hidden turns the widget off and keeps `placement`,
    /// so General's "Show the widget" brings back the edges that were visible last.
    public mutating func showEdges(top: Bool, side: Bool) {
        guard top || side else {
            showWidget = false
            return
        }
        showWidget = true
        placement = top && side ? "both" : top ? "top" : "side"
    }
}

public struct WidgetOutgoing: Codable, Identifiable, Equatable, Sendable {
    public struct Receipt: Codable, Equatable, Sendable {
        public var channel: String
        public var delivered: Bool
        public var at: Double
        public var detail: String?
        public var entryId: String?
    }
    public var id: String
    public var target: WidgetTarget
    public var payload: WidgetJSON
    public var assetIds: [String]
    public var createdAt: Double
    public var sequence: Int
    public var state: String
    public var error: String?
    public var receipt: Receipt?
    public var dispatchedAt: Double?
    /// Its attachments are already serialized and must not change in place: dispatching, sent,
    /// unknown, or waiting for a route behind a session-queue reservation. Mirrors `assertEditable`
    /// in `src/hub/lib/composer/assets.ts`.
    public var freezesAssets: Bool {
        ["dispatching", "sent", "unknown"].contains(state)
            || (state == "waiting-route" && receipt?.channel == "session-queue")
    }
    /// The composer text. A form sent without any keeps a "Form answer" label, because its payload stores `text: ""`.
    public var text: String {
        guard case .object(let fields) = payload, case .string(let value) = fields["text"],
            fields["kind"] != .string("form") || !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            return "Form answer"
        }
        return value
    }
    public var isSettled: Bool { state == "sent" || state == "cancelled" }
    /// Not yet in delivery, so the hub still lets the user edit or cancel it (`changeOutgoing`). A preparing or
    /// review message blocks its conversation, so these controls must not wait for a failure.
    public var isWithdrawable: Bool { ["preparing", "review", "queued", "failed", "waiting-route"].contains(state) }
    /// Delivery stopped and needs the user: Retry and another destination are offered.
    public var needsRecovery: Bool { ["failed", "waiting-route", "unknown"].contains(state) }
    public static let shownHistory = 20
    /// The last 20 messages plus every older unsettled one: an unsettled message blocks its whole conversation, so
    /// its Retry, Edit and review controls must stay reachable. Mirrors `shownOutgoing` in src/utils/widget/types.ts.
    public static func shown(_ messages: [WidgetOutgoing]) -> [WidgetOutgoing] {
        let start = messages.count - shownHistory
        return messages.enumerated().filter { $0.offset >= start || !$0.element.isSettled }.map(\.element)
    }
}
public struct WidgetState: Codable, Equatable, Sendable {
    public var version: Int
    public var revision: Int
    public var selectedKey: String?
    public var preferences: WidgetPreferences
    public var assets: [String: WidgetAsset]
    public var drafts: [String: WidgetDraft]
    public var outgoing: [WidgetOutgoing]
    /// A decision link asked the running widget to show this decision (`tools hub widget show-decision`).
    public var showDecision: WidgetShowDecision?
    public var meetingRecordingWarning: String?
    /// Set when `preferences` did not decode (a hub older or newer than this build): `preferences` then holds
    /// `WidgetPreferences.hubDefaults`, and `WidgetPreferencesStore` shows its last good value instead and reports
    /// the failure once, so a stale app beside newer hub code never blanks the widget. Never encoded.
    public var preferencesUnreadable: String? = nil

    enum CodingKeys: String, CodingKey {
        case version, revision, selectedKey, preferences, assets, drafts, outgoing, showDecision, meetingRecordingWarning
    }
}

extension WidgetState {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        version = try container.decode(Int.self, forKey: .version)
        revision = try container.decode(Int.self, forKey: .revision)
        selectedKey = try container.decodeIfPresent(String.self, forKey: .selectedKey)
        do {
            preferences = try container.decode(WidgetPreferences.self, forKey: .preferences)
        } catch {
            preferences = .hubDefaults
            preferencesUnreadable = String(describing: error)
        }
        assets = try container.decode([String: WidgetAsset].self, forKey: .assets)
        drafts = try container.decode([String: WidgetDraft].self, forKey: .drafts)
        outgoing = try container.decode([WidgetOutgoing].self, forKey: .outgoing)
        showDecision = try container.decodeIfPresent(WidgetShowDecision.self, forKey: .showDecision)
        meetingRecordingWarning = try container.decodeIfPresent(String.self, forKey: .meetingRecordingWarning)
    }
}
public struct WidgetShowDecision: Codable, Equatable, Sendable {
    public var id: String
    public var at: Double
}
public struct WidgetActivityEvent: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var sourceId: String
    public var at: Double
    public var title: String
    public var body: String
}

/// The agent that stored a decision's answer (`answeredBy` of the decision row, `callerBrief` in
/// src/utils/agent/identity/caller-record.ts): its harness, session and model, so a surface names it beside
/// `answeredVia`.
public struct WidgetAnsweredBy: Codable, Hashable, Sendable {
    public var harness: String
    public var session: String?
    public var model: String?
    /// The widget key of that session when the widget lists it, so the agent's name opens it; nil from the hub's inbox
    /// (which opens its own row of `session`) and from an older hub.
    public var sessionKey: String?

    public init(harness: String, session: String? = nil, model: String? = nil, sessionKey: String? = nil) {
        self.harness = harness
        self.session = session
        self.model = model
        self.sessionKey = sessionKey
    }
}

public struct WidgetInboxItem: Codable, Equatable, Sendable {
    public struct Message: Codable, Equatable, Sendable {
        public var text: String
        public var more: Bool?
        public var origin: String?
    }
    public struct Reply: Codable, Equatable, Sendable {
        public var question: String
        public var text: String
        public var more: Bool?
        public var origin: String?
    }
    public var reply: Reply? = nil
    public var message: Message? = nil
    /// Who posted it when no agent session did: a script, a daemon, a monitor. Such an item has no session to open.
    var origin: String? { message?.origin ?? reply?.origin }
    var openTitle: String {
        if origin != nil { return message == nil ? "Read answer" : "Read message" }
        return needsAnswer && (options ?? []).isEmpty ? "Answer in its session" : "Open in its session"
    }
    public var id: String
    public var sourceId: String
    public var kind: String
    public var key: String
    public var at: Double
    public var needsAnswer: Bool
    /// A short title (a decision's title or prompt, an answer's question) and a decision's number, for alerts.
    public var title: String? = nil
    public var number: Int? = nil
    /// An open decision's context under its title (at most 600 characters), for the alert popup.
    public var summary: String? = nil
    /// How many items this entry stands for: an answers group lists only its newest item.
    public var count: Int? = nil
    /// A decision's options and recommended letter, so the inbox of every session can stage a pick in place.
    public var options: [String]? = nil
    public var recommended: String? = nil
    public var revision: Int? = nil
    /// A staged decision's unsent pick and note; see `WidgetCard.draftOption`.
    public var draftOption: String? = nil
    public var draft: String? = nil
    /// When the pick or note was staged; see `WidgetCard.draftedAt`.
    public var draftedAt: Double? = nil
    /// A decision answered outside the widget (`WidgetInboxSummary.answeredElsewhere`): the chosen letters, the
    /// answer, and who stored it ("agent" or "automatic_heuristic").
    public var option: String? = nil
    public var answer: String? = nil
    public var answeredVia: String? = nil
    /// The agent that stored that answer; nil when none did, and from an older hub.
    public var answeredBy: WidgetAnsweredBy? = nil
    /// A decision row's last write (epoch ms): `reconcileStaged` drops an optimistic pick once the row changed after
    /// the pick was asked for, whatever the row now holds. Nil from an older hub.
    public var updatedAt: Double? = nil
    /// `message` when the newest answer of the entry is an agent message, so the popup says "New message".
    public var tag: String? = nil
    /// A decision that takes any set of its options; see `WidgetCard.multiple`. Absent means one option.
    public var multiple: Bool? = nil
    /// The asking session, when another agent's thread started it; see `WidgetDecisionDetails.askedIn`.
    public var askedIn: String? = nil
    /// An answer or message already read (`WidgetInboxSummary.recentlyRead`): its row is dimmed, has no unread dot,
    /// and no count includes it. Nil for every unread or waiting item, and from an older hub.
    public var read: Bool? = nil
    /// `multiple`, false when the hub left it out.
    public var takesSeveral: Bool { kind == "decision" && multiple == true }
    public var isStaged: Bool { kind == "decision" && needsAnswer && (draftOption != nil || draft != nil) }
    public var isAnsweredElsewhere: Bool { kind == "decision" && !needsAnswer && answeredVia != nil }
    var isUnreadEntry: Bool { !needsAnswer && read != true && (kind == "answer" || kind == "result") }
    var isRead: Bool { read == true }
    var representedCount: Int { max(1, count ?? 1) }
}
public struct WidgetInboxSession: Codable, Equatable, Sendable {
    public var key: String
    public var unread: Int
    public var needsAnswer: Int
    public var latest: WidgetInboxItem?
    public var unreadItem: WidgetInboxItem?
    public var pendingItem: WidgetInboxItem?
    /// The session's listed entries for the inbox overview, waiting ones first, then newest; nil from an older hub.
    public var items: [WidgetInboxItem]? = nil
    /// The session's entries `items` leaves out for the per-session limit; nil when it lists them all.
    public var hiddenItems: Int? = nil
}
public struct WidgetInboxSummary: Codable, Equatable, Sendable {
    public var badgeCount: Int? = nil
    public struct Profile: Codable, Equatable, Sendable { public var hostId: String }
    public var unread: Int
    public var needsAnswer: Int
    public var complete: Bool
    public var truncated: Bool
    public var sessions: [WidgetInboxSession]
    /// Every staged decision, uncapped (a session's `items` stop at eight); nil from an older hub.
    public var staged: [WidgetInboxItem]? = nil
    /// Decisions answered outside the widget in the last week, newest first, at most 20; nil from an older hub.
    public var answeredElsewhere: [WidgetInboxItem]? = nil
    /// Uncapped pending decision IDs; absent from older hubs. Only complete snapshots are authoritative.
    public var pendingDecisionIDs: [String]? = nil
    /// The answers and messages already read in the last `previewReadHours` hours, newest first, at most 50 (the hub's
    /// `RECENTLY_READ_MAX`), each with `read` set: the Items list draws them dimmed below the unread entries. Nil from an older hub.
    public var recentlyRead: [WidgetInboxItem]? = nil
    public var profile: Profile?
    public static let empty = WidgetInboxSummary(unread: 0, needsAnswer: 0, complete: false, truncated: false, sessions: [])
}

public struct WidgetSnapshot: Codable, Equatable, Sendable {
    /// An opted-in watch stream may reuse the full session list from its preceding frame.
    public var reuseSessions: Bool? = nil
    public var notifications: WidgetInboxSummary? = nil
    public var rosterLoading: Bool? = nil
    public struct Changes: Codable, Equatable, Sendable {
        public struct File: Codable, Identifiable, Equatable, Sendable {
            public var path: String
            public var at: String
            public var source: String
            public var id: String { path }
        }
        public var available: Bool
        public var files: [File]
    }
    public var version: Int
    public var state: WidgetState
    public var sessions: [WidgetSession]
    public var cards: [WidgetCard]
    public var activity: [WidgetActivityEvent]?
    public var manifests: [String: WidgetVideoManifest]
    public var changes: Changes?
    public var errors: [String]
    public var selectedKey: String?
    /// Token for a completed targeted decision lookup, absent when the decision source failed.
    public var decisionLookup: String? = nil
    /// Other sessions whose cards this snapshot carries too (the ones that need you), so opening one waits for nothing.
    public var warmKeys: [String]? = nil
}

public enum WidgetSelection {
    public static func initial(persisted: String?, visibleKeys: [String]) -> String {
        if let persisted, !persisted.isEmpty { return persisted }
        return visibleKeys.first ?? ""
    }
}

public struct WidgetSourceContext: Codable, Hashable, Sendable {
    public var sessionId: String
    public var agent: String?
    public var agentLabel: String?
    public var aiAgent: String?
    public var project: String?
    public var cwd: String?
    public var repoRoot: String?
    public var branch: String?
    public var commitSha: String?
    public var isWorktree: Bool?
    public var worktreePath: String?
}

public struct WidgetTranscriptAnchor: Codable, Equatable, Sendable {
    public var kind: String
    public var provider: String?
    public var sessionId: String?
    public var receivedAt: Double
    public var messageId: String?
    public var turnId: String?
    public var toolCallId: String?
}

public struct WidgetReceiptContext: Codable, Equatable, Sendable {
    public struct Window: Codable, Equatable, Sendable {
        public var status: String
        public var detail: String
        public var before: [TranscriptTurn]
        public var around: [TranscriptTurn]
        public var after: [TranscriptTurn]
        public var bytesRead: Int
        public var fileSize: Int
        public var truncated: Bool
        public var skippedLines: Int
        public var anchorOffset: Int?
    }
    public var id: String
    public var sourceContext: WidgetSourceContext?
    public var transcriptAnchor: WidgetTranscriptAnchor
    public var transcript: Window?
    public var error: String?
}

/// A numbered decision shows its number wherever its title shows: "DECISION 20: Which mods to build next" (Martin,
/// 2026-10-23: "i dont see decision number anywhere around this and i should"). The chat, the log and the widget
/// then name it the same way.
public enum WidgetDecisionTitle {
    public static func numbered(_ title: String, number: Int?) -> String {
        number.map { "DECISION \($0): " + title } ?? title
    }
}

public extension WidgetCard {
    var numberedTitle: String { WidgetDecisionTitle.numbered(title, number: number) }
}

public extension WidgetInboxItem {
    var numberedTitle: String? { title.map { WidgetDecisionTitle.numbered($0, number: number) } }
}
