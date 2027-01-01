import Foundation

// The rude words of the invented clips: turned over, hidden in another way, and what is known about a word.
extension FixtureBackend {
    private typealias Row = [String: Any]

    func audience(_ method: String, _ asked: [String: Any], clip id: String) -> Any? {
        guard var hidden = data["hidden"] as? Row else { return nil }
        let sets = hidden["sets"] as? [Row] ?? []
        switch method {
        case "audience.get": return (entry("clips", id) as? Row)?["audience"]
        case "audience.sets": return hidden
        case "audience.preview":
            if let result { return ["movie": result, "poster": poster as Any, "durationSec": 2] as Row }
            return ["durationSec": 2, "job": ["id": "mix-\(calls.count)", "kind": method, "label": "A hidden word", "state": "queued", "target": ["clipId": id, "url": asked["set"] ?? ""]] as Row] as Row
        case "audience.save":
            let title = asked["title"] as? String ?? "", set: Row = ["id": "my-\(title.lowercased())", "title": title, "about": "Your own mix.", "own": true, "values": asked["values"] ?? Row()]
            hidden["sets"] = sets + [set]
            data["hidden"] = hidden
            return ["set": set]
        case "audience.forget":
            hidden["sets"] = sets.filter { $0["id"] as? String != asked["set"] as? String }
            data["hidden"] = hidden
            return ["removed": true]
        case "audience.turn":
            let ids = asked["ids"] as? [String] ?? [], isHidden = asked["hidden"] as? Bool
            return changeWords(id) { word, mix in
                guard isHidden == nil && ids.isEmpty || ids.contains(word["id"] as? String ?? "") else { return }
                Self.turn(&word, to: isHidden ?? (word["wanted"] as? Bool ?? false), mix)
            }
        case "audience.how":
            let set = sets.first { $0["id"] as? String == asked["set"] as? String }, ids = asked["ids"] as? [String]
            let more = (set?["values"] as? Row ?? [:]).merging(asked["values"] as? Row ?? [:]) { _, new in new }
            return changeWords(id, all: ids == nil ? more : [:]) { word, mix in
                if let ids {
                    guard ids.contains(word["id"] as? String ?? "") else { return }
                    Self.turn(&word, to: true, mix)
                    word["ownMix"] = true
                } else if word["hidden"] as? Bool != true { return }
                word["mix"] = (word["mix"] as? Row ?? mix).merging(more) { _, new in new }
            }
        case "audience.learn":
            return change(id) { clip in
                var audience = clip["audience"] as? Row ?? [:]
                audience["offer"] = NSNull()
                clip["audience"] = audience
            }
        default: return nil
        }
    }

    /// The level of the dial: the words that a hand turned over stay as they are.
    static func level(_ level: String, in clip: inout [String: Any]) {
        guard var audience = clip["audience"] as? Row, let step = (audience["levels"] as? [Row])?.first(where: { $0["id"] as? String == level }) else { return }
        let hides = step["hides"] as? [String] ?? [], shows = step["shows"] as? [String] ?? [], mix = audience["mix"] as? Row ?? [:]
        audience["words"] = (audience["words"] as? [Row] ?? []).map { word in
            var word = word
            let id = word["id"] as? String ?? ""
            if hides.contains(id) || shows.contains(id) {
                word["wanted"] = hides.contains(id)
                turn(&word, to: hides.contains(id), mix)
            }
            return word
        }
        audience["level"] = level
        clip["audience"] = audience
    }

    private func changeWords(_ id: String, all: [String: Any] = [:], _ make: (inout [String: Any], [String: Any]) -> Void) -> [String: Any]? {
        change(id) { clip in
            var audience = clip["audience"] as? Row ?? [:]
            let mix = (audience["mix"] as? Row ?? [:]).merging(all) { _, new in new }
            let words = (audience["words"] as? [Row] ?? []).map { word in
                var word = word
                make(&word, mix)
                return word
            }
            audience.merge(["words": words, "mix": mix, "byHand": words.count { $0["by"] as? String == "hand" }]) { _, new in new }
            clip["audience"] = audience
        }
    }

    private static func turn(_ word: inout [String: Any], to hidden: Bool, _ mix: [String: Any]) {
        let text = word["text"] as? String ?? ""
        word["hidden"] = hidden
        word["by"] = hidden == word["wanted"] as? Bool ? "level" : "hand"
        word["reads"] = hidden && !text.isEmpty ? String(text.prefix(1)) + "•••" : text
        word["mix"] = hidden ? mix as Any : NSNull()
    }
}
