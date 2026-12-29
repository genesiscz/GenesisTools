import Foundation

// The caption styles of the invented data: real rows of the library, and a choice that lands in the captions of the clip.
extension FixtureBackend {
    private typealias Row = [String: Any]

    func captions(_ method: String, _ asked: [String: Any], clip id: String) -> Any? {
        guard var all = data["captions"] as? Row else { return nil }
        let styles = all["styles"] as? [Row] ?? []
        switch method {
        case "captions.styles":
            let captions = ((entry("clips", id) as? Row)?["proposals"] as? [Row] ?? []).first { $0["effect"] as? String == CaptionStyle.effect }
            if let captions, captions["state"] as? String == "accepted", let values = captions["values"] as? Row {
                let own = Set((all["params"] as? [Row] ?? []).compactMap { $0["id"] as? String })
                all["chosen"] = ["styleId": values["style"] ?? "", "follow": values["follow"] ?? "still", "changes": (captions["tuned"] as? Row ?? [:]).filter { own.contains($0.key) }]
            }
            return all
        case "captions.preview":
            if let result { return ["movie": result] }
            let label = "A style on a clip"
            return ["job": ["id": "style-\(calls.count)", "kind": method, "label": label, "state": "queued", "target": ["clipId": id, "url": asked["styleId"] ?? ""]] as Row]
        case "captions.set":
            return change(id) { clip in
                clip["proposals"] = (clip["proposals"] as? [Row] ?? []).map { $0["effect"] as? String == CaptionStyle.effect ? Self.styled($0, asked, styles) : $0 }
                Self.captionsAreOn(&clip)
            }
        case "captions.save":
            let changes = asked["changes"] as? Row ?? [:]
            guard var style = styles.first(where: { $0["id"] as? String == asked["styleId"] as? String }), let title = asked["title"] as? String else { return nil }
            style = style.merging(["id": "my-\(title.lowercased())", "title": title, "group": "own", "about": "Your own style.", "own": true,
                                   "values": (style["values"] as? Row ?? [:]).merging(changes) { _, new in new }]) { _, new in new }
            all["styles"] = styles + [style]
            all["groups"] = (all["groups"] as? [Row] ?? []).filter { $0["id"] as? String != "own" } + [["id": "own", "title": "My styles"]]
            data["captions"] = all
            return ["style": style]
        case "captions.forget":
            all["styles"] = styles.filter { $0["id"] as? String != asked["styleId"] as? String }
            data["captions"] = all
            return ["removed": true]
        default: return nil
        }
    }

    /// Another style begins without the changes of the one before it.
    private static func styled(_ row: Row, _ asked: Row, _ styles: [Row]) -> Row {
        var row = row, values = row["values"] as? Row ?? [:], tuned = row["tuned"] as? Row ?? [:]
        if let id = asked["styleId"] as? String {
            let own = styles.first { $0["id"] as? String == id }?["values"] as? Row ?? [:]
            values = values.merging(own) { _, new in new }
            tuned = tuned.filter { own[$0.key] == nil }
            (values["style"], tuned["style"]) = (id, id)
        }
        if let follow = asked["follow"] { (values["follow"], tuned["follow"]) = (follow, follow) }
        for (id, value) in asked["changes"] as? Row ?? [:] { (values[id], tuned[id]) = (value, value) }
        (row["values"], row["tuned"], row["state"], row["changed"]) = (values, tuned, "accepted", true)
        return row
    }
}
