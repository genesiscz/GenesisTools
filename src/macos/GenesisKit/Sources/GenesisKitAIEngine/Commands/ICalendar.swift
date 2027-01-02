// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/ICalendar.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation

/// The text of an iCalendar file, which Calendar opens: values escaped, long lines folded.
public enum ICalendar {
    public struct Event: Sendable, Equatable {
        public var uid: String
        public var start: Date
        public var end: Date
        public var summary: String
        public var place = ""
        public var notes = ""
        /// An alert at the start.
        public var alarm = false

        public init(uid: String, start: Date, end: Date, summary: String, place: String = "", notes: String = "",
                    alarm: Bool = false) {
            self.uid = uid
            self.start = start
            self.end = end
            self.summary = summary
            self.place = place
            self.notes = notes
            self.alarm = alarm
        }
    }

    /// The app, as a calendar file names it.
    public struct Owner: Sendable, Equatable {
        public var name: String
        /// What stands behind "@" in the id of an entry.
        public var domain: String

        public init(name: String, domain: String) {
            self.name = name
            self.domain = domain
        }
    }

    public static func file(_ events: [Event], owner: Owner, product: String, now: Date) -> String {
        let format = Date.VerbatimFormatStyle(
            format: "\(year: .padded(4))\(month: .twoDigits)\(day: .twoDigits)T\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased))\(minute: .twoDigits)\(second: .twoDigits)Z",
            locale: Locale(identifier: "en_US_POSIX"), timeZone: .gmt, calendar: Calendar(identifier: .gregorian))
        var lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//\(escaped(owner.name))//\(escaped(product))//EN"]
        for event in events {
            lines += [
                "BEGIN:VEVENT", "UID:\(escaped(event.uid))@\(escaped(owner.domain))", "DTSTAMP:\(now.formatted(format))",
                "DTSTART:\(event.start.formatted(format))", "DTEND:\(event.end.formatted(format))",
                "SUMMARY:\(escaped(event.summary))",
            ]
            if !event.place.isEmpty { lines.append("LOCATION:\(escaped(event.place))") }
            if !event.notes.isEmpty { lines.append("DESCRIPTION:\(escaped(event.notes))") }
            if event.alarm {
                lines += ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:\(escaped(event.summary))", "TRIGGER:PT0M",
                          "END:VALARM"]
            }
            lines.append("END:VEVENT")
        }
        lines.append("END:VCALENDAR")
        return lines.map(folded).joined(separator: "\r\n") + "\r\n"
    }

    private static func escaped(_ text: String) -> String {
        text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: ";", with: "\\;")
            .replacingOccurrences(of: ",", with: "\\,").replacingOccurrences(of: "\n", with: "\\n")
            .filter { !$0.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) }
    }

    /// Lines of at most 75 bytes, each next one with a space in front.
    private static func folded(_ line: String) -> String {
        var parts: [String] = [""]
        var size = 0
        for character in line {
            let bytes = String(character).utf8.count
            if size + bytes > (parts.count == 1 ? 75 : 74) {
                parts.append("")
                size = 0
            }
            parts[parts.count - 1].append(character)
            size += bytes
        }
        return parts.joined(separator: "\r\n ")
    }
}
