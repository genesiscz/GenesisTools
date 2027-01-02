import Foundation

/// Why a value of a look does nothing now. A control that would change nothing is off and says this.
enum LookReason {
    static func of(_ path: String, in look: LookValue, fonts: LookFonts = .shared) -> String? {
        let key = LookField.key(path), parent = path.split(separator: ".").dropLast().joined(separator: ".")
        if key.hasSuffix(".angle"), look["\(parent).to"] == nil { return "Only two colours have an angle" }
        if key.hasSuffix(".radius"), (look["\(parent).shape"]?.text ?? "round") != "round" { return "Only a round box has corners" }
        if key == "type.weight" || key == "rows.#.weight", let font = fonts[look[key == "type.weight" ? "type.font" : "\(parent).font"]?.text ?? look["type.font"]?.text ?? ""], font.weights.count < 2 {
            return "\(font.title) comes in one weight, \(font.weights.first ?? 400)"
        }
        if key == "type.italic", let font = fonts[look["type.font"]?.text ?? ""], !font.canLean {
            return font.faces.first?.italic == true ? "\(font.title) always leans. Slant can put it upright" : "\(font.title) has no leaning letters. Slant leans every font"
        }
        switch key {
        case "come.by", "come.ms", "come.gapMs", "come.spring":
            if look["come.how"]?.text == "none" { return "It is there at once" }
            if key == "come.gapMs", (look["come.by"]?.text ?? "text") == "text" { return "The whole comes in one piece" }
            if key == "come.spring", look["come.how"]?.text != "pop" { return "Only a pop springs" }
        case "leave.ms": if look["leave.how"]?.text == "none" { return "It is gone at once" }
        case "box.come.ms", "box.come.barMs":
            if look["box.come.how"]?.text == "none" { return "It is there at once" }
            if key == "box.come.barMs", look["box.bar"] == nil { return "It has no bar" }
        // Without a way in of the box, this time still says how early the letters go.
        case "box.leave.ms": if look["box.leave.how"]?.text == "none", look["box.come"] != nil { return "It is gone at once" }
        case "said.along", "said.keep": if look["said.fill"] == nil { return "The word has no colour of its own" }
        case "said.glide": if look["said.box"] == nil { return "The word has no box" }
        default: break
        }
        return nil
    }

    /// What a value counts as when the look does not say it: the one of the letters, or the start of its part.
    static func shown(_ path: String, in look: LookValue) -> LookValue? {
        if let value = look[path] { return value }
        let key = LookField.key(path), name = String(path.split(separator: ".").last ?? "")
        if key.hasSuffix(".fill.color") { return look["fill.color"] }
        if key.hasPrefix("rows.#."), !key.hasPrefix("rows.#.box") { return name == "size" || name == "opacity" ? 1 : look["type.\(name)"] }
        var steps = key.split(separator: ".").map(String.init)[...], inner: [String] = []
        while let last = steps.popLast() {
            inner.insert(last, at: 0)
            if let start = LookStart.value(steps.joined(separator: ".")) { return start[inner.joined(separator: ".")] }
        }
        return nil
    }
}
