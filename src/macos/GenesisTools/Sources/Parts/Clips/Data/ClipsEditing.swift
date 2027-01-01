import Foundation
import GenesisKitEditing

// What a person can change in a clip, as data: the Swift mirror of the editing part of src/clips/lib/service/protocol.ts.
// Every field is optional in the detail of a clip, so a window still opens the clips of an older service.

/// A place on a picture, 0...1 from its top left corner.
struct ClipsPoint: Codable, Equatable {
    var x: Double
    var y: Double
}

struct ClipsTimes: Codable, Equatable {
    var fromSec: Double
    var toSec: Double
}

/// One written line of an effect that writes many. An empty text takes the line away.
struct ClipsLine: Codable, Equatable {
    var fromSec: Double
    var toSec: Double
    var text: String
}

/// The value of one control. Its JSON has no tag: the control's kind says what it is.
enum ClipsValue: Codable, Equatable {
    case flag(Bool), number(Double), text(String), box(ClipsBox), place(ClipsPoint), times(ClipsTimes), lines([ClipsLine])
    /// A shape of a newer service. No control draws it, and it goes back as it came.
    case other(LookValue)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let flag = try? value.decode(Bool.self) {
            self = .flag(flag)
        } else if let number = try? value.decode(Double.self) {
            self = .number(number)
        } else if let text = try? value.decode(String.self) {
            self = .text(text)
        } else if let box = try? value.decode(ClipsBox.self) {
            self = .box(box)
        } else if let place = try? value.decode(ClipsPoint.self) {
            self = .place(place)
        } else if let lines = try? value.decode([ClipsLine].self) {
            self = .lines(lines)
        } else if let times = try? value.decode(ClipsTimes.self) {
            self = .times(times)
        } else {
            self = .other(try value.decode(LookValue.self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .flag(let flag): try value.encode(flag)
        case .number(let number): try value.encode(number)
        case .text(let text): try value.encode(text)
        case .box(let box): try value.encode(box)
        case .place(let place): try value.encode(place)
        case .times(let times): try value.encode(times)
        case .lines(let lines): try value.encode(lines)
        case .other(let other): try value.encode(other)
        }
    }

    var number: Double? { if case .number(let number) = self { number } else { nil } }
    var flag: Bool? { if case .flag(let flag) = self { flag } else { nil } }
    var text: String? { if case .text(let text) = self { text } else { nil } }
    var box: ClipsBox? { if case .box(let box) = self { box } else { nil } }
    var place: ClipsPoint? { if case .place(let place) = self { place } else { nil } }
    var times: ClipsTimes? { if case .times(let times) = self { times } else { nil } }
}

/// One control of an effect.
struct ClipsParam: Decodable, Equatable, Identifiable {
    enum Kind: String { case number, choice, toggle = "switch", text, lines, color, place, box, span }
    /// The picture that a place or a box lies on: the finished one, or the wide source.
    enum Ground: String { case canvas, source }
    /// What the hand does with it on the picture: the two halves of a layout, the line between them, or a size.
    enum Part: String { case face, game, seam, size }
    struct Option: Decodable, Equatable, Identifiable { let id: String; let title: String }

    let id: String
    let label: String
    let help: String?
    let kind: Kind?
    /// One of the two or three that show first.
    let main: Bool?
    let `default`: ClipsValue?
    let maxChars: Int?
    let min: Double?
    let max: Double?
    let step: Double?
    let unit: String?
    let options: [Option]?
    let of: Ground?
    let part: Part?
    /// Another control that has to be changed first; without it this one does nothing.
    let after: String?
    /// The versions of the idea that use it; nil is all of them.
    let versions: [String]?

    private enum Keys: String, CodingKey { case id, label, help, kind, main, `default`, maxChars, min, max, step, unit, options, of, part, after, versions }

    /// A newer service can know a kind or a part that this window does not draw; the clip opens all the same.
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        func word<T: RawRepresentable>(_ key: Keys) throws -> T? where T.RawValue == String {
            try fields.decodeIfPresent(String.self, forKey: key).flatMap(T.init(rawValue:))
        }
        id = try fields.decode(String.self, forKey: .id)
        label = try fields.decode(String.self, forKey: .label)
        help = try fields.decodeIfPresent(String.self, forKey: .help)
        kind = try word(.kind)
        main = try fields.decodeIfPresent(Bool.self, forKey: .main)
        `default` = try fields.decodeIfPresent(ClipsValue.self, forKey: .default)
        maxChars = try fields.decodeIfPresent(Int.self, forKey: .maxChars)
        min = try fields.decodeIfPresent(Double.self, forKey: .min)
        max = try fields.decodeIfPresent(Double.self, forKey: .max)
        step = try fields.decodeIfPresent(Double.self, forKey: .step)
        unit = try fields.decodeIfPresent(String.self, forKey: .unit)
        options = try fields.decodeIfPresent([Option].self, forKey: .options)
        of = try word(.of)
        part = try word(.part)
        after = try fields.decodeIfPresent(String.self, forKey: .after)
        versions = try fields.decodeIfPresent([String].self, forKey: .versions)
    }

    var isMain: Bool { main == true }
    var range: ClosedRange<Double> { (min ?? 0)...Swift.max(min ?? 0, max ?? 1) }

    /// Kept inside its limits and on its steps.
    func fitted(_ number: Double) -> Double {
        let low = range.lowerBound, inside = Swift.min(range.upperBound, Swift.max(low, number))
        guard let step, step > 0 else { return inside }
        return Swift.min(range.upperBound, low + ((inside - low) / step).rounded() * step)
    }
}

/// Where an effect would come by itself, with a sentence for the moment.
struct ClipsMoment: Decodable, Equatable {
    let fromSec: Double
    let toSec: Double
    let score: Double?
    let say: String?
    /// The effect stands there.
    let came: Bool?
}

/// One effect in one clip, also when it did not come: its condition, and why it is there or not.
struct ClipsChance: Decodable, Equatable, Identifiable {
    struct When: Decodable, Equatable {
        /// The condition in words, with its numbers in it.
        var say: String
        /// The one or two numbers of the condition.
        let params: [ClipsParam]
        var values: [String: ClipsValue?]
    }

    let effect: String
    let came: Bool
    var why: String
    var when: When?
    var moments: [ClipsMoment]
    /// Why a person cannot put it at the playhead by hand; nil when he can.
    let notByHand: String?
    var id: String { effect }
}

/// What the timeline may do with the block of an effect.
struct ClipsMay: Decodable, Equatable { let move: Bool; let stretch: Bool }

/// The four choices that make a clip, and how easily effects come by themselves: one click changes the clip. The service
/// says what each of them can be in this clip.
struct ClipsLook: Decodable, Equatable {
    enum Part: String, CaseIterable, Identifiable {
        case layout, captions, zooms, chat, mode
        var id: String { rawValue }
        var title: String { self == .mode ? "Automatic" : rawValue.capitalized }
    }

    struct Option: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        /// Why this clip cannot have it, in one sentence; nil for a choice that works.
        var blocked: String?

        private enum Keys: String, CodingKey { case id, title, blocked }

        init(id: String, title: String, blocked: String? = nil) { (self.id, self.title, self.blocked) = (id, title, blocked) }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: Keys.self)
            id = try Choice.word(fields, .id)
            title = try fields.decode(String.self, forKey: .title)
            blocked = try fields.decodeIfPresent(String.self, forKey: .blocked)
        }
    }

    struct Choice: Decodable, Equatable {
        /// nil when the clip was changed by hand into something that none of the options is.
        var value: String?
        var options: [Option]
        var title: String { options.first { $0.id == value }?.title ?? "Your Own" }

        private enum Keys: String, CodingKey { case value, options }

        init(value: String?, options: [Option]) { (self.value, self.options) = (value, options) }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: Keys.self)
            value = try fields.decodeNil(forKey: .value) ? nil : Self.word(fields, .value)
            options = try fields.decode([Option].self, forKey: .options)
        }

        /// A yes or no reads as "on" and "off" here.
        static func word<Key: CodingKey>(_ fields: KeyedDecodingContainer<Key>, _ key: Key) throws -> String {
            if let isOn = try? fields.decode(Bool.self, forKey: key) { return isOn ? "on" : "off" }
            return try fields.decode(String.self, forKey: key)
        }
    }

    var layout: Choice
    var captions: Choice
    var zooms: Choice
    var chat: Choice
    var mode: Choice

    /// What the service takes for a choice.
    static func wire(_ value: String) -> ClipsValue { value == "on" ? .flag(true) : value == "off" ? .flag(false) : .text(value) }

    subscript(_ part: Part) -> Choice {
        get {
            switch part {
            case .layout: layout
            case .captions: captions
            case .zooms: zooms
            case .chat: chat
            case .mode: mode
            }
        }
        set {
            switch part {
            case .layout: layout = newValue
            case .captions: captions = newValue
            case .zooms: zooms = newValue
            case .chat: chat = newValue
            case .mode: mode = newValue
            }
        }
    }
}

enum CaptionStyle { static let effect = "acting-captions" }

/// One spoken word as the captions write it, and the line of the captions it belongs to.
struct ClipsSpoken: Equatable, Identifiable {
    let index: Int
    let line: Int
    let fromSec: Double
    let toSec: Double
    var text: String
    var id: Int { index }

    /// The words of the lines. A line knows its own time only, so each word gets the share of its letters.
    static func words(of lines: [ClipsLine]) -> [ClipsSpoken] {
        var words: [ClipsSpoken] = []
        for (number, line) in lines.enumerated() {
            let texts = line.text.split(separator: " ").map(String.init)
            let letters = Double(texts.reduce(0) { $0 + $1.count + 1 })
            var at = line.fromSec
            for text in texts {
                let length = (line.toSec - line.fromSec) * Double(text.count + 1) / max(1, letters)
                words.append(ClipsSpoken(index: words.count, line: number, fromSec: at, toSec: at + length, text: text))
                at += length
            }
        }
        return words
    }
}

/// What plays, in seconds of the clip's movie, and how much more the recording has on each side.
struct ClipsTrim: Decodable, Equatable {
    var fromSec: Double
    var toSec: Double
    let beforeSec: Double
    let afterSec: Double
    /// What a person reads when a bracket stops there.
    let whyBefore: String?
    let whyAfter: String?
    /// Clean places for a cut, between two sentences or in a pause.
    let edges: Edges?
    /// What plays, piece by piece; nil from a service that is older than this window.
    var pieces: [ClipsPiece]?
    /// The cuts of the person, and the ones that an effect made. Nil from a service that is older than this window.
    var ownCuts: [Cut]?
    var effectCuts: [Cut]?

    struct Cut: Decodable, Equatable {
        let fromSec: Double
        let toSec: Double
        /// The effect that made it.
        var id: String?
    }
    struct Edges: Decodable, Equatable { let starts: [Double]; let ends: [Double] }
}

/// A text or a card on the finished picture that a hand can take: when and where it stands, and the controls that a drag,
/// a corner and a double-click change.
struct ClipsHandle: Decodable, Equatable {
    let fromSec: Double
    let toSec: Double
    let box: ClipsBox
    let text: String?
    let place: String?
    let size: String?
    let words: String?
}

/// A handle with the proposal it belongs to.
struct ClipsMark: Equatable, Identifiable, Decodable {
    let proposal: String
    let handle: ClipsHandle
    var id: String { "\(proposal) \(handle.fromSec)" }
    var box: ClipsBox { handle.box }

    private enum Keys: String, CodingKey { case id }

    init(proposal: String, handle: ClipsHandle) { (self.proposal, self.handle) = (proposal, handle) }

    init(from decoder: Decoder) throws {
        proposal = try decoder.container(keyedBy: Keys.self).decode(String.self, forKey: .id)
        handle = try ClipsHandle(from: decoder)
    }
}

extension ClipsAPI {
    /// Each change answers the whole clip as it is now, because one change can move other effects.
    struct EditAnswer: Decodable {
        var detail: ClipsDetail?
        var warnings: [String] = []
        /// The effect or the element that was added.
        var made: String?
        /// Every element of the edit after the change, from the methods that change one of them.
        var items: [ClipsItem]?
        var job: ClipsJob?
        /// More of the recording came in, and nobody has looked at it yet.
        var isLonger = false

        private enum Keys: String, CodingKey { case id, made, items, warnings, clip, job, loaded }

        init(warnings: [String] = []) { self.warnings = warnings }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: Keys.self)
            warnings = try fields.decodeIfPresent([String].self, forKey: .warnings) ?? []
            made = try fields.decodeIfPresent(String.self, forKey: .id) ?? fields.decodeIfPresent(String.self, forKey: .made)
            items = try fields.decodeIfPresent([ClipsItem].self, forKey: .items)
            job = try fields.decodeIfPresent(ClipsJob.self, forKey: .job)
            isLonger = try fields.decodeIfPresent(Bool.self, forKey: .loaded) ?? false
            detail = fields.contains(.clip) ? try ClipsDetail(from: decoder) : nil
        }
    }

    enum SetLook: ClipsMethod {
        static let name = "clip.look"
        struct Params: Encodable { let clipId: String; let look: [String: ClipsValue] }
        typealias Result = EditAnswer
    }

    /// Other values for an effect, as one change of the edit. An effect that was only an idea goes into the clip with it.
    enum Tune: ClipsMethod {
        static let name = "proposal.tune"
        /// `replace` starts from the controls again after a change in the editor; it is only ever true or left out.
        struct Params: Encodable { let clipId: String; let id: String; let values: [String: ClipsValue]; var replace: Bool? }
        typealias Result = EditAnswer
    }

    enum ResetProposal: ClipsMethod {
        static let name = "proposal.reset"
        struct Params: Encodable { let clipId: String; let id: String }
        typealias Result = EditAnswer
    }

    /// The seconds of the movie that play. A start before 0 or an end after the movie loads more of the recording.
    enum Trim: ClipsMethod {
        static let name = "clip.trim"
        struct Params: Encodable { let clipId: String; let fromSec: Double; let toSec: Double }
        typealias Result = EditAnswer
        /// It can load a minute of the recording first.
        static var patience: Double { 600 }
    }

    /// Loads some seconds more on both sides of an opened clip, when nothing else is to do.
    enum LoadAhead: ClipsMethod {
        static let name = "clip.ahead"
        static let jobKind = "clip.ahead"
        typealias Params = ClipRef
        struct Result: Decodable {}
    }

    enum Redo: ClipsMethod {
        static let name = "clip.redo"
        typealias Params = ClipRef
        typealias Result = EditAnswer
    }

    /// The finished picture at one second with values that are saved nowhere.
    enum Still: ClipsMethod {
        static let name = "proposal.still"
        struct Item: Encodable, Equatable { let id: String; let values: [String: ClipsJSON] }
        struct Params: Encodable, Equatable {
            let clipId: String
            var id: String?
            /// An effect that the clip does not have, put there for this picture only.
            var effect: String?
            var values: [String: ClipsValue]?
            var look: [String: ClipsValue]?
            /// Other words over the first seconds, before anybody saved them.
            var hook: String?
            /// One element with other values.
            var item: Item?
            /// The captions in this look.
            var captions: LookValue?
            /// Only the layout of the clip: no caption, no hook, no effect.
            var bare: Bool?
            /// Without it a bare picture shows him where his face is seen well.
            var atSec: Double?
            var width: Int?
        }
        /// For a new effect `atSec` is the second at which it is seen best.
        /// `note` says what this picture cannot show at that second.
        struct Result: Decodable { let path: String; var atSec: Double?; var note: String?; let marks: [ClipsMark]? }
    }

    /// Why each effect came or not. The page of the clip is there before it: to work this out takes a second or two.
    enum Chances: ClipsMethod {
        static let name = "clip.explain"
        struct Params: Encodable { let clipId: String; let switchedOn = true }
        struct Result: Decodable { let effects: [ClipsChance] }
    }

    /// The words over the first seconds, whoever wrote the ones that stand there. Empty ones take them out.
    enum SetHook: ClipsMethod {
        static let name = "clip.hook.set"
        struct Params: Encodable { let clipId: String; let text: String }
        typealias Result = EditAnswer
    }

    /// Other numbers for the condition of an effect: it comes at exactly the moments that match them.
    enum SetWhen: ClipsMethod {
        static let name = "effect.when"
        struct Params: Encodable { let clipId: String; let effect: String; let values: [String: ClipsValue] }
        typealias Result = EditAnswer
    }

    /// Only counts the moments.
    enum TryWhen: ClipsMethod {
        static let name = "effect.when.try"
        typealias Params = SetWhen.Params
        struct Result: Decodable { let when: ClipsChance.When; let moments: [ClipsMoment] }
    }

    /// An effect at a second by hand, whatever its condition says.
    enum AddEffect: ClipsMethod {
        static let name = "effect.add"
        struct Params: Encodable { let clipId: String; let effect: String; let atSec: Double; var values: [String: ClipsValue]? }
        typealias Result = EditAnswer
    }

    /// For which clips something counts from now on.
    enum Scope: String, Encodable { case all, streamer }

    /// The person's own start values of an effect.
    enum EffectDefaults: ClipsMethod {
        static let name = "effect.defaults"
        struct Params: Encodable { let effect: String; let scope: Scope; var streamer: String?; var values: [String: ClipsValue]? }
        struct Result: Decodable {}
    }

    /// How a clip starts.
    enum LookDefaults: ClipsMethod {
        static let name = "look.defaults"
        struct Params: Encodable { let scope: Scope; var streamer: String?; let look: [String: ClipsValue] }
        struct Result: Decodable {}
    }
}
