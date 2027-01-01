import Foundation

// What is said in the invented clips: the lines of their captions, until a person corrects them.
extension FixtureBackend {
    private typealias Row = [String: Any]

    func words(_ method: String, _ asked: [String: Any], clip id: String) -> Any? {
        guard var lines = said(id) else { return nil }
        var replaced = 0
        switch method {
        case "clip.words.set":
            for new in [asked] + (asked["also"] as? [Row] ?? []) {
                guard let place = lines.firstIndex(where: { $0["n"] as? Int == new["n"] as? Int }) else { return nil }
                lines[place] = Self.line(lines[place], new["text"] as? String ?? "")
            }
        case "clip.words.replace":
            let find = asked["find"] as? String ?? "", new = asked["replace"] as? String ?? ""
            lines = lines.map { line in
                let old = line["text"] as? String ?? "", now = old.replacingOccurrences(of: "\\b\(NSRegularExpression.escapedPattern(for: find))\\b", with: new, options: [.regularExpression, .caseInsensitive])
                replaced += old == now ? 0 : 1
                return old == now ? line : Self.line(line, now)
            }
        default: return ["lines": lines]
        }
        _ = change(id) { $0["said"] = lines }
        return ["lines": lines, "renewed": [String](), "warnings": [String](), "replaced": replaced]
    }

    private func said(_ id: String) -> [Row]? {
        guard let clip = entry("clips", id) as? Row else { return nil }
        if let own = clip["said"] as? [Row] { return own }
        let captions = (clip["proposals"] as? [Row] ?? []).first { $0["effect"] as? String == CaptionStyle.effect }
        let heard = (captions?["heard"] ?? (captions?["values"] as? Row)?["lines"]) as? [Row] ?? []
        return heard.enumerated().map { Self.line(["n": $0 + 1, "fromSec": $1["fromSec"] ?? 0, "toSec": $1["toSec"] ?? 0], $1["text"] as? String ?? "") }
    }

    private static func line(_ row: Row, _ text: String) -> Row {
        let line = ClipsLine(fromSec: row["fromSec"] as? Double ?? 0, toSec: row["toSec"] as? Double ?? 0, text: text)
        let words = ClipsSpoken.words(of: [line]).map { ["fromSec": $0.fromSec, "toSec": $0.toSec, "text": $0.text] as Row }
        return row.merging(["text": text, "fixed": false, "words": words]) { _, new in new }
    }
}
