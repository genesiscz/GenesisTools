import AppKit
import GenesisKit
import SwiftUI

/// The number of a control as text that can be typed over: a comma counts as a point, a unit is ignored, and Esc puts
/// the old number back.
public struct InspectorNumberField: View {
    let title: String
    let number: InspectorRow.Number
    @State private var typed = ""
    @FocusState private var types: Bool

    public init(_ title: String, _ number: InspectorRow.Number) {
        self.title = title
        self.number = number
    }

    public var body: some View {
        TextField(title, text: $typed)
            .labelsHidden()
            .textFieldStyle(.plain)
            .font(.callout.monospacedDigit())
            .multilineTextAlignment(.trailing)
            .focused($types)
            .frame(width: 50)
            .onSubmit(write)
            .onExitCommand { (typed, types) = (number.words(number.value), false) }
            .onChange(of: types) { _, types in if !types { write() } }
            .onChange(of: number.value, initial: true) { if !types { typed = number.words(number.value) } }
    }

    private func write() {
        guard let read = Self.read(typed) else { return typed = number.words(number.value) }
        // "60 %" means 0.6 where the words of the control are per cent.
        let next = number.fitted(read / number.shownTimes)
        typed = number.words(next)
        if next != number.value { (number.settle ?? number.move)(next) }
    }

    /// The number in what was typed, or nil when there is none.
    public nonisolated static func read(_ typed: String) -> Double? {
        // The minus of the words ("−100 %") is no hyphen, and without it a field that only loses the keyboard would turn the sign.
        Double(typed.replacingOccurrences(of: ",", with: ".").replacingOccurrences(of: "\u{2212}", with: "-").filter { ($0.isASCII && $0.isNumber) || $0 == "." || $0 == "-" })
    }
}

/// What stands in a words field while a person types, and what was kept last. A window may give each keystroke back as
/// the field's value, so the end of typing is measured against what was kept, never against that value.
public struct TypedWords: Equatable, Sendable {
    public private(set) var text = ""
    private var kept = ""

    public init() {}

    /// The window's value: it counts only while nobody types. The words that stand here already are no news, and they
    /// may still wait to be kept: the last keystroke can come back in the moment when the hands leave the field.
    public mutating func arrived(_ value: String, isTyping: Bool) {
        guard !isTyping, value != text else { return }
        text = value
        kept = value
    }

    public mutating func typed(_ next: String) { text = next }

    /// The hands rest or leave: the words to keep, or nil when they are kept already.
    public mutating func rested() -> String? {
        guard text != kept else { return nil }
        kept = text
        return text
    }
}

/// Words of an effect, over as many lines as they need. A pause of the hands counts as an end, so nothing typed waits
/// for a click somewhere else.
public struct InspectorTextField: View {
    let title: String
    let value: String
    let move: (String) -> Void
    let settle: (String) -> Void
    @State private var words = TypedWords()
    @FocusState private var types: Bool

    public init(_ title: String, value: String, move: @escaping (String) -> Void, settle: @escaping (String) -> Void) {
        self.title = title
        self.value = value
        self.move = move
        self.settle = settle
    }

    public var body: some View {
        TextField(title, text: Binding(get: { words.text }, set: { words.typed($0) }), prompt: Text("Write here"), axis: .vertical)
            .labelsHidden()
            .textFieldStyle(.plain)
            .lineLimit(1...8)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(.separator))
            .focused($types)
            .onSubmit(write)
            .onChange(of: value, initial: true) { words.arrived(value, isTyping: types) }
            .onChange(of: words.text) { if types { move(words.text) } }
            .onChange(of: types) { _, types in if !types { write() } }
            .task(id: words.text) {
                guard types else { return }
                try? await Task.sleep(for: .milliseconds(1500))
                if !Task.isCancelled { write() }
            }
    }

    private func write() { if let kept = words.rested() { settle(kept) } }
}

/// The usual colours for one click, and the colour panel for every other one.
public struct InspectorColors: View {
    let value: String?
    let colors: [InspectorRow.Choice.Option]
    let move: (String) -> Void
    let settle: (String) -> Void
    @State private var own = Color.white
    @State private var rest: Task<Void, Never>?

    /// Each option's id is its colour, "#FFD60A".
    public init(value: String?, colors: [InspectorRow.Choice.Option], move: @escaping (String) -> Void = { _ in },
                settle: @escaping (String) -> Void) {
        self.value = value
        self.colors = colors
        self.move = move
        self.settle = settle
    }

    public var body: some View {
        HStack(spacing: 6) {
            ForEach(colors) { color in
                let isPicked = value?.uppercased() == color.id.uppercased()
                Button { settle(color.id) } label: {
                    Circle().fill(HexColor.color(color.id))
                        .overlay(Circle().strokeBorder(.separator))
                        .frame(width: 16, height: 16)
                        .padding(3)
                        .overlay(Circle().strokeBorder(isPicked ? AnyShapeStyle(.tint) : AnyShapeStyle(.clear), lineWidth: 2))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(color.title)
                .accessibilityAddTraits(isPicked ? .isSelected : [])
                .instantTooltip(color.title)
                .rowLive(true)
            }
            ColorPicker("Another colour", selection: Binding(get: { value.map(HexColor.color) ?? own }, set: pick), supportsOpacity: false)
                .labelsHidden()
                .instantTooltip("Another colour")
        }
    }

    /// The colour panel sends every step of the hand; the last one counts.
    private func pick(_ color: Color) {
        own = color
        guard let hex = HexColor.hex(color) else { return }
        move(hex)
        rest?.cancel()
        rest = Task {
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled { settle(hex) }
        }
    }
}

/// A colour as "#FFD60A", both ways. A text that is no colour is white.
public enum HexColor {
    public static func color(_ hex: String) -> Color {
        let value = UInt32(hex.dropFirst(), radix: 16) ?? 0xFFFFFF
        return Color(.sRGB, red: Double(value >> 16 & 0xFF) / 255, green: Double(value >> 8 & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }

    public static func hex(_ color: Color) -> String? {
        guard let color = NSColor(color).usingColorSpace(.sRGB) else { return nil }
        let part = { (value: CGFloat) in Int((min(1, max(0, value)) * 255).rounded()) }
        return String(format: "#%02X%02X%02X", part(color.redComponent), part(color.greenComponent), part(color.blueComponent))
    }
}
