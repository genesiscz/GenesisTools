import Foundation

/// A text look as the services send it: a tree of values with every default filled in. The kit knows no Swift type of a look,
/// because each editor has one of its own; an editor turns this tree into its type and back with `Codable`.
public enum LookValue: Equatable, Sendable {
    case none
    case flag(Bool)
    case number(Double)
    case text(String)
    case list([LookValue])
    case group([String: LookValue])

    public var flag: Bool? { if case .flag(let value) = self { value } else { nil } }
    public var number: Double? { if case .number(let value) = self { value } else { nil } }
    public var text: String? { if case .text(let value) = self { value } else { nil } }
    public var list: [LookValue]? { if case .list(let value) = self { value } else { nil } }
    public var group: [String: LookValue]? { if case .group(let value) = self { value } else { nil } }

    /// The value at a path like "box.bar.width" or "outline.0.color"; nil when nothing is there.
    public subscript(path: String) -> LookValue? {
        var at = self
        for step in path.split(separator: ".") {
            switch at {
            case .group(let fields):
                guard let next = fields[String(step)] else { return nil }
                at = next
            case .list(let items):
                guard let index = Int(step), items.indices.contains(index) else { return nil }
                at = items[index]
            default: return nil
            }
        }
        return at == .none ? nil : at
    }

    /// The same tree with another value at `path`; nil takes it out. A part on the way that is not there yet starts as
    /// `LookStart` says, so a new box is a whole box at once.
    public func setting(_ path: String, to value: LookValue?) -> LookValue { put(path.split(separator: ".").map(String.init)[...], value, at: "") }

    private func put(_ steps: ArraySlice<String>, _ value: LookValue?, at here: String) -> LookValue {
        guard let step = steps.first else { return value ?? .none }
        // Nothing is inside a single value or a null, so taking something out of one leaves it as it is.
        if value == nil, group == nil, list == nil { return self }
        let rest = steps.dropFirst(), there = here.isEmpty ? step : "\(here).\(step)"
        if case .list(var items) = self {
            guard let index = Int(step) else { return self }
            if items.indices.contains(index) {
                if rest.isEmpty, value == nil { items.remove(at: index) } else { items[index] = items[index].put(rest, value, at: there) }
            } else if index == items.count, value != nil {
                items.append((LookStart.value(there) ?? .group([:])).put(rest, value, at: there))
            }
            return .list(items)
        }
        var fields = group ?? [:]
        if rest.isEmpty {
            fields[step] = value
        } else if let child = fields[step] {
            fields[step] = child.put(rest, value, at: there)
        } else if value != nil {
            let start = LookStart.value(there) ?? (Int(rest.first ?? "") == nil ? .group([:]) : .list([]))
            fields[step] = start.put(rest, value, at: there)
        }
        return .group(fields)
    }
}

extension LookValue: Codable {
    public init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if box.decodeNil() { self = .none }
        else if let value = try? box.decode(Bool.self) { self = .flag(value) }
        else if let value = try? box.decode(Double.self) { self = .number(value) }
        else if let value = try? box.decode(String.self) { self = .text(value) }
        else if let value = try? box.decode([LookValue].self) { self = .list(value) }
        else { self = .group(try box.decode([String: LookValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var box = encoder.singleValueContainer()
        switch self {
        case .none: try box.encodeNil()
        case .flag(let value): try box.encode(value)
        case .number(let value): try box.encode(value)
        case .text(let value): try box.encode(value)
        case .list(let value): try box.encode(value)
        case .group(let value): try box.encode(value)
        }
    }

    /// Any `Codable` look as a tree, and a tree as that look.
    public init(_ look: some Encodable) throws { self = try JSONDecoder().decode(LookValue.self, from: JSONEncoder().encode(look)) }
    public func decoded<Look: Decodable>(as type: Look.Type = Look.self) throws -> Look { try JSONDecoder().decode(type, from: JSONEncoder().encode(self)) }
}

extension LookValue: ExpressibleByStringLiteral, ExpressibleByFloatLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral,
    ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral {
    public init(stringLiteral value: String) { self = .text(value) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(booleanLiteral value: Bool) { self = .flag(value) }
    public init(arrayLiteral elements: LookValue...) { self = .list(elements) }
    public init(dictionaryLiteral elements: (String, LookValue)...) { self = .group(Dictionary(elements) { $1 }) }
}

/// How a part of a look starts when a person switches it on: every field that the engine wants, in numbers that show at once.
enum LookStart {
    static func value(_ path: String) -> LookValue? { table[LookField.key(path)] }

    private static let box: LookValue = ["shape": "round", "color": "#111114", "angle": 90, "opacity": 0.86, "padX": 0.4, "padY": 0.16, "radius": 0.2]
    private static let table: [String: LookValue] = [
        "outline": [], "outline.#": ["color": "#000000", "width": 0.12],
        "shadow": ["color": "#000000", "opacity": 0.8, "x": 0, "y": 0.06, "blur": 0.15, "solid": false],
        "glow": ["color": "#FF4FD8", "size": 0.3, "strength": 0.8],
        "box": with(box, ["around": "line"]), "box.edge": ["color": "#FFFFFF", "width": 0.04],
        "box.bar": ["side": "left", "color": "#F7C531", "width": 0.14, "inset": 0],
        "box.come": ["how": "wipe", "ms": 420, "barMs": 100, "leadMs": 180], "box.leave": ["how": "wipe", "ms": 320],
        "rows": [], "rows.#": [:], "rows.#.fill": ["color": "#FFFFFF", "angle": 90], "rows.#.box": ["color": "#111114", "angle": 90, "opacity": 1],
        "stay": ["how": "float", "size": 0.08, "ms": 1200],
        "said": ["along": false, "keep": false, "size": 1, "lift": 0, "glide": false, "before": 1], "said.fill": ["color": "#FFE81A", "angle": 90],
        "said.box": box, "said.box.edge": ["color": "#FFFFFF", "width": 0.04],
        "accent": ["size": 1, "turn": 0], "accent.fill": ["color": "#FFE81A", "angle": 90], "accent.box": box, "accent.box.edge": ["color": "#FFFFFF", "width": 0.04],
        "shout": ["size": 1.2, "shake": 0.05], "shout.fill": ["color": "#FF4A36", "angle": 90],
        "speakers": [], "speakers.#": "#FFFFFF",
    ]

    /// Every start, for the test that holds them to the engine's fields.
    static var all: [String: LookValue] { table }

    private static func with(_ value: LookValue, _ more: [String: LookValue]) -> LookValue { .group((value.group ?? [:]).merging(more) { $1 }) }
}
