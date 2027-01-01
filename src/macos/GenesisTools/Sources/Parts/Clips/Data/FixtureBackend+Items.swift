import Foundation

// The elements of the invented clips, one at a time, and the styles of a small library. Every change is a step back and forth.
extension FixtureBackend {
    private typealias Row = [String: Any]

    func elements(_ method: String, _ asked: [String: Any], clip id: String) -> Any? {
        let name = asked["id"] as? String ?? ""
        switch method {
        case "item.list": return ["items": items(of: id)]
        case "item.get":
            guard let item = items(of: id).first(where: { $0["id"] as? String == name }) else { return nil }
            let values = item["values"] as? Row ?? [:]
            return ["item": item, "values": values, "look": values["look"].flatMap { look in look is String ? style(look as? String)?["look"] : look } ?? NSNull()]
        case "item.add":
            let kind = asked["kind"] as? String ?? "", at = asked["atSec"] as? Double ?? 0, made = "\(kind)-\(Int(at * 10))-\(before.count)"
            let start: Row = kind == "text" ? ["text": "Text", "x": 0.5, "y": 0.3, "size": 0.05] : ["x": 0.5, "y": 0.5, "scale": 1.8]
            return after(id, made: made) { rows in
                rows.append(["id": made, "kind": kind, "fromSec": at, "toSec": asked["toSec"] as? Double ?? at + 3, "by": ["who": "you"], "depth": 1,
                             "values": start.merging(asked["values"] as? Row ?? [:]) { _, new in new }])
            }
        case "item.set": return after(id) { rows in Self.change(&rows, name) { Self.set(&$0, asked["values"] as? Row ?? [:]) } }
        case "item.remove": return after(id) { $0.removeAll { $0["id"] as? String == name } }
        case "item.duplicate":
            let made = "\(name)-2"
            return after(id, made: made) { rows in
                guard var copy = rows.first(where: { $0["id"] as? String == name }), let from = copy["fromSec"] as? Double, let to = copy["toSec"] as? Double else { return }
                (copy["id"], copy["fromSec"], copy["toSec"]) = (made, to, to + to - from)
                rows.append(copy)
            }
        case "item.takers":
            let from = items(of: id).first { $0["id"] as? String == asked["from"] as? String }
            let others = ((data["clips"] as? Row) ?? [:]).keys.filter { $0 != id }.sorted()
            return ["word": "text", "clips": others.map { other -> Row in
                let rows = (entry("clips", other) as? Row)?["items"] as? [Row] ?? []
                // A note and a text are one kind of row and two kinds for a person.
                let isNote = { (row: Row?) in (row?["values"] as? Row)?["look"] as? String == "bar-plate" }
                return ["clipId": other, "count": rows.filter { $0["kind"] as? String == from?["kind"] as? String && isNote($0) == isNote(from) }.count]
            }]
        case "item.copyLook":
            let from = ((entry("clips", id) as? Row)?["items"] as? [Row] ?? []).first { $0["id"] as? String == asked["from"] as? String }
            let look = (from?["values"] as? Row ?? [:]).filter { ["look", "size", "keys"].contains($0.key) }
            guard let clips = (asked["to"] as? Row)?["clips"] as? [String] else {
                return after(id) { rows in for id in asked["to"] as? [String] ?? [] { Self.change(&rows, id) { $0.merge(look) { _, new in new } } } }
            }
            let copied = clips.map { clip -> Row in
                let texts = ((entry("clips", clip) as? Row)?["items"] as? [Row] ?? []).filter { $0["kind"] as? String == from?["kind"] as? String }.compactMap { $0["id"] as? String }
                if !texts.isEmpty { _ = after(clip) { rows in for id in texts { Self.change(&rows, id) { $0.merge(look) { _, new in new } } } } }
                return ["clipId": clip, "count": texts.count, "why": texts.isEmpty ? "This clip has no text" : NSNull()]
            }
            // No "clip" key: the window reads it as a whole clip, and the fixture has none to give here.
            return ["items": items(of: id), "copied": copied]
        case "proposal.apart":
            guard let proposal = ((entry("clips", id) as? Row)?["proposals"] as? [Row])?.first(where: { $0["id"] as? String == name }) else { return nil }
            let by: Row = ["who": "you", "from": name], from = proposal["atSec"] ?? 0, to = proposal["toSec"] ?? 0
            return after(id, proposal: name) { rows in
                rows.append(["id": "\(name)-zoom", "kind": "zoom", "fromSec": from, "toSec": to, "by": by, "depth": 1, "values": ["x": 0.4, "y": 0.6, "scale": 1.8]])
                rows.append(["id": "\(name)-text", "kind": "text", "fromSec": from, "toSec": to, "by": by, "depth": 2, "values": ["text": "Again", "x": 0.5, "y": 0.2, "size": 0.05]])
            }
        default: return method.hasPrefix("styles.") ? library(method, asked) : nil
        }
    }

    /// Every element as the service lists it: the lines of the captions, and what stands in the file or was added.
    private func items(of id: String) -> [Row] {
        guard let clip = entry("clips", id) as? Row else { return [] }
        let captions = (clip["proposals"] as? [Row] ?? []).first { $0["effect"] as? String == CaptionStyle.effect && $0["state"] as? String == "accepted" }
        let lines = ((words("clip.words", [:], clip: id) as? Row)?["lines"] as? [Row] ?? []).map { line -> Row in
            ["id": "line-\(line["n"] ?? 0)", "kind": "caption", "title": line["text"] ?? "", "fromSec": line["fromSec"] ?? 0, "toSec": line["toSec"] ?? 0, "box": NSNull(),
             "by": ["who": "effect", "proposal": captions?["id"] ?? ""], "depth": 0, "values": ["text": line["text"] ?? "", "x": 0.5, "y": 0.41, "size": 0.06]]
        }
        return (captions == nil ? [] : lines) + (clip["items"] as? [Row] ?? []).map { row in
            let values = row["values"] as? Row ?? [:], text = values["text"] as? String, look = values["look"] as? Row
            return row.merging(["title": text?.replacingOccurrences(of: "\n", with: ", ") ?? (row["kind"] as? String ?? "").capitalized, "box": Self.box(row["kind"] as? String, values),
                                "look": values["look"] as? String ?? (look?["from"] as? Row)?["style"] ?? NSNull(), "keys": values["keys"] ?? NSNull(), "turn": values["turn"] ?? 0]) { _, new in new }
        }
    }

    private static func box(_ kind: String?, _ values: Row) -> Any {
        guard let x = values["x"] as? Double, let y = values["y"] as? Double else { return NSNull() }
        if kind == "zoom" {
            let side = 1 / (values["scale"] as? Double ?? 1.8)
            return ["x": min(1 - side, max(0, x - side / 2)), "y": min(1 - side, max(0, y - side / 2)), "width": side, "height": side]
        }
        let size = values["size"] as? Double ?? 0.05, lines = (values["text"] as? String ?? "").split(separator: "\n"), longest = lines.map(\.count).max() ?? 1
        let width = min(0.9, Double(longest) * size * 0.9), height = Double(max(1, lines.count)) * size * 1.2
        return ["x": x - width / 2, "y": y - height / 2, "width": width, "height": height]
    }

    private static func change(_ rows: inout [Row], _ id: String, _ make: (inout Row) -> Void) {
        guard let index = rows.firstIndex(where: { $0["id"] as? String == id }) else { return }
        var values = rows[index]["values"] as? Row ?? [:]
        make(&values)
        if let from = values.removeValue(forKey: "from") as? Double { rows[index]["fromSec"] = from }
        if let to = values.removeValue(forKey: "to") as? Double { rows[index]["toSec"] = to }
        rows[index]["values"] = values
    }

    /// The values of an element, with the three changes of its keys.
    private static func set(_ values: inout Row, _ asked: Row) {
        let words = ["x", "y", "size", "opacity", "turn"], whole: Row = ["x": 0.5, "y": 0.5, "size": 0.05, "opacity": 1.0, "turn": 0.0]
        var keys = values["keys"] as? [Row] ?? []
        let place = { (row: Row, second: Any?) in abs((row["at"] as? Double ?? -9) - (second as? Double ?? 0)) < 0.02 }
        for (word, value) in asked where !["key", "unkey", "moveKey"].contains(word) { values[word] = value }
        // A new place without a key ends the movement.
        if !Set(asked.keys).isDisjoint(with: ["x", "y"]) { keys = [] }
        if let key = asked["key"] as? Row {
            let old = keys.first { place($0, key["at"]) } ?? keys.last { ($0["at"] as? Double ?? 0) < (key["at"] as? Double ?? 0) } ?? values.filter { words.contains($0.key) }
            keys.removeAll { place($0, key["at"]) }
            keys.append(whole.merging(old) { _, new in new }.merging(["ease": "smooth"]) { old, _ in old }.merging(key) { _, new in new })
        }
        if let gone = asked["unkey"] as? Row { keys = gone["at"] == nil ? [] : keys.filter { !place($0, gone["at"]) } }
        if let moved = asked["moveKey"] as? Row { keys = keys.map { place($0, moved["at"]) ? $0.merging(["at": moved["to"] ?? 0]) { _, new in new } : $0 } }
        values["keys"] = keys.isEmpty ? nil : keys.sorted { ($0["at"] as? Double ?? 0) < ($1["at"] as? Double ?? 0) }
    }

    private func after(_ id: String, made: String? = nil, proposal: String? = nil, _ make: (inout [Row]) -> Void) -> Any? {
        let answer = change(id) { clip in
            var rows = clip["items"] as? [Row] ?? []
            make(&rows)
            clip["items"] = rows
            if let proposal {
                clip["proposals"] = (clip["proposals"] as? [Row] ?? []).map { $0["id"] as? String == proposal ? $0.merging(["apart": true]) { _, new in new } : $0 }
            }
        }
        return answer?.merging(["items": items(of: id), "made": made as Any? ?? NSNull()]) { _, new in new }
    }

    // MARK: The library

    private func style(_ id: String?) -> Row? { (data["styles"] as? [Row] ?? []).first { $0["id"] as? String == id } }

    private func library(_ method: String, _ asked: Row) -> Any? {
        var styles = data["styles"] as? [Row] ?? []
        switch method {
        case "styles.list": return ["styles": styles.filter { ($0["uses"] as? [String] ?? []).contains(asked["use"] as? String ?? "") }]
        case "styles.pictures": return ["pictures": Row()]
        case "styles.save", "styles.copy":
            guard let title = asked["title"] as? String, let look = asked["look"] ?? style(asked["id"] as? String)?["look"] else { return nil }
            let own: Row = ["id": "my-\(title.lowercased())", "title": title, "owner": "own", "revision": 1, "uses": asked["uses"] ?? style(asked["id"] as? String)?["uses"] ?? [String](), "look": look]
            styles.removeAll { $0["id"] as? String == own["id"] as? String }
            data["styles"] = styles + [own]
            return ["style": own]
        case "styles.forget":
            data["styles"] = styles.filter { $0["id"] as? String != asked["id"] as? String }
            return ["removed": true]
        case "styles.font.add": return ["warnings": [String]()]
        case "styles.font.remove": return ["removed": true]
        default: return nil
        }
    }
}
