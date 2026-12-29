import Foundation

/// The numbers of a transition as a hand sets them. The look keeps each value as a run over the transition's length
/// (`transitions/types.ts`); here each side has one number, which is what it goes to (the clip that leaves) or comes from
/// (the clip that comes).
extension EditProject.TransitionShape {
    /// Where both pictures go. A look with a wipe and no move has the way of its edge.
    enum Way: String, CaseIterable {
        case none, left, right, up, down

        fileprivate var sign: Double { self == .left || self == .up ? -1 : 1 }
        fileprivate var isAcross: Bool { self == .left || self == .right }
        /// The edge that a wipe starts from to run this way.
        fileprivate var edge: String { [.right: "left", .left: "right", .down: "top", .up: "bottom"][self] ?? "left" }
    }

    enum Part: String, CaseIterable { case leaves, comes }
    enum Value: String, CaseIterable { case moves, blur, size, turn, fade }

    // MARK: The way

    var way: Way {
        let run = { (range: [Double]?) in (range?.last ?? 0) - (range?.first ?? 0) }
        let x = run(`in`.shiftX) + run(out.shiftX), y = run(`in`.shiftY) + run(out.shiftY)
        if x != 0 || y != 0 { return abs(x) >= abs(y) ? (x < 0 ? .left : .right) : (y < 0 ? .up : .down) }
        // Two clips that go against each other by the same share still move: the way is the one of the clip that comes.
        let across = run(`in`.shiftX), down = run(`in`.shiftY)
        if across != 0 || down != 0 { return abs(across) >= abs(down) ? (across < 0 ? .left : .right) : (down < 0 ? .up : .down) }
        guard let edge = (`in`.wipe ?? out.wipe)?.edge else { return .none }
        return Way.allCases.first { $0 != .none && $0.edge == edge } ?? .none
    }

    /// Turns the transition to another way with the same shares. A still one starts to push, one that stops fades, so that
    /// no choice makes a transition that nobody sees.
    mutating func turn(to next: Way) {
        let now = way
        guard next != now else { return }
        let isWipe = !moves && (`in`.wipe != nil || out.wipe != nil)
        if isWipe, next != .none {
            `in`.wipe?.edge = next.edge
            out.wipe?.edge = next.edge
            return
        }
        // How far each side goes along the way: 1 is the whole picture.
        let left = now == .none ? 1 : (end(out, now) * now.sign), came = now == .none ? 1 : (start(`in`, now) * -now.sign)
        (out.shiftX, out.shiftY, `in`.shiftX, `in`.shiftY) = (nil, nil, nil, nil)
        guard next != .none else {
            (`in`.wipe, out.wipe) = (nil, nil)
            if through == nil, `in`.opacity == nil { `in`.opacity = [0, 1] }
            return
        }
        let leaves = left == 0 ? nil : [0, left * next.sign], comes = came == 0 ? nil : [came * -next.sign, 0]
        if next.isAcross { (out.shiftX, `in`.shiftX) = (leaves, comes) } else { (out.shiftY, `in`.shiftY) = (leaves, comes) }
        // A soft edge on a clip that moves runs the same way as the move.
        `in`.wipe?.edge = next.edge
        out.wipe?.edge = next.edge
    }

    private var moves: Bool { out.shiftX != nil || out.shiftY != nil || `in`.shiftX != nil || `in`.shiftY != nil }
    private func end(_ side: EditProject.TransitionSide, _ way: Way) -> Double { (way.isAcross ? side.shiftX : side.shiftY)?.last ?? 0 }
    private func start(_ side: EditProject.TransitionSide, _ way: Way) -> Double { (way.isAcross ? side.shiftX : side.shiftY)?.first ?? 0 }

    // MARK: One number of one side

    static func range(_ value: Value) -> ClosedRange<Double> {
        switch value {
        case .moves: -2...2
        case .blur: 0...0.3
        case .size: 0.05...4
        case .turn: -180...180
        case .fade: 0...1
        }
    }

    /// What a side without this value has the whole time.
    static func rest(_ value: Value) -> Double { value == .size || value == .fade ? 1 : 0 }

    private func field(_ value: Value) -> WritableKeyPath<EditProject.TransitionSide, [Double]?> {
        switch value {
        case .moves: way == .up || way == .down ? \.shiftY : \.shiftX
        case .blur: \.blur
        case .size: \.scale
        case .turn: \.turn
        case .fade: \.opacity
        }
    }

    subscript(_ value: Value, _ part: Part) -> Double {
        get {
            let side = part == .leaves ? out : `in`, rest = Self.rest(value)
            guard let range = side[keyPath: field(value)], range.count >= 2 else { return rest }
            if Self.isBell(range) { return range[1] }
            return part == .leaves ? range[range.count - 1] : range[0]
        }
        set {
            let field = field(value), rest = Self.rest(value), limits = Self.range(value), kept = min(limits.upperBound, max(limits.lowerBound, newValue))
            var side = part == .leaves ? out : `in`
            // A blur is most in the middle and gone at both ends, so that no side jumps from sharp to soft.
            let isBell = side[keyPath: field].map(Self.isBell) ?? (value == .blur)
            side[keyPath: field] = kept == rest ? nil : isBell ? [rest, kept, rest] : part == .leaves ? [rest, kept] : [kept, rest]
            if part == .leaves { out = side } else { `in` = side }
        }
    }

    /// `[0, 0.07, 0]`: the same at both ends and another value between them.
    private static func isBell(_ range: [Double]) -> Bool { range.count == 3 && range[0] == range[2] }

    // MARK: The soft edge

    /// How soft the edge of a wipe is; nil without one.
    var softness: Double? {
        get { (`in`.wipe ?? out.wipe)?.soft }
        set {
            guard let newValue else {
                (`in`.wipe, out.wipe) = (nil, nil)
                if through == nil, !moves, `in`.opacity == nil { `in`.opacity = [0, 1] }
                return
            }
            if out.wipe != nil { out.wipe?.soft = newValue }
            if `in`.wipe != nil || out.wipe == nil {
                `in`.wipe = .init(edge: `in`.wipe?.edge ?? (way == .none ? Way.right : way).edge, soft: newValue)
            }
            // Behind an edge the clip that comes is whole: a fade on top of it would hide the edge.
            if `in`.opacity == [0, 1] { `in`.opacity = nil }
        }
    }

    // MARK: Through a colour

    /// The colour between the two clips; nil: one goes straight over into the other.
    var color: String? {
        get { through?.color }
        set {
            guard let newValue else {
                through = nil
                // The leaving clip only went away to show the colour.
                if out.opacity == [1, 0] { out.opacity = nil }
                return
            }
            through = Through(color: newValue, holdMs: through?.holdMs ?? 80)
            if out.opacity == nil { out.opacity = [1, 0] }
            if `in`.opacity == nil { `in`.opacity = [0, 1] }
        }
    }
}
