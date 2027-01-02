import AppKit

// The editing part of the invented data: every change lands in memory with a step back and forth, and a still is drawn
// from one frame of the movie, so the whole window can be tried and pictured without a service.
extension FixtureBackend {
    private typealias Row = [String: Any]

    /// Like the service: a change on a clip that nobody scanned answers with the scan that goes first.
    private func waits(_ method: String, clip id: String) -> [String: Any]? {
        guard ["clip.look", "proposal.tune", "effect.add"].contains(method), (entry("clips", id) as? Row)?["facts"].flatMap({ ($0 as? Row)?["scanned"] as? Bool }) == false else { return nil }
        return detail(id)?.merging(["job": ["id": "scan-1", "kind": "clip.scan", "label": "Looks for his face first, about a minute", "state": "queued", "target": ["clipId": id]] as Row]) { _, new in new }
    }

    func editing(_ method: String, _ asked: [String: Any], clip id: String) -> Any? {
        if let first = waits(method, clip: id) { return first }
        switch method {
        case "clip.look":
            return change(id) { clip in
                var look = clip["look"] as? Row ?? [:]
                for (part, value) in asked["look"] as? Row ?? [:] {
                    if var choice = look[part] as? Row {
                        choice["value"] = value
                        look[part] = choice
                    }
                    if part == "audience", let level = value as? String { Self.level(level, in: &clip) }
                    let isOn = (value as? String).map { $0 != "none" } ?? (value as? Bool ?? false)
                    if let row = ["captions": "p2", "zooms": "p3", "chat": "p4"][part] { Self.edit(&clip, row) { $0["state"] = isOn ? "accepted" : "proposed" } }
                }
                clip["look"] = look
            }
        case "clip.hook.set":
            return change(id) { clip in
                let words = asked["text"] as? String ?? "", start = ((clip["trim"] as? Row)?["fromSec"] as? Double) ?? 0
                clip["hook"] = words.isEmpty ? NSNull() : ["text": words, "fromSec": start, "toSec": start + 2] as Row
            }
        case "proposal.tune":
            let values = asked["values"] as? Row ?? [:]
            return change(id) { clip in
                Self.edit(&clip, asked["id"] as? String ?? "") { row in
                    let heard = row["heard"] ?? (row["values"] as? Row)?["lines"]
                    row["heard"] = heard
                    row["values"] = (row["values"] as? Row ?? [:]).merging(values) { _, new in new }
                    row["tuned"] = (row["tuned"] as? Row ?? [:]).merging(values) { _, new in new }
                    (row["state"], row["changed"]) = ("accepted", true)
                    if row["effect"] as? String == "acting-captions" { Self.write((row["tuned"] as? Row)?["lines"] as? [Row] ?? [], into: &row) }
                    if let times = values.values.compactMap({ $0 as? Row }).first(where: { $0["fromSec"] != nil }) { (row["atSec"], row["toSec"]) = (times["fromSec"], times["toSec"]) }
                }
                if asked["id"] as? String == "p2" { Self.captionsAreOn(&clip) }
            }
        case "proposal.reset":
            return change(id) { Self.edit(&$0, asked["id"] as? String ?? "") { ($0["tuned"], $0["changed"]) = (Row(), false) } }
        case "effect.add":
            let effect = asked["effect"] as? String ?? "", at = asked["atSec"] as? Double ?? 0, values = asked["values"] as? Row
            let made = "\(effect)-\(Int(at * 10))"
            let answer = change(id) { clip in
                let rows = clip["proposals"] as? [Row] ?? []
                let like = rows.first { $0["effect"] as? String == effect } ?? ["params": [Any](), "values": Row(), "may": ["move": false, "stretch": false], "handles": [Any]()]
                let to = (values?["when"] as? Row)?["toSec"] as? Double ?? at + 2
                let new: Row = ["id": made, "effect": effect, "atSec": at, "toSec": to, "size": "large", "reason": "You put it here.", "score": 1, "ops": [Any](), "state": "accepted"]
                clip["proposals"] = rows + [like.merging(new) { _, new in new }.merging(["values": values ?? like["values"] ?? Row()]) { _, new in new }]
            }
            return answer?.merging(["id": made]) { _, new in new }
        case "clip.trim":
            return change(id) { clip in
                clip["trim"] = (clip["trim"] as? Row ?? [:]).merging(["fromSec": asked["fromSec"] ?? 0, "toSec": asked["toSec"] ?? 0]) { _, new in new }
            }
        case "piece.split", "piece.cut", "piece.edge", "piece.join", "piece.back":
            return change(id) { clip in
                var trim = clip["trim"] as? Row ?? [:]
                let pieces = Self.pieces(trim["pieces"] as? [Row] ?? [], method, asked)
                trim["pieces"] = pieces
                // No effect of the fixture cuts, so every cut is one of the person.
                trim["ownCuts"] = zip(pieces, pieces.dropFirst()).compactMap { before, after -> Row? in
                    guard let from = before["toSec"] as? Double, let to = after["fromSec"] as? Double, to - from > 0.2 else { return nil }
                    return ["fromSec": from, "toSec": to]
                }
                clip["trim"] = trim
            }
        case "effect.when.try": return when(asked, clip: id)
        case "effect.when":
            guard let next = when(asked, clip: id) else { return nil }
            return change(id) { clip in
                clip["effects"] = (clip["effects"] as? [Row] ?? []).map { $0["effect"] as? String == asked["effect"] as? String ? $0.merging(next) { _, new in new } : $0 }
            }
        case "effect.defaults", "look.defaults", "clip.ahead": return Row()
        case "clip.redo":
            guard let next = redone[id]?.popLast() else { return nil }
            if let now = entry("clips", id) as? Row { before[id, default: []].append(now) }
            put(whole: next, clip: id)
            return detail(id)
        case "clip.words", "clip.words.set", "clip.words.replace": return words(method, asked, clip: id)
        case _ where method.hasPrefix("audience."): return audience(method, asked, clip: id)
        case "proposal.still": return still(asked, clip: id)
        default: return method.hasPrefix("layout.") ? layouts(method, asked, clip: id) : elements(method, asked, clip: id) ?? captions(method, asked, clip: id)
        }
    }

    /// What the service does to the pieces of a clip.
    private static func pieces(_ now: [Row], _ method: String, _ asked: Row) -> [Row] {
        func at(_ row: Row, _ key: String) -> Double { row[key] as? Double ?? 0 }
        func piece(_ id: Any?, _ from: Double, _ to: Double) -> Row { ["id": id ?? "", "fromSec": from, "toSec": to] }
        let second = at(asked, method == "piece.back" ? "fromSec" : "atSec")
        switch method {
        case "piece.split":
            return now.flatMap { row in
                at(row, "fromSec") < second && second < at(row, "toSec") ? [piece(row["id"], at(row, "fromSec"), second), piece("piece-\(Int(second * 10))", second, at(row, "toSec"))] : [row]
            }
        case "piece.cut":
            let from = at(asked, "fromSec"), to = at(asked, "toSec")
            return now.flatMap { row -> [Row] in
                let first = at(row, "fromSec"), last = at(row, "toSec")
                guard first < to, from < last else { return [row] }
                let kept = [(first, min(last, from)), (max(first, to), last)].filter { $0.1 - $0.0 > 0.02 }
                return kept.enumerated().map { piece($0.offset == 0 ? row["id"] : "piece-\(Int($0.element.0 * 10))", $0.element.0, $0.element.1) }
            }
        case "piece.edge":
            return now.map { $0["id"] as? String == asked["piece"] as? String ? $0.merging(asked.filter { ["fromSec", "toSec"].contains($0.key) }) { _, new in new } : $0 }
        default:
            guard let index = now.indices.dropLast().first(where: { at(now[$0], "toSec") - 0.05 <= second && second <= at(now[$0 + 1], "fromSec") + 0.05 }) else { return now }
            return Array(now[..<index]) + [piece(now[index]["id"], at(now[index], "fromSec"), at(now[index + 1], "toSec"))] + Array(now[(index + 2)...])
        }
    }

    /// The last change taken back; nil when there is none.
    func takeBack(_ id: String) -> [String: Any]? {
        guard let last = before[id]?.popLast() else { return nil }
        if let now = entry("clips", id) as? Row { redone[id, default: []].append(now) }
        put(whole: last, clip: id)
        return detail(id)
    }

    /// What proposal.set does to an accepted effect, or an effect that comes in, is a change of the edit too.
    func remember(_ id: String) {
        if let now = entry("clips", id) as? Row { before[id, default: []].append(now) }
        redone[id] = nil
    }

    func change(_ id: String, _ make: (inout [String: Any]) -> Void) -> [String: Any]? {
        guard var clip = entry("clips", id) as? Row else { return nil }
        remember(id)
        make(&clip)
        put(whole: clip, clip: id)
        return detail(id)?.merging(["warnings": [String]()]) { _, new in new }
    }

    /// The clip as the service answers it: with what a hand can take in it.
    func detail(_ id: String) -> [String: Any]? {
        guard var clip = entry("clips", id) as? Row else { return nil }
        // The elements have methods of their own (FixtureBackend+Items).
        clip["items"] = nil
        if var file = clip["clip"] as? Row, let movie {
            file["movie"] = movie
            clip["clip"] = file
            if let result { clip["exports"] = [result] }
        }
        clip["proposals"] = (clip["proposals"] as? [Row] ?? []).map { row in row.merging(["handles": Self.handles(row, row["values"] as? Row ?? [:])]) { _, new in new } }
        return clip
    }

    static func captionsAreOn(_ clip: inout [String: Any]) {
        guard var look = clip["look"] as? Row, var captions = look["captions"] as? Row else { return }
        captions["value"] = true
        look["captions"] = captions
        clip["look"] = look
    }

    /// The lines that a person wrote take the place of what was heard then.
    private static func write(_ own: [Row], into row: inout Row) {
        guard var values = row["values"] as? Row else { return }
        values["lines"] = (row["heard"] as? [Row] ?? []).map { line in own.first { ($0["fromSec"] as? Double) == (line["fromSec"] as? Double) } ?? line }
        row["values"] = values
    }

    private static let picture = CGSize(width: 540, height: 960)

    /// Each text of an effect with its time and its box, as wide as it is drawn.
    private static func handles(_ row: Row, _ now: Row) -> [Row] {
        guard let place = now["place"] as? [String: Double], let from = row["atSec"] as? Double, let to = row["toSec"] as? Double else { return [] }
        let params = row["params"] as? [Row] ?? []
        func control(_ test: (Row) -> Bool) -> Any { params.first(where: test)?["id"] ?? NSNull() }
        let names: Row = ["place": "place", "size": control { $0["part"] as? String == "size" }, "words": control { ["text", "lines"].contains($0["kind"] as? String) }, "kind": "text"]
        func handle(_ text: String, _ from: Double, _ to: Double) -> Row {
            let size = written(text, now).size(), box = CGSize(width: size.width / picture.width, height: size.height / picture.height)
            return names.merging(["text": text, "fromSec": from, "toSec": to,
                                  "box": ["x": (place["x"] ?? 0.5) - box.width / 2, "y": (place["y"] ?? 0.5) - box.height / 2, "width": box.width, "height": box.height]]) { _, new in new }
        }
        if let lines = now["lines"] as? [Row] {
            return lines.compactMap { line in (line["text"] as? String).map { handle($0, line["fromSec"] as? Double ?? 0, line["toSec"] as? Double ?? 0) } }
        }
        let options = (row["options"] as? [String: [Row]])?["message"] ?? []
        let text = now["text"] as? String ?? options.first { $0["id"] as? String == now["message"] as? String }?["title"] as? String
        return text.map { [handle($0, from, to)] } ?? []
    }

    private static func written(_ text: String, _ now: Row) -> NSAttributedString {
        NSAttributedString(string: now["capitals"] as? String == "all" ? text.uppercased() : text, attributes: [
            .font: NSFont.systemFont(ofSize: 34 * (now["size"] as? Double ?? 1), weight: .heavy),
            .foregroundColor: NSColor(cgColor: color(now["color"] as? String)) ?? .white, .strokeColor: NSColor.black, .strokeWidth: -4,
        ])
    }

    private static func edit(_ clip: inout Row, _ id: String, _ make: (inout Row) -> Void) {
        var rows = clip["proposals"] as? [Row] ?? []
        guard let index = rows.firstIndex(where: { $0["id"] as? String == id }) else { return }
        make(&rows[index])
        clip["proposals"] = rows
    }

    /// A stronger wish leaves fewer moments.
    private func when(_ asked: Row, clip id: String) -> Row? {
        guard let clip = entry("clips", id) as? Row, let rows = clip["effects"] as? [Row],
              let row = rows.first(where: { $0["effect"] as? String == asked["effect"] as? String }) else { return nil }
        let over = (asked["values"] as? Row)?["over"] as? Double ?? 0.6
        let known = rows.compactMap { $0["moments"] as? [Row] }.first { !$0.isEmpty } ?? []
        let moments = known.filter { ($0["score"] as? Double ?? 0) >= over }
        let say = "he laughs or shouts stronger than \(Int((over * 100).rounded())) %"
        let why = moments.isEmpty ? "The strongest one has 0.83 and it needs \(String(format: "%.2f", over))." : "The strongest one is at 0:17."
        var when = row["when"] as? Row ?? [:]
        when["values"] = (when["values"] as? Row ?? [:]).merging(asked["values"] as? Row ?? [:]) { _, new in new }
        when["say"] = say
        return ["when": when, "why": why, "moments": moments]
    }

    // MARK: A still

    private func still(_ asked: Row, clip id: String) -> Row? {
        guard let clip = entry("clips", id) as? Row, let rows = clip["proposals"] as? [Row] else { return nil }
        let second = asked["atSec"] as? Double ?? 0, look = asked["look"] as? Row ?? [:]
        var marks: [Row] = []
        let size = Self.picture
        guard let context = CGContext(data: nil, width: Int(size.width), height: Int(size.height), bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.setFillColor(CGColor(gray: 0, alpha: 1))
        context.fill(CGRect(origin: .zero, size: size))
        func values(_ row: Row) -> Row {
            (row["values"] as? Row ?? [:]).merging(asked["id"] as? String == row["id"] as? String ? asked["values"] as? Row ?? [:] : [:]) { _, new in new }
        }
        if let frame = frame(at: second), let layout = rows.first(where: { $0["effect"] as? String == "face-over-game" }) {
            let now = values(layout), chosen = look["layout"] as? String ?? ((clip["look"] as? Row)?["layout"] as? Row)?["value"] as? String ?? "steady"
            func box(_ id: String) -> CGRect {
                let box = now[id] as? [String: Double] ?? [:]
                return CGRect(x: box["x"] ?? 0, y: box["y"] ?? 0, width: box["width"] ?? 1, height: box["height"] ?? 1)
            }
            func draw(_ part: CGRect, top: Double, height: Double) {
                let pixels = CGRect(x: part.minX * Double(frame.width), y: part.minY * Double(frame.height), width: part.width * Double(frame.width), height: part.height * Double(frame.height))
                if let cut = frame.cropping(to: pixels) { context.draw(cut, in: CGRect(x: 0, y: size.height * (1 - top - height), width: size.width, height: size.height * height)) }
            }
            let seam = now["face-height"] as? Double ?? 0.34, swaps = now["swap"] as? Bool ?? false
            switch chosen {
            case "face": draw(CGRect(x: 0.27, y: 0, width: 0.3164, height: 1), top: 0, height: 1)
            case "whole": draw(CGRect(x: 0, y: 0, width: 1, height: 1), top: 0.342, height: 0.316)
            default:
                draw(box("face-part"), top: swaps ? 1 - seam : 0, height: seam)
                draw(box("game-part"), top: swaps ? 0 : seam, height: 1 - seam)
            }
        }
        for row in rows where row["state"] as? String == "accepted" || asked["id"] as? String == row["id"] as? String {
            let now = values(row)
            for handle in Self.handles(row, now) where (handle["fromSec"] as? Double ?? 0) <= second && second < (handle["toSec"] as? Double ?? 0) {
                guard let words = handle["text"] as? String, let box = handle["box"] as? [String: Double] else { continue }
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
                Self.written(words, now).draw(at: CGPoint(x: (box["x"] ?? 0) * size.width, y: (1 - (box["y"] ?? 0) - (box["height"] ?? 0)) * size.height))
                NSGraphicsContext.restoreGraphicsState()
                marks.append(handle.merging(["id": row["id"] ?? ""]) { _, new in new })
            }
        }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("clips-fixture-\(getpid())-\(stills % 4).png")
        stills += 1
        guard let image = context.makeImage(), let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]), (try? png.write(to: file)) != nil else { return nil }
        return ["path": file.path, "marks": marks]
    }

    private static func color(_ hex: String?) -> CGColor {
        let value = UInt32((hex ?? "#FFFFFF").dropFirst(), radix: 16) ?? 0xFFFFFF
        return CGColor(srgbRed: Double(value >> 16 & 0xFF) / 255, green: Double(value >> 8 & 0xFF) / 255, blue: Double(value & 0xFF) / 255, alpha: 1)
    }
}
