import Foundation

extension ClipsTime {
    private static let iso: ISO8601DateFormatter = {
        let reader = ISO8601DateFormatter()
        reader.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return reader
    }()
    private static let plainISO = ISO8601DateFormatter()
    private static let english = Locale(identifier: "en_GB")

    static func date(_ text: String?) -> Date? {
        guard let text else { return nil }
        return iso.date(from: text) ?? plainISO.date(from: text)
    }

    /// "17:00"
    static func hour(_ date: Date, in zone: TimeZone = .current) -> String {
        date.formatted(Date.FormatStyle(locale: english, timeZone: zone).hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))
    }

    /// "Mon 28"
    static func day(_ date: Date, in zone: TimeZone = .current) -> String {
        date.formatted(Date.FormatStyle(locale: english, timeZone: zone).weekday(.abbreviated)) + " " + date.formatted(Date.FormatStyle(locale: english, timeZone: zone).day())
    }

    /// "27 December"
    static func date(_ date: Date, in zone: TimeZone = .current) -> String { date.formatted(Date.FormatStyle(locale: english, timeZone: zone).day().month(.wide)) }

    /// When a stream was, as a person says it in the morning: "Last night", "Yesterday", "Friday".
    static func night(_ start: Date, lasting seconds: Double, now: Date = .now, calendar: Calendar = .current) -> String {
        // A stream of Sunday evening that ended after midnight is the one of Sunday.
        let end = start.addingTimeInterval(seconds)
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: start), to: calendar.startOfDay(for: now)).day ?? 0
        switch days {
        case ...0: return calendar.component(.hour, from: start) >= 5 ? "Today" : "Last night"
        case 1: return !calendar.isDate(end, inSameDayAs: start) || calendar.component(.hour, from: end) >= 20 ? "Last night" : "Yesterday"
        case 2...6: return start.formatted(Date.FormatStyle(locale: english, timeZone: calendar.timeZone).weekday(.wide))
        default: return start.formatted(Date.FormatStyle(locale: english, timeZone: calendar.timeZone).day().month(.wide))
        }
    }

    /// "yesterday", "last night", "on Friday", in the middle of a sentence.
    static func ago(_ start: Date?, lasting seconds: Double = 0, now: Date = .now) -> String {
        guard let start else { return "some time ago" }
        let night = night(start, lasting: seconds, now: now), words = within(night)
        return words == night ? "on \(night)" : words
    }

    /// The name of a night in the middle of a sentence. A day keeps its large letter.
    static func within(_ night: String) -> String { ["Last night", "Yesterday", "Today"].contains(night) ? night.lowercased() : night }

    /// "five hours", "about an hour", "40 minutes"
    static func spoken(_ seconds: Double) -> String {
        let hours = (seconds / 3600).rounded()
        guard seconds >= 3000 else { return Plural.count(max(1, Int((seconds / 60).rounded())), "minute") }
        guard hours > 1 else { return "about an hour" }
        let words = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
        return hours <= 12 ? "\(words[Int(hours) - 2]) hours" : "\(Int(hours)) hours"
    }
}
