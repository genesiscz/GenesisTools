import SwiftUI

/// A key of the window: it has an edge and no shine, and it goes down under the finger. A real button with a style, so the
/// keyboard, the focus ring and VoiceOver work as everywhere.
struct ClipsKeyStyle: ButtonStyle {
    enum Kind { case plain, main, paper, quiet, room }

    enum Size {
        case large, panel, small

        var height: CGFloat { self == .large ? 50 : self == .panel ? 34 : 32 }
        var edge: CGFloat { self == .large ? 5 : 3 }
        var corner: CGFloat { self == .large ? 15 : 11 }
        var letters: CGFloat { self == .large ? 16 : 13.5 }
        /// How far it goes down; one point of the edge stays.
        var way: CGFloat { edge - 1 }
    }

    var kind = Kind.plain
    var size = Size.small
    /// Fills the width that its row gives it.
    var fills = false

    func makeBody(configuration: Configuration) -> some View {
        KeyFace(configuration: configuration, kind: kind, size: size, fills: fills)
    }

    private struct KeyFace: View {
        let configuration: Configuration
        let kind: Kind
        let size: Size
        let fills: Bool

        @Environment(\.clipsSkin) private var skin
        @Environment(\.isEnabled) private var isEnabled
        @ClipsMoves private var moves
        @State private var isPointed = false

        var body: some View {
            let _ = RenderProbe.hit("clips.keyFace")
            let isDown = configuration.isPressed
            let sinks = isDown && moves != .none
            configuration.label
                .font(.system(size: size.letters, weight: .heavy, design: .rounded))
                .foregroundStyle(isEnabled ? text : skin(.second))
                .lineLimit(1)
                .padding(.horizontal, fills ? 6 : size == .large ? 20 : 12)
                .frame(maxWidth: fills ? .infinity : nil)
                .frame(height: size.height)
                .background(shape.fill(isEnabled ? face : skin(.field)).overlay(shape.fill(skin(.text).opacity(isPointed && isEnabled && !isDown ? 0.07 : 0))))
                .offset(y: sinks ? size.way : 0)
                .background(alignment: .top) {
                    if isEnabled, kind != .quiet {
                        shape.fill(edge).frame(height: size.height).offset(y: size.edge)
                            .shadow(color: .black.opacity(size == .large ? 0.22 : 0), radius: 9, y: 5)
                    }
                }
                .opacity(moves == .none && isDown ? 0.7 : 1)
                .contentShape(Rectangle().inset(by: -1))
                .onHover { isPointed = $0 }
                .animation(isDown ? ClipsMotion.press : moves.animation(ClipsMotion.release), value: isDown)
        }

        private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: size.corner, style: .continuous) }
        private var face: Color {
            switch kind {
            case .plain, .quiet: skin(.key)
            case .room: skin(.roomKey)
            case .main: skin(.mainKey)
            case .paper: skin(.paper)
            }
        }

        private var text: Color {
            switch kind {
            case .plain, .quiet, .room: skin(.keyText)
            case .main: skin(.mainKeyText)
            case .paper: skin(.ink)
            }
        }

        private var edge: Color {
            switch kind {
            case .plain, .quiet, .room: skin(.keyEdge)
            case .main: skin(.mainKeyEdge)
            case .paper: skin(.paperEdge)
            }
        }
    }
}

extension ButtonStyle where Self == ClipsKeyStyle {
    static func clipsKey(_ kind: ClipsKeyStyle.Kind = .plain, _ size: ClipsKeyStyle.Size = .small, fills: Bool = false) -> ClipsKeyStyle {
        ClipsKeyStyle(kind: kind, size: size, fills: fills)
    }
}

/// The words of a key with the letter that does the same.
struct KeyLabel: View {
    let title: String
    var symbol: String?
    var letter: String?

    var body: some View {
        // In a small window the word stays whole and the letter goes.
        ViewThatFits(in: .horizontal) {
            row(letter)
            row(nil)
        }
    }

    /// The arrow of a menu stands after the word, as on every menu of the Mac.
    private var opensMenu: Bool { symbol == "chevron.down" }

    private func row(_ letter: String?) -> some View {
        HStack(spacing: 8) {
            if let symbol, !opensMenu { Image(systemName: symbol).font(.system(size: 12, weight: .bold)) }
            Text(verbatim: title)
            if let symbol, opensMenu { Image(systemName: symbol).font(.system(size: 10, weight: .bold)) }
            if let letter {
                Text(verbatim: letter).font(.system(size: 12, weight: .bold, design: .rounded)).opacity(0.68).padding(.leading, 2).accessibilityHidden(true)
            }
        }
    }
}

/// Two to six choices of which one holds: the switch of the design, with the look of a key on the chosen one.
struct ChoiceBar<Value: Hashable>: View {
    struct Choice: Identifiable {
        let value: Value
        let title: String
        var blocked: String?
        var id: Value { value }

        init(_ value: Value, _ title: String, blocked: String? = nil) {
            self.value = value
            self.title = title
            self.blocked = blocked
        }
    }

    let name: String
    let choices: [Choice]
    let chosen: Value?
    let choose: (Value) -> Void

    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @Namespace private var space

    var body: some View {
        let _ = RenderProbe.hit("clips.choiceBar")
        HStack(spacing: 0) {
            ForEach(choices) { choice in
                let isOn = choice.value == chosen
                Button { choose(choice.value) } label: {
                    Text(verbatim: choice.title)
                        .font(.system(size: 13, weight: isOn ? .bold : .semibold, design: .rounded))
                        .foregroundStyle(isOn ? skin(.mainKeyText) : skin(.second))
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, 12)
                        .frame(height: 29)
                        .background {
                            if isOn {
                                ZStack {
                                    RoundedRectangle(cornerRadius: 10, style: .continuous).fill(skin(.mainKeyEdge)).offset(y: 2)
                                    RoundedRectangle(cornerRadius: 10, style: .continuous).fill(skin(.mainKey))
                                }
                                .matchedGeometryEffect(id: "chosen", in: space)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(choice.blocked != nil)
                .opacity(choice.blocked == nil ? 1 : 0.45)
                .modifier(TooltipWhen(text: choice.blocked))
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .padding(3)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
        .animation(moves.animation(ClipsMotion.release), value: chosen)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(name)
    }
}

/// A tooltip only when there is something to say.
struct TooltipWhen: ViewModifier {
    let text: String?

    func body(content: Content) -> some View {
        if let text { content.instantTooltip(text) } else { content }
    }
}
