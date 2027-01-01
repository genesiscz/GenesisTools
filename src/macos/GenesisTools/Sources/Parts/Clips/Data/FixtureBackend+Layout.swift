import Foundation

// The layouts of the invented data: worked out once for a camera in a corner and once for one that fills the picture.
extension FixtureBackend {
    private typealias Row = [String: Any]

    func layouts(_ method: String, _ asked: [String: Any], clip id: String) -> Any? {
        let span = asked["span"] as? String
        switch method {
        case "layout.spans": return (entry("clips", id) as? Row).map { ["spans": $0["spans"] ?? [Any]()] }
        case "layout.list":
            guard let scene = scenes(id).first(where: { $0["id"] as? String == span }) else { return nil }
            return ["span": span ?? "", "layouts": shown(scene)]
        case "layout.set":
            return change(id) { clip in
                clip["spans"] = Self.set(clip["spans"] as? [Row] ?? [], asked)
            }
        case "layout.border":
            guard let at = asked["atSec"] as? Double else { return nil }
            return change(id) { $0["spans"] = Self.border($0["spans"] as? [Row] ?? [], at, there: asked["there"] as? Bool ?? false) }
        case "layout.reset":
            return change(id) { clip in
                clip["spans"] = (clip["spans"] as? [Row] ?? []).map { row in
                    row["id"] as? String == span || span == "all" ? row.merging(["boxes": row["found"] ?? Row(), "byHand": [String](), "values": Row(), "by": "found"]) { _, new in new } : row
                }
            }
        case "layout.snap": return ["box": asked["box"] ?? Row(), "found": true]
        case "layout.scenes": return ["scenes": [Any]()]
        default: return nil
        }
    }

    private func scenes(_ id: String) -> [Row] { (entry("clips", id) as? Row)?["spans"] as? [Row] ?? [] }

    /// A layout is there when the scene has every box that it needs.
    private func shown(_ scene: Row) -> [Row] {
        let boxes = scene["boxes"] as? Row ?? [:]
        let isFull = (boxes["camera"] as? [String: Double])?["width"] == 1
        return (entry("layouts", isFull ? "full" : "corner") as? [Row] ?? []).map { layout in
            var layout = layout
            let needs = layout["needs"] as? [String] ?? []
            if !needs.contains(where: { !(boxes[$0] is Row) }) { layout["blocked"] = NSNull() }
            if layout["id"] as? String == scene["layout"] as? String {
                layout["values"] = (layout["values"] as? Row ?? [:]).merging(scene["values"] as? Row ?? [:]) { _, new in new }
            }
            return layout
        }
    }

    private static func set(_ rows: [Row], _ asked: Row) -> [Row] {
        var rows = rows
        for index in rows.indices where asked["span"] as? String == "all" || rows[index]["id"] as? String == asked["span"] as? String {
            if let layout = asked["layout"] { (rows[index]["layout"], rows[index]["chosen"]) = (layout, true) }
            if let values = asked["values"] as? Row { rows[index]["values"] = (rows[index]["values"] as? Row ?? [:]).merging(values) { _, new in new } }
            if let boxes = asked["boxes"] as? Row {
                rows[index]["boxes"] = (rows[index]["boxes"] as? Row ?? [:]).merging(boxes) { _, new in new }
                rows[index]["byHand"] = (rows[index]["byHand"] as? [String] ?? []) + boxes.keys
                rows[index]["by"] = "hand"
            }
            if asked["remember"] as? Bool == true { rows[index]["known"] = ["id": "k1", "title": "Camera in the corner"] }
            if let from = asked["fromSec"] as? Double, index > 0 { (rows[index]["fromSec"], rows[index - 1]["toSec"]) = (from, from) }
        }
        return rows
    }

    private static func border(_ rows: [Row], _ at: Double, there: Bool) -> [Row] {
        var rows = rows
        if there, let index = rows.firstIndex(where: { ($0["fromSec"] as? Double ?? 0) < at && at < ($0["toSec"] as? Double ?? 0) }) {
            let new = rows[index].merging(["id": "s\(Int(at * 10))", "fromSec": at]) { _, new in new }
            rows[index]["toSec"] = at
            rows.insert(new, at: index + 1)
        } else if !there, let index = rows.firstIndex(where: { abs(($0["fromSec"] as? Double ?? -9) - at) < 0.5 }), index > 0 {
            rows[index - 1]["toSec"] = rows[index]["toSec"]
            rows.remove(at: index)
        }
        return rows
    }
}
