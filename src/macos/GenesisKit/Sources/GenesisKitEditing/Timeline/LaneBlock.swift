import GenesisKit
import SwiftUI

/// What a hand does with a block on a lane, in points since it was taken. The window turns the points into its own time:
/// a cut or a speed under the block changes how much of the recording a point stands for.
public struct LaneDrag: Equatable, Sendable {
    public enum Part: Equatable, Sendable { case start, middle, end }
    public let part: Part
    public let points: CGFloat
    /// The hand took a copy (⌥ held when it took the block); the block itself stays.
    public let isCopy: Bool
}

/// One item on a lane: a click selects it, a drag moves it in time, an edge stretches it, and with ⌥ a drag takes a
/// copy. It draws at its lane's start; the window adds its menu and its words for VoiceOver, and last the offset, so
/// that the hit area moves with the drawing.
public struct LaneBlock: View {
    public struct Look: Equatable, Sendable {
        public var width: CGFloat
        public var height: CGFloat
        /// Its colours come from the skin.
        public var kind: EditorSkin.BlockKind
        public var label: String
        /// What a block shows that has no room for its label (nil: the label, cut).
        public var shortLabel: String?
        public var isSelected: Bool
        /// The sign before the label, in a look that has one.
        public var symbol: String?
        /// How long it comes and goes, in points: a light ramp at each end.
        public var rampIn: CGFloat = 0
        public var rampOut: CGFloat = 0
        /// Keys stand on its lower part (KeyDots), so its name makes room for them.
        public var hasKeys = false
        /// Where its words may stand, when a drawing over the block takes the rest (nil: on the whole block).
        public var wordsRoom: ClosedRange<CGFloat>?
        /// The size of its words.
        public var letters: CGFloat { height > 30 ? 13 : 11 }

        public init(width: CGFloat, height: CGFloat, kind: EditorSkin.BlockKind, label: String, shortLabel: String? = nil,
                    isSelected: Bool, rampIn: CGFloat = 0, rampOut: CGFloat = 0) {
            self.width = width
            self.height = height
            self.kind = kind
            self.label = label
            self.shortLabel = shortLabel
            self.isSelected = isSelected
            self.rampIn = rampIn
            self.rampOut = rampOut
        }

        /// A block that fills its lane has the larger corner.
        public func radius(_ skin: EditorSkin) -> CGFloat { height > 22 ? skin.shapes.block : skin.shapes.smallBlock }
    }

    public struct Abilities: OptionSet, Sendable {
        public let rawValue: Int
        public init(rawValue: Int) { self.rawValue = rawValue }
        public static let move = Abilities(rawValue: 1)
        public static let stretch = Abilities(rawValue: 2)
        public static let copy = Abilities(rawValue: 4)
    }

    public struct Actions {
        public var tap: () -> Void
        /// The hand has the block: once per drag, before the first `drag`.
        public var grab: (LaneDrag.Part) -> Void
        public var drag: (LaneDrag) -> Void
        public var drop: () -> Void

        public init(tap: @escaping () -> Void, grab: @escaping (LaneDrag.Part) -> Void = { _ in },
                    drag: @escaping (LaneDrag) -> Void = { _ in }, drop: @escaping () -> Void = {}) {
            self.tap = tap
            self.grab = grab
            self.drag = drag
            self.drop = drop
        }
    }

    let look: Look
    let can: Abilities
    /// The flash that shows a change somebody else made; it plays when the number changes.
    let flash: Int
    let flashStyle: AttentionPulseStyle
    /// The words over the block while a hand has it.
    let tag: () -> String?
    let actions: Actions
    @State private var held: Held?
    @Environment(\.editorSkin) private var skin

    private struct Held: Equatable { let part: LaneDrag.Part; let isCopy: Bool }

    public init(_ look: Look, can: Abilities, flash: Int = 0, flashStyle: AttentionPulseStyle = .borderFlash(color: .accentColor, cornerRadius: 7),
                tag: @escaping () -> String? = { nil }, actions: Actions) {
        self.look = look
        self.can = can
        self.flash = flash
        self.flashStyle = flashStyle
        self.tag = tag
        self.actions = actions
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.laneBlock")
        let shape = RoundedRectangle(cornerRadius: look.radius(skin), style: .continuous)
        let colors = skin.block(look.kind)
        shape
            .fill(colors.fill.opacity(look.isSelected ? 1 : skin.shapes.restingBlock))
            .overlay(alignment: .leading) { ramp(look.rampIn, leading: true) }
            .overlay(alignment: .trailing) { ramp(look.rampOut, leading: false) }
            .clipShape(shape)
            .overlay(alignment: .bottom) { if skin.shapes.edge > 0 { foot(shape) } }
            .overlay {
                if skin.look == .cutout {
                    RoundedRectangle(cornerRadius: look.radius(skin) + 4, style: .continuous).inset(by: -4)
                        .strokeBorder(skin.colors.selected.opacity(look.isSelected ? 1 : 0), lineWidth: 2.5)
                        .attentionPulse(trigger: flash, style: flashStyle)
                } else {
                    shape.strokeBorder(Color.white.opacity(look.isSelected ? 0.9 : 0), lineWidth: 1.5)
                        .attentionPulse(trigger: flash, style: flashStyle)
                }
            }
            .overlay {
                if look.width > 34 {
                    if skin.look == .cutout {
                        name(colors.ink)
                    } else {
                        Text(verbatim: look.width > 70 ? look.label : look.shortLabel ?? look.label)
                            .font(.system(size: look.height > 22 ? 12 : 10.5, weight: .semibold, design: skin.letters))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .allowsHitTesting(false)
                    }
                }
            }
            .overlay(alignment: .leading) { if can.contains(.stretch) { edge(.start) } }
            .overlay(alignment: .trailing) { if can.contains(.stretch) { edge(.end) } }
            .frame(width: look.width, height: look.height)
            .overlay(alignment: .topLeading) {
                if held != nil, let tag = tag() { TimelineTag(tag) }
            }
            .contentShape(Rectangle())
            .onTapGesture { actions.tap() }
            .gesture(hand(.middle, after: 3))
    }

    /// The sign and the words start at the left, as on a label, and stand over the foot.
    private func name(_ ink: Color) -> some View {
        let size = look.letters, own = look.wordsRoom
        let isWhole = own.map { Self.length(look.label, size: size) <= $0.upperBound - $0.lowerBound } ?? (look.width > 70)
        let words = isWhole ? look.label : look.shortLabel ?? look.label
        let room = Self.room(words: words, size: size, width: look.width)
        return HStack(spacing: 7) {
            if let symbol = look.symbol, room.sign, own == nil { Image(systemName: symbol).font(.system(size: size - 2, weight: .bold)) }
            Text(verbatim: words).font(.system(size: size, weight: .bold, design: skin.letters)).lineLimit(1)
        }
        .foregroundStyle(ink)
        .padding(.leading, own?.lowerBound ?? room.lead)
        .padding(.trailing, own.map { look.width - $0.upperBound } ?? 5)
        .padding(.bottom, skin.shapes.edge + (look.hasKeys ? KeyDotRow.lift(look.height) : 0))
        .frame(width: look.width, alignment: .leading)
        .allowsHitTesting(false)
    }

    /// How long words are on a block. A lane has hundreds of blocks, so it is taken from their count.
    public nonisolated static func length(_ words: String, size: CGFloat) -> CGFloat { CGFloat(words.count) * size * 0.6 }

    /// The words come first: they are whole before the block keeps its distance from the edge, and the sign stands only beside
    /// whole words.
    nonisolated static func room(words: String, size: CGFloat, width: CGFloat) -> (lead: CGFloat, sign: Bool) {
        let free = width - 5 - length(words, size: size)
        return (min(12, max(5, free)), free >= 12 + size + 7)
    }

    /// The part of the block's own shape that its face does not cover.
    private func foot(_ shape: RoundedRectangle) -> some View {
        shape.fill(.black.opacity(0.22)).frame(height: look.height)
            .mask { Rectangle().overlay(alignment: .top) { shape.frame(height: look.height - skin.shapes.edge).blendMode(.destinationOut) }.compositingGroup() }
            .allowsHitTesting(false)
    }

    private func ramp(_ points: CGFloat, leading: Bool) -> some View {
        LinearGradient(colors: [Color.white.opacity(0.32), Color.white.opacity(0)],
                       startPoint: leading ? .leading : .trailing, endPoint: leading ? .trailing : .leading)
            .frame(width: max(0, min(look.width / 2, points)))
            .allowsHitTesting(false)
    }

    private func edge(_ part: LaneDrag.Part) -> some View {
        Rectangle()
            .fill(Color.white.opacity(0.001))
            .frame(width: min(8, look.width / 3))
            .contentShape(Rectangle())
            .editorResizeCursor()
            .gesture(hand(part, after: 1))
    }

    private func hand(_ part: LaneDrag.Part, after points: CGFloat) -> some Gesture {
        // In the window's own points: the block goes with the hand, so in its own space each step takes back a part of the way.
        DragGesture(minimumDistance: points, coordinateSpace: .global).onChanged { value in
            if held == nil {
                let isCopy = part == .middle && can.contains(.copy) && NSEvent.modifierFlags.contains(.option)
                guard part != .middle || can.contains(.move) || isCopy else { return }
                held = Held(part: part, isCopy: isCopy)
                actions.grab(part)
            }
            guard let held else { return }
            StepPace.step("kit.laneBlock.drag")
            actions.drag(LaneDrag(part: held.part, points: value.translation.width, isCopy: held.isCopy))
        }.onEnded { _ in
            guard held != nil else { return }
            held = nil
            StepPace.end("kit.laneBlock.drag")
            PerfMainBusy.measure("kit.laneBlock.drop")
            actions.drop()
        }
    }
}
