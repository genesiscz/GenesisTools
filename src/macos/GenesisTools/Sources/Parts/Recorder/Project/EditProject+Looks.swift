import Foundation
import GenesisKitEditing

extension EditProject {
    /// One word of a text in another colour, counted from 0; without a colour it takes the look's accent.
    struct TextAccent: Codable, Equatable {
        var word: Int
        var color: String?
    }

    struct TextWord: Codable, Equatable {
        var fromUs: Int64
        var toUs: Int64
    }

    /// Without a size, an opacity or a turn a key has the ones of the text.
    struct TextKey: Codable, Equatable, MotionTimed {
        var atUs: Int64
        var x: Double
        var y: Double
        var size: Double?
        var opacity: Double?
        var turn: Double?
        var ease: MotionEase?
    }

    struct ZoomKey: Codable, Equatable, MotionTimed {
        var atUs: Int64
        var scale: Double
        var x: Double
        var y: Double
        var ease: MotionEase?
    }

    enum TextVoice: String, Codable { case shout }

    /// The look of the captions as the window's Captions tab shows and sets it: word by word in a colour, or nil.
    var captionsStyle: CaptionsStyle? {
        get {
            captionsLook.map { CaptionsStyle(kind: .karaoke, color: looks?[$0]?.said?.fill?.color ?? CaptionsStyle().color) }
        }
        set {
            guard let newValue, newValue.kind == .karaoke else {
                captionsLook = nil
                return
            }
            let id = captionsLook ?? TextLook.karaokeID
            var look = looks?[id] ?? TextLook.karaoke(color: newValue.color)
            var said = look.said ?? TextLook.Said(keep: true)
            said.fill = TextLook.Paint(color: newValue.color)
            look.said = said
            looks = (looks ?? [:]).merging([id: look]) { $1 }
            captionsLook = id
        }
    }

    /// `migrateTransitionKinds` of transition-data.ts: a join that says only its `kind` gets the look of the same id
    /// (`none` is `cut`), and the edit the copy of that look. A second run changes nothing.
    static func migrateTransitionKinds(_ root: [String: Any]) throws -> [String: Any] {
        guard var transitions = root["transitions"] as? [String: Any] else { return root }
        var named: Set<String> = []
        let withLook = { (value: Any) -> Any in
            guard var join = value as? [String: Any] else { return value }
            if join["look"] == nil, let kind = (join["kind"] as? String).flatMap(TransitionKind.init(rawValue:)) {
                join["look"] = Transition.lookID(of: kind)
            }
            if let look = join["look"] as? String { named.insert(look) }
            return join
        }
        if let value = transitions["default"] { transitions["default"] = withLook(value) }
        if let joins = transitions["joins"] as? [String: Any] { transitions["joins"] = joins.mapValues(withLook) }
        var looks = transitions["looks"] as? [String: Any] ?? [:]
        for id in named.sorted() where looks[id] == nil {
            guard let shape = TransitionShape.legacy[id] else { continue }
            looks[id] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(shape))
        }
        if !looks.isEmpty { transitions["looks"] = looks }
        var root = root
        root["transitions"] = transitions
        return root
    }

    /// `migrateCaptionsStyle` of text-look-ops.ts: the captions' old kind and colour as the look "karaoke".
    static func migrateCaptionsStyle(_ root: [String: Any]) throws -> [String: Any] {
        guard let old = root["captionsStyle"] as? [String: Any] else { return root }
        var root = root
        root["captionsStyle"] = nil
        guard root["captionsLook"] == nil, old["kind"] as? String != CaptionKind.line.rawValue else { return root }
        var looks = root["looks"] as? [String: Any] ?? [:]
        // A "karaoke" that the file already has is somebody's own, with its own colour.
        if looks[TextLook.karaokeID] == nil {
            let look = TextLook.karaoke(color: old["color"] as? String ?? CaptionsStyle().color)
            looks[TextLook.karaokeID] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(look))
        }
        root["looks"] = looks
        root["captionsLook"] = TextLook.karaokeID
        return root
    }
}
