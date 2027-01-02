import Foundation
import GenesisKitBase
import SwiftUI

// The times of an item on the native Work screen: a checked mirror of the web's `timeVerdict`, `timeText`,
// `timeMark` and `timeTip` (src/work/ui/lib/time-tone.ts), of its date words (src/work/ui/lib/dates.ts) and of the
// keys of "web.settings" the native screen follows (src/work/ui/lib/settings.ts). The web's code is the engine of
// record; the tables under src/work/ui/lib/__fixtures__/ are what it answers, and `WorkLooksTests` fails when this
// file answers one of their cases otherwise.

// MARK: Settings

/// The time settings (`time` in the web settings), named as the web names them: `text` is "auto", "relative" or
/// "absolute"; a due day `soonDays` ahead or fewer is due soon; a change or a wait older than `staleDays` is stale.
public struct WorkTimeOptions: Equatable, Sendable {
    public var text: String
    public var tones: Bool
    public var soonDays: Int
    public var staleDays: Int

    public init(text: String = "auto", tones: Bool = true, soonDays: Int = 3, staleDays: Int = 14) {
        self.text = text
        self.tones = tones
        self.soonDays = soonDays
        self.staleDays = staleDays
    }

    /// The web's defaults (`TIME_DEFAULTS`).
    public static let web = WorkTimeOptions()
}

/// How a row of the History shows its time (the web's `activityTime` setting): its day and time ("9. 12. 17:48"), the
/// time alone under the day's heading ("17:48"), or for today's rows how long ago ("54 min ago").
public enum WorkHistoryTime: String, Sendable, CaseIterable {
    case dayTime, time, relative
}

/// The keys of "web.settings" the native screen follows, read as the web reads them (`parseSettingsDoc` and
/// `settingsFor`): the document or the flat settings of an older build, a project's own values over the global ones,
/// and each value the web refuses back at its default, one by one.
public struct WorkWebSettings: Equatable, Sendable {
    public let time: WorkTimeOptions
    public let labelFill: WorkLabelFill
    public let historyTime: WorkHistoryTime
    /// The whole days an item may stay in a state before it is stale (the web's `staleDays`).
    public let stateDays: [String: Int]
    /// The A key claims at once instead of opening the worker menu (`assignKey`: "claim").
    public let claimsAtOnce: Bool
    /// A state change asks for its proof or reason in a dialog, not inside the state menu (`stateFollowUp`: "dialog").
    public let asksInDialog: Bool

    public static let defaults = WorkWebSettings(jsonData: nil)

    /// The raw JSON of "web.settings"; a missing or unreadable document gives the web's defaults.
    public init(jsonData: Data?, project: String? = nil) {
        var fields: [String: GenesisToolsJSON] = [:]
        if let doc = WorkUIJSON.object(WorkUIJSON.decode(jsonData)) {
            if doc.keys.contains("global") {
                fields = WorkUIJSON.object(doc["global"]) ?? [:]
                if let project, let own = WorkUIJSON.object(WorkUIJSON.object(doc["projects"])?[project]) {
                    // A key the project names replaces the global one whole; a value it names wrongly is the default.
                    fields.merge(own) { _, own in own }
                }
            } else {
                fields = doc
            }
        }
        time = Self.time(fields["time"])
        labelFill = WorkUIJSON.object(fields["labels"]).flatMap { WorkUIJSON.string($0["fill"]) }
            .flatMap(WorkLabelFill.init(rawValue:)) ?? .soft
        historyTime = WorkUIJSON.string(fields["activityTime"]).flatMap(WorkHistoryTime.init(rawValue:)) ?? .dayTime
        stateDays = Self.stateDays(fields["staleDays"])
        claimsAtOnce = WorkUIJSON.string(fields["assignKey"]) == "claim"
        asksInDialog = WorkUIJSON.string(fields["stateFollowUp"]) == "dialog"
    }

    private static func time(_ value: GenesisToolsJSON?) -> WorkTimeOptions {
        guard let fields = WorkUIJSON.object(value) else { return .web }
        let text = WorkUIJSON.string(fields["text"]).flatMap { WorkTimeRules.texts.contains($0) ? $0 : nil }
        return WorkTimeOptions(text: text ?? WorkTimeOptions.web.text,
                               tones: WorkUIJSON.bool(fields["tones"]) ?? WorkTimeOptions.web.tones,
                               soonDays: WorkUIJSON.int(fields["soonDays"], in: 1...60) ?? WorkTimeOptions.web.soonDays,
                               staleDays: WorkUIJSON.int(fields["staleDays"], in: 1...365) ?? WorkTimeOptions.web.staleDays)
    }

    private static func stateDays(_ value: GenesisToolsJSON?) -> [String: Int] {
        let fields = WorkUIJSON.object(value)
        var days = WorkTimeRules.stateStaleDays
        for (state, fallback) in WorkTimeRules.stateStaleDays {
            days[state] = WorkUIJSON.int(fields?[state], in: 1...365) ?? fallback
        }
        return days
    }
}

// MARK: Verdict

/// The status and tone of one time, named as the web names them: `status` is overdue, today, soon, later, done, stale
/// or plain; `tone` a tone id (danger, warn, info, muted) or nil for the ink of its place; `words` what it means
/// ("2 days overdue"), for the tooltip and VoiceOver.
public struct WorkTimeVerdict: Equatable, Sendable {
    public let status: String
    public let tone: String?
    public let words: String?

    public init(status: String, tone: String? = nil, words: String? = nil) {
        self.status = status
        self.tone = tone
        self.words = words
    }
}

/// The rules behind the verdict that the web keeps as constants.
public enum WorkTimeRules {
    /// The whole days a state may last before it is stale, when the settings name none (`STATE_STALE_DAYS`).
    public static let stateStaleDays: [String: Int] = ["active": 3, "fixed": 7, "reopened": 2]
    static let texts: Set<String> = ["auto", "relative", "absolute"]
    static let openStates: Set<String> = ["spotted", "open", "active", "fixed", "reopened"]
    /// The states in which the work has started: a start day behind them is no longer late.
    static let started: Set<String> = ["active", "fixed"]
    static let planDays: Set<String> = ["due", "start", "snoozedUntil"]
    static let kindWords: [String: String] = [
        "due": "Due", "start": "Starts", "snoozedUntil": "Snoozed until", "created": "Created", "updated": "Changed",
        "closed": "Closed", "waitingSince": "Waiting since", "stateSince": "In this state since",
    ]

    static func days(_ count: Int) -> String {
        count == 1 ? "1 day" : "\(count) days"
    }
}

/// The verdict of one time by whole calendar days from `now` (the web's `timeVerdict`): the day before, the day itself
/// and the day after are three answers. With the tones off the status and its words stay and the tone goes.
public func workTimeVerdict(kind: String, at: String, state: String, options: WorkTimeOptions, now: Date,
                            calendar: Calendar,
                            stateDays: [String: Int] = WorkTimeRules.stateStaleDays) -> WorkTimeVerdict {
    guard let ahead = WorkDateWords.daysFrom(at, now: now, calendar: calendar) else {
        return WorkTimeVerdict(status: "plain")
    }
    let verdict = workJudge(kind: kind, ahead: ahead, state: state, options: options, stateDays: stateDays)
    return options.tones ? verdict : WorkTimeVerdict(status: verdict.status, words: verdict.words)
}

private func workJudge(kind: String, ahead: Int, state: String, options: WorkTimeOptions,
                       stateDays: [String: Int]) -> WorkTimeVerdict {
    let open = WorkTimeRules.openStates.contains(state)
    let days = WorkTimeRules.days
    switch kind {
    case "due":
        if !open { return WorkTimeVerdict(status: "done", tone: "muted") }
        if ahead < 0 { return WorkTimeVerdict(status: "overdue", tone: "danger", words: "\(days(-ahead)) overdue") }
        if ahead == 0 { return WorkTimeVerdict(status: "today", tone: "warn", words: "due today") }
        if ahead <= options.soonDays {
            return WorkTimeVerdict(status: "soon", tone: "info", words: ahead == 1 ? "due tomorrow" : "due in \(days(ahead))")
        }
        return WorkTimeVerdict(status: "later")
    case "start":
        if !open { return WorkTimeVerdict(status: "done", tone: "muted") }
        if WorkTimeRules.started.contains(state) { return WorkTimeVerdict(status: "plain") }
        if ahead < 0 {
            return WorkTimeVerdict(status: "overdue", tone: "warn", words: "not started, \(days(-ahead)) late")
        }
        if ahead == 0 { return WorkTimeVerdict(status: "today", tone: "info", words: "starts today") }
        return WorkTimeVerdict(status: "later")
    case "snoozedUntil":
        return ahead <= 0 ? WorkTimeVerdict(status: "today", tone: "info", words: "comes back today")
            : WorkTimeVerdict(status: "later")
    case "updated", "waitingSince":
        let age = -ahead
        guard open, age > options.staleDays else { return WorkTimeVerdict(status: "plain") }
        let words = kind == "updated" ? "no change in" : "waiting"
        return WorkTimeVerdict(status: "stale", tone: "warn", words: "\(words) \(days(age))")
    case "stateSince":
        let age = -ahead
        guard open, let limit = stateDays[state], age > limit else { return WorkTimeVerdict(status: "plain") }
        let label = WorkLabelVocab.stateLabel(state).lowercased()
        return WorkTimeVerdict(status: "stale", tone: "warn",
                               words: "\(label) for \(days(age)), longer than the \(days(limit)) it may")
    default:
        return WorkTimeVerdict(status: "plain")
    }
}

// MARK: Words of a time

/// Where a time sits: a narrow list cell (short forms, relative when the setting says "as fits"), or a property row
/// with room for the day, the clock and the words.
public enum WorkTimeRoom: String, Sendable {
    case cell, row
}

/// The text, the short words and the tooltip of a time (the web's `timeText`, `timeMark`, `timeTip`).
public enum WorkTimeWords {
    /// True when a time reads relative in its place: always, or "auto" for a moment in a cell.
    public static func readsRelative(kind: String, text: String, room: WorkTimeRoom) -> Bool {
        text == "relative" || (text == "auto" && room == .cell && !WorkTimeRules.planDays.contains(kind))
    }

    /// "Dec 18", "in 3 d", "20:55" in a cell; "Dec 18, 2027", "Dec 8, 20:55", "5 min ago" in a row.
    public static func text(kind: String, at: String, text: String, room: WorkTimeRoom, now: Date,
                            calendar: Calendar) -> String {
        if readsRelative(kind: kind, text: text, room: room) {
            // A change is never ahead of now: a list's clock is up to a minute behind a row that changed just now.
            let now = WorkTimeRules.planDays.contains(kind) ? now : max(now, WorkMoment(at, calendar: calendar)?.date ?? now)
            return room == .cell ? WorkDateWords.cellAge(at, now: now, calendar: calendar)
                : WorkDateWords.text(at, style: "relative", now: now, calendar: calendar)
        }
        let isDay = WorkMoment.isDayText(at)
        if room == .cell {
            if !isDay, WorkDateWords.daysFrom(at, now: now, calendar: calendar) == 0,
               let moment = WorkMoment(at, calendar: calendar) {
                return WorkDateWords.clock(moment.date, calendar: calendar)
            }
            return WorkDateWords.cellDay(at, now: now, calendar: calendar)
        }
        return WorkDateWords.text(at, style: isDay ? "day" : "dayTime", now: now, calendar: calendar)
    }

    /// The short words beside a toned time, so its colour is never the only cue ("3 d late", "today", "in 2 d",
    /// "stale"); nil for a time that carries no tone.
    public static func mark(at: String, verdict: WorkTimeVerdict, now: Date, calendar: Calendar) -> String? {
        guard verdict.tone != nil else { return nil }
        let ahead = WorkDateWords.daysFrom(at, now: now, calendar: calendar) ?? 0
        switch verdict.status {
        case "overdue": return "\(-ahead) d late"
        case "today": return "today"
        case "soon": return ahead == 1 ? "tomorrow" : "in \(ahead) d"
        case "stale": return "stale"
        default: return nil
        }
    }

    /// What the time is, its exact day and clock, and what its tone means: "Due Dec 18 (2 days overdue)".
    public static func tip(kind: String, at: String, verdict: WorkTimeVerdict, now: Date, calendar: Calendar) -> String {
        let exact = "\(WorkTimeRules.kindWords[kind] ?? kind) \(WorkDateWords.text(at, style: "dayTime", now: now, calendar: calendar))"
        return verdict.words.map { "\(exact) (\($0))" } ?? exact
    }
}

/// What a `WorkTimeCell` draws at one moment: the same answers as the web's `TimeCell`.
public struct WorkTimeLook: Equatable, Sendable {
    public let verdict: WorkTimeVerdict
    public let text: String
    /// The short words beside a toned date in a row ("3 d late"); nil in a cell and where the text is relative.
    public let mark: String?
    public let tip: String
    /// The SF Symbol beside a toned time: late an alert, today a calendar, soon a clock, stale an hourglass.
    public let glyph: String?

    public init(kind: String, at: String, state: String, options: WorkTimeOptions, room: WorkTimeRoom,
                stateDays: [String: Int] = WorkTimeRules.stateStaleDays, now: Date, calendar: Calendar) {
        verdict = workTimeVerdict(kind: kind, at: at, state: state, options: options, now: now, calendar: calendar,
                                  stateDays: stateDays)
        text = WorkTimeWords.text(kind: kind, at: at, text: options.text, room: room, now: now, calendar: calendar)
        mark = room == .row && !WorkTimeWords.readsRelative(kind: kind, text: options.text, room: room)
            ? WorkTimeWords.mark(at: at, verdict: verdict, now: now, calendar: calendar) : nil
        tip = WorkTimeWords.tip(kind: kind, at: at, verdict: verdict, now: now, calendar: calendar)
        glyph = verdict.tone == nil ? nil : Self.glyphs[verdict.status]
    }

    static let glyphs = ["overdue": "exclamationmark.circle", "today": "calendar.badge.clock", "soon": "clock",
                         "stale": "hourglass"]

    /// What VoiceOver reads: the text, the short words and what the tone means.
    public var spoken: String {
        [text, mark, verdict.words].compactMap { $0 }.joined(separator: ", ")
    }
}

/// One time of an item that can be late, due soon or stale (a due or start day, a snooze end, its last change, a wait,
/// how long it is in its state): its text as the settings say, its tone with a glyph so the colour is never the only
/// cue (and the short words "3 d late" where a row has room), and the exact time with what the tone means in the
/// tooltip. It keeps its own clock: it draws again at midnight, and every minute while its text counts minutes.
public struct WorkTimeCell: View {
    let kind: String
    let at: String
    let state: String
    let options: WorkTimeOptions
    let room: WorkTimeRoom
    let stateDays: [String: Int]

    public init(kind: String, at: String, state: String, options: WorkTimeOptions, room: WorkTimeRoom = .cell,
                stateDays: [String: Int] = WorkTimeRules.stateStaleDays) {
        self.kind = kind
        self.at = at
        self.state = state
        self.options = options
        self.room = room
        self.stateDays = stateDays
    }

    public var body: some View {
        let minutely = WorkTimeWords.readsRelative(kind: kind, text: options.text, room: room)
            && !WorkMoment.isDayText(at)
        TimelineView(WorkTimeSchedule(minutely: minutely)) { context in
            WorkTimeFace(look: WorkTimeLook(kind: kind, at: at, state: state, options: options, room: room,
                                            stateDays: stateDays, now: context.date, calendar: .work),
                         room: room)
        }
    }
}

struct WorkTimeFace: View {
    let look: WorkTimeLook
    let room: WorkTimeRoom

    var body: some View {
        HStack(spacing: 3) {
            if let glyph = look.glyph {
                Image(systemName: glyph).imageScale(.small).accessibilityHidden(true)
            }
            Text(verbatim: look.text).monospacedDigit()
            if let mark = look.mark {
                // The place's own size: these words say what the colour means, so they are read, not glanced at.
                Text(verbatim: mark).padding(.leading, 2)
            }
        }
        .lineLimit(room == .cell ? 1 : 2)
        // A cell's short form is never cut: the time keeps its room and its neighbours give way.
        .fixedSize(horizontal: room == .cell, vertical: false)
        .modifier(WorkToneInk(color: look.verdict.tone.flatMap(WorkLabelPalette.color)))
        .instantTooltip(look.tip)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: look.spoken))
    }
}

/// A tone's colour, or the ink of the place when the time carries no tone.
struct WorkToneInk: ViewModifier {
    let color: Color?

    func body(content: Content) -> some View {
        if let color {
            content.foregroundStyle(color)
        } else {
            content
        }
    }
}

/// The moments a time cell's text or tone can change: the next local midnight, and each minute while it counts
/// minutes.
struct WorkTimeSchedule: TimelineSchedule {
    let minutely: Bool

    func entries(from start: Date, mode: TimelineScheduleMode) -> Entries {
        Entries(minutely: minutely, upcoming: start)
    }

    struct Entries: Sequence, IteratorProtocol {
        let minutely: Bool
        var upcoming: Date?

        mutating func next() -> Date? {
            guard let current = upcoming else { return nil }
            let calendar = Calendar.work
            let midnight = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: current))
                ?? current.addingTimeInterval(86_400)
            if minutely {
                let minute = Date(timeIntervalSinceReferenceDate:
                    (current.timeIntervalSinceReferenceDate / 60).rounded(.down) * 60 + 60)
                upcoming = Swift.min(minute, midnight)
            } else {
                upcoming = midnight
            }
            return current
        }
    }
}

// MARK: Date words

/// A time of an item as the web reads it (`dateOf` in dates.ts): a day (YYYY-MM-DD) at local midnight, a local
/// minute (YYYY-MM-DDTHH:mm, with seconds and a fraction or not), or a timestamp with Z or an offset. Anything else is
/// not a date.
struct WorkMoment {
    let date: Date
    let isDay: Bool

    static func isDayText(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        guard bytes.count == 10, bytes[4] == 45, bytes[7] == 45 else { return false }
        return [0, 1, 2, 3, 5, 6, 8, 9].allSatisfy { bytes[$0] >= 48 && bytes[$0] <= 57 }
    }

    init?(_ text: String, calendar: Calendar) {
        let bytes = Array(text.utf8)
        func number(_ from: Int, _ count: Int) -> Int? {
            guard from + count <= bytes.count else { return nil }
            var value = 0
            for index in from..<(from + count) {
                let byte = bytes[index]
                guard byte >= 48, byte <= 57 else { return nil }
                value = value * 10 + Int(byte - 48)
            }
            return value
        }
        guard bytes.count >= 10, let year = number(0, 4), bytes[4] == 45, let month = number(5, 2), bytes[7] == 45,
              let day = number(8, 2) else { return nil }
        var parts = DateComponents(year: year, month: month, day: day)
        if bytes.count == 10 {
            guard let date = calendar.date(from: parts) else { return nil }
            self.date = date
            isDay = true
            return
        }
        guard (1...12).contains(month), (1...31).contains(day), bytes.count >= 16, bytes[10] == 84,
              let hour = number(11, 2), bytes[13] == 58, let minute = number(14, 2), hour <= 24, minute <= 59
        else { return nil }
        var index = 16
        var second = 0
        var fraction = 0.0
        if index < bytes.count, bytes[index] == 58 {
            guard let value = number(index + 1, 2), value <= 59 else { return nil }
            second = value
            index += 3
            if index < bytes.count, bytes[index] == 46 {
                var end = index + 1
                var scale = 0.1
                while end < bytes.count, bytes[end] >= 48, bytes[end] <= 57 {
                    fraction += Double(bytes[end] - 48) * scale
                    scale /= 10
                    end += 1
                }
                guard end > index + 1 else { return nil }
                index = end
            }
        }
        // Seconds east of UTC that the text names ("Z" or "+05:30"); nil reads the text in the calendar's own zone.
        var offset: Int?
        if index < bytes.count {
            if bytes[index] == 90, index == bytes.count - 1 {
                offset = 0
            } else if bytes[index] == 43 || bytes[index] == 45, bytes.count == index + 6,
                      let hours = number(index + 1, 2), bytes[index + 3] == 58, let minutes = number(index + 4, 2),
                      hours <= 23, minutes <= 59 {
                offset = (hours * 3600 + minutes * 60) * (bytes[index] == 45 ? -1 : 1)
            } else {
                return nil
            }
        }
        // Hour 24 is the exact midnight that ends a day, a fraction of a second after it is none.
        if hour == 24, minute != 0 || second != 0 || fraction != 0 { return nil }
        parts.hour = hour
        parts.minute = minute
        parts.second = second
        var reader = calendar
        // An offset reads the clock in UTC and takes the offset off, so every offset JavaScript reads (up to 23:59)
        // stays one; a zone of that offset cannot be made past 18 hours.
        if offset != nil {
            guard let utc = TimeZone(secondsFromGMT: 0) else { return nil }
            reader.timeZone = utc
        }
        guard let date = reader.date(from: parts) else { return nil }
        self.date = date.addingTimeInterval(fraction - Double(offset ?? 0))
        isDay = false
    }
}

public extension Calendar {
    /// The calendar of every Work date: Gregorian, as the store writes its ISO days, in this Mac's time zone and
    /// locale. The person's own calendar would misread them: a Buddhist one reads "2026-12-18" as the year 1483, and a
    /// Hebrew one has a 13th month that the English month names have no entry for.
    static let work: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .autoupdatingCurrent
        calendar.locale = .autoupdatingCurrent
        return calendar
    }()
}

/// The one date format of the Work screen, as the web writes it (dates.ts `formatDate`, `cellDay`, `cellAge`,
/// `shortDay`, `activityMoment`, `activityDay`): "Dec 18", "Dec 18, 20:26", "5 min ago", "in 3 d", and the
/// activity's "9. 12. 17:48" under "Wednesday 9 December (9. 12.)". Text that is not a date comes back as it was.
public enum WorkDateWords {
    static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    static let monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
                             "October", "November", "December"]
    static let weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
    /// Half a year either side: a day that near reads without its year in a cell.
    static let nearDays = 182

    /// `at` in the web's style: "day" ("Dec 18", with the year when it is another year), "dayTime"
    /// ("Dec 18, 20:26"), or "relative" ("now", "5 min ago", "yesterday", "in 3 d"; a day past two weeks).
    public static func text(_ at: String, style: String, now: Date, calendar: Calendar) -> String {
        guard let moment = WorkMoment(at, calendar: calendar) else { return at }
        switch style {
        case "day":
            return dayLabel(moment.date, now: now, calendar: calendar)
        case "dayTime":
            return moment.isDay ? dayLabel(moment.date, now: now, calendar: calendar)
                : "\(dayLabel(moment.date, now: now, calendar: calendar)), \(clock(moment.date, calendar: calendar))"
        default:
            return relative(moment.date, isDay: moment.isDay, now: now, calendar: calendar)
        }
    }

    /// A day for a narrow cell, never longer than eight characters: "Dec 18" within half a year, else "Mar 2028".
    public static func cellDay(_ at: String, now: Date, calendar: Calendar) -> String {
        guard let moment = WorkMoment(at, calendar: calendar) else { return at }
        let parts = calendar.dateComponents([.year, .month], from: moment.date)
        let month = months[(parts.month ?? 1) - 1]
        return abs(daysBetween(now, moment.date, calendar: calendar)) <= nearDays
            ? "\(month) \(calendar.component(.day, from: moment.date))" : "\(month) \(parts.year ?? 0)"
    }

    /// A relative time for a narrow cell: "now", "5 m", "3 h", "2 d", "in 3 d", "today"; past two weeks the cell's day.
    public static func cellAge(_ at: String, now: Date, calendar: Calendar) -> String {
        guard let moment = WorkMoment(at, calendar: calendar) else { return at }
        switch distance(moment.date, isDay: moment.isDay, now: now, calendar: calendar) {
        case nil:
            return cellDay(at, now: now, calendar: calendar)
        case let .word(word)?:
            return word == "yesterday" ? "1 d" : word == "tomorrow" ? "in 1 d" : word
        case let .count(count, unit, future)?:
            let short = unit == "min" ? "m" : unit
            return future ? "in \(count) \(short)" : "\(count) \(short)"
        }
    }

    /// Whole calendar days from `now` to `at` (negative in the past); nil when it is not a date.
    public static func daysFrom(_ at: String, now: Date, calendar: Calendar) -> Int? {
        WorkMoment(at, calendar: calendar).map { daysBetween(now, $0.date, calendar: calendar) }
    }

    /// "9. 12.", and "23. 10. 2025" in another year than `now`.
    public static func shortDay(_ date: Date, now: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        let day = "\(parts.day ?? 0). \(parts.month ?? 0)."
        return parts.year == calendar.component(.year, from: now) ? day : "\(day) \(parts.year ?? 0)"
    }

    /// "17:48".
    public static func clock(_ date: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }

    /// A day's heading in an item's history: "Today (15. 12.)", "Yesterday (14. 12.)", "Wednesday 9 December (9. 12.)",
    /// with the year in the short day when it is not this year.
    public static func dayHeading(_ day: Date, now: Date, calendar: Calendar) -> String {
        let label: String
        if calendar.isDate(day, inSameDayAs: now) {
            label = "Today"
        } else if let yesterday = calendar.date(byAdding: .day, value: -1, to: calendar.startOfDay(for: now)),
                  calendar.isDate(day, inSameDayAs: yesterday) {
            label = "Yesterday"
        } else {
            let parts = calendar.dateComponents([.weekday, .day, .month], from: day)
            label = "\(weekdays[(parts.weekday ?? 1) - 1]) \(parts.day ?? 0) \(monthNames[(parts.month ?? 1) - 1])"
        }
        return "\(label) (\(shortDay(day, now: now, calendar: calendar)))"
    }

    /// A row's time in an item's history by the setting (the web's `activityMoment`): "relative" reads a row of today
    /// from the last 12 hours how long ago and any other row its day and time; "time" reads the clock alone only under
    /// a day's heading, so a row with no heading above it keeps its day.
    public static func historyTime(_ date: Date, setting: WorkHistoryTime, underHeading: Bool, now: Date,
                                   calendar: Calendar) -> String {
        if setting == .relative, calendar.isDate(date, inSameDayAs: now), now.timeIntervalSince(date) < 12 * 3600 {
            return relative(date, isDay: false, now: now, calendar: calendar)
        }
        let time = clock(date, calendar: calendar)
        return setting == .time && underHeading ? time : "\(shortDay(date, now: now, calendar: calendar)) \(time)"
    }

    // MARK: The web's helpers

    enum Distance: Equatable {
        case word(String)
        case count(Int, unit: String, future: Bool)
    }

    /// JavaScript's `Math.round`: halves go up.
    static func jsRound(_ value: Double) -> Int {
        Int((value + 0.5).rounded(.down))
    }

    /// Whole calendar days from `now` to `date` (negative in the past), counted as the web counts them.
    static func daysBetween(_ now: Date, _ date: Date, calendar: Calendar) -> Int {
        let span = calendar.startOfDay(for: date).timeIntervalSince(calendar.startOfDay(for: now))
        return jsRound(span / 86_400)
    }

    static func dayLabel(_ date: Date, now: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        let label = "\(months[(parts.month ?? 1) - 1]) \(parts.day ?? 0)"
        return parts.year == calendar.component(.year, from: now) ? label : "\(label), \(parts.year ?? 0)"
    }

    static func distance(_ date: Date, isDay: Bool, now: Date, calendar: Calendar) -> Distance? {
        let days = daysBetween(now, date, calendar: calendar)
        if !isDay, days == 0 {
            let minutes = jsRound(now.timeIntervalSince(date) / 60)
            if abs(minutes) < 1 { return .word("now") }
            if abs(minutes) < 60 { return .count(abs(minutes), unit: "min", future: minutes < 0) }
            let hours = jsRound(Double(minutes) / 60)
            return .count(abs(hours), unit: "h", future: hours < 0)
        }
        switch days {
        case 0: return .word("today")
        case -1: return .word("yesterday")
        case 1: return .word("tomorrow")
        default: return abs(days) <= 14 ? .count(abs(days), unit: "d", future: days > 0) : nil
        }
    }

    static func relative(_ date: Date, isDay: Bool, now: Date, calendar: Calendar) -> String {
        switch distance(date, isDay: isDay, now: now, calendar: calendar) {
        case nil: return dayLabel(date, now: now, calendar: calendar)
        case let .word(word)?: return word
        case let .count(count, unit, future)?: return future ? "in \(count) \(unit)" : "\(count) \(unit) ago"
        }
    }
}
