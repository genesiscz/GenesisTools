import Foundation

/// The numbers of a site in words.
enum BrowseWords {
    static func length(_ seconds: Double) -> String {
        let all = Int(seconds.rounded()), hours = all / 3600, minutes = all / 60 % 60, rest = all % 60
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, rest) : String(format: "%d:%02d", minutes, rest)
    }

    /// "3 min 12 s", for what is chosen together.
    static func total(_ seconds: Double) -> String {
        let all = Int(seconds.rounded()), hours = all / 3600, minutes = all / 60 % 60, rest = all % 60
        if hours > 0 { return "\(hours) h \(minutes) min" }
        return minutes > 0 ? "\(minutes) min \(rest) s" : "\(rest) s"
    }

    static func count(_ number: Int) -> String {
        number >= 1_000_000 ? String(format: "%.1f M", Double(number) / 1_000_000) : number >= 10_000 ? "\(number / 1000) k" : ClipsNumbers.whole(number)
    }

    static func head(_ head: BrowseHead) -> String {
        [head.site.title, head.followers.map { "\(count($0)) followers" }, head.live ? "live now" : nil].compactMap { $0 }.joined(separator: " · ")
    }

    private static let reader: ISO8601DateFormatter = {
        let reader = ISO8601DateFormatter()
        reader.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return reader
    }()

    static func date(_ text: String) -> Date? { reader.date(from: text) ?? ISO8601DateFormatter().date(from: text) }

    private static let english = Date.FormatStyle(locale: Locale(identifier: "en_GB"))

    /// "today", "3 days ago", then the day.
    static func age(_ text: String, now: Date = Date()) -> String {
        guard let date = date(text) else { return "" }
        let days = Calendar.current.dateComponents([.day], from: Calendar.current.startOfDay(for: date), to: Calendar.current.startOfDay(for: now)).day ?? 0
        if days <= 0 { return "today" }
        if days == 1 { return "yesterday" }
        let isLong = days > 300
        return days < 7 ? "\(days) days ago" : isLong ? date.formatted(english.day().month(.wide).year()) : date.formatted(english.day().month(.wide))
    }

    static func day(_ text: String) -> String {
        date(text)?.formatted(english.weekday(.abbreviated).day().month(.abbreviated).hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)) ?? text
    }

    /// "1:02:03", "12:30" or "95" as seconds.
    static func seconds(_ text: String) -> Double? {
        let parts = text.split(separator: ":", omittingEmptySubsequences: false).map { Double($0.trimmingCharacters(in: .whitespaces)) }
        guard !parts.isEmpty, parts.count <= 3, parts.allSatisfy({ $0 != nil && $0! >= 0 }) else { return nil }
        return parts.reduce(0) { $0 * 60 + $1! }
    }
}
