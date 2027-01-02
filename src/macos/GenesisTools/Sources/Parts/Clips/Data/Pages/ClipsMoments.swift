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
        let end = start.addingTimeInterval(seconds)
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: end), to: calendar.startOfDay(for: now)).day ?? 0
        let isLate = calendar.component(.hour, from: end) >= 20
        switch days {
        case 0: return calendar.isDate(start, inSameDayAs: now) && calendar.component(.hour, from: start) >= 5 ? "Today" : "Last night"
        case 1: return isLate ? "Last night" : "Yesterday"
        case 2...6: return end.formatted(Date.FormatStyle(locale: english).weekday(.wide))
        default: return end.formatted(Date.FormatStyle(locale: english).day().month(.wide))
        }
    }

    /// "yesterday", "last night", "on Friday", in the middle of a sentence.
    static func ago(_ start: Date?, now: Date = .now) -> String {
        guard let start else { return "some time ago" }
        let night = night(start, lasting: 0, now: now)
        return ["Last night", "Yesterday", "Today"].contains(night) ? night.lowercased() : "on \(night)"
    }

    /// "five hours", "about an hour", "40 minutes"
    static func spoken(_ seconds: Double) -> String {
        let hours = (seconds / 3600).rounded()
        guard seconds >= 3000 else { return Plural.count(max(1, Int((seconds / 60).rounded())), "minute") }
        guard hours > 1 else { return "about an hour" }
        let words = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
        return hours <= 12 ? "\(words[Int(hours) - 2]) hours" : "\(Int(hours)) hours"
    }
}
