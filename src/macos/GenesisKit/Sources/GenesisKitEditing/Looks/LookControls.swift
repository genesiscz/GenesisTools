import AppKit
import GenesisKit
import SwiftUI

/// A small dark key with a value in it: a menu, a font.
struct LookPillStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @Environment(\.editorSkin) private var skin
        @Environment(\.isEnabled) private var isEnabled
        @State private var isPointed = false

        var body: some View {
            configuration.label
                .font(.system(size: 12.5, weight: .semibold, design: .rounded)).foregroundStyle(skin.colors.text)
                .padding(.horizontal, 10).frame(height: 28)
                .background(skin.colors.well, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay { RoundedRectangle(cornerRadius: 9, style: .continuous).fill(skin.colors.text.opacity(isPointed && isEnabled ? 0.06 : 0)) }
                .opacity(isEnabled ? configuration.isPressed ? 0.7 : 1 : 0.45)
                .contentShape(Rectangle())
                .onHover { isPointed = $0 }
        }
    }
}

struct LookChevron: View {
    @Environment(\.editorSkin) private var skin
    var body: some View { Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(skin.colors.dim) }
}

/// A choice as a menu.
struct LookMenu: View {
    let title: String
    let options: [LookField.Option]
    let chosen: String?
    let pick: (String) -> Void

    var body: some View {
        let _ = RenderProbe.hit("kit.lookMenu")
        MenuButton(style: LookPillStyle(), items: {
            options.map { option in .action(option.title, checked: option.id == chosen, identifier: "look.option.\(option.id)") { pick(option.id) } }
        }, label: {
            HStack(spacing: 6) {
                Text(verbatim: options.first { $0.id == chosen }?.title ?? "Choose").lineLimit(1).minimumScaleFactor(0.8)
                LookChevron()
            }
        })
        .accessibilityLabel(title)
        .accessibilityValue(options.first { $0.id == chosen }?.title ?? "")
        .instantTooltip(title)
    }
}

/// A number that can be typed, dragged sideways, and moved with the arrows (Shift: ten steps). A move is one step in Undo.
struct LookNumber: View {
    /// Its short name in the box; empty when the line says it already.
    var title = ""
    let says: String
    let number: InspectorRow.Number
    var sign = ""
    let step: Double
    var id = ""
    /// The number stands alone at the end of a slider, without a box.
    var isBare = false
    @State private var typed = ""
    @State private var pause = LookPause()
    @State private var from: Double?
    @FocusState private var types: Bool
    @Environment(\.editorSkin) private var skin
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.lookIsNarrow) private var isNarrow

    var body: some View {
        let _ = RenderProbe.hit("kit.lookNumber")
        HStack(spacing: isNarrow ? 2 : 3) {
            if !title.isEmpty {
                Text(verbatim: title).font(.system(size: 12)).foregroundStyle(skin.colors.dim).lineLimit(1).minimumScaleFactor(0.8).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            field
            if !sign.isEmpty { Text(verbatim: sign).font(.system(size: 11.5, design: .rounded)).foregroundStyle(skin.colors.dim).fixedSize().accessibilityHidden(true) }
        }
        .padding(.horizontal, isBare ? 0 : isNarrow ? 6 : 9)
        .frame(height: 28)
        .background { if !isBare { RoundedRectangle(cornerRadius: 9, style: .continuous).fill(skin.colors.well) } }
        .overlay { if types, !isBare { RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(skin.colors.accent, lineWidth: 1.5) } }
        .contentShape(Rectangle())
        .editorResizeCursor()
        .onTapGesture { types = true }
        .gesture(drag, including: isEnabled ? .all : .subviews)
        .opacity(isEnabled ? 1 : 0.45)
        .onDisappear { pause.now() }
    }

    private var field: some View {
        TextField(says, text: $typed)
            .labelsHidden().textFieldStyle(.plain)
            .font(.system(size: 12.5, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(skin.colors.text)
            .multilineTextAlignment(.trailing)
            .focused($types)
            .frame(minWidth: 18)
            .fixedSize(horizontal: true, vertical: false)
            .onSubmit(write)
            .onExitCommand { (typed, types) = (shown, false) }
            .onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { press in
                nudge((press.key == .upArrow ? 1 : -1) * (press.modifiers.contains(.shift) ? 10 : 1))
                return .handled
            }
            .onKeyPress(keys: [.upArrow, .downArrow], phases: .up) { _ in
                pause.now()
                return .handled
            }
            .onChange(of: types) { _, types in if !types { write() } }
            .onChange(of: number.value, initial: true) { typed = shown }
            .accessibilityLabel(says)
            .accessibilityIdentifier(id)
    }

    /// The words of the number without the sign that stands behind it.
    private var shown: String {
        let words = number.words(number.value)
        return sign.isEmpty ? words : words.replacingOccurrences(of: sign, with: "").trimmingCharacters(in: .whitespaces)
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 3).onChanged { hand in
            let start = from ?? number.value
            from = start
            let next = number.fitted(start + (hand.translation.width / 3).rounded() * step * (NSEvent.modifierFlags.contains(.shift) ? 10 : 1))
            if next != number.value {
                StepPace.step("kit.number.drag")
                number.move(next)
            }
        }.onEnded { _ in
            from = nil
            StepPace.end("kit.number.drag")
            PerfMainBusy.measure("kit.number.release")
            number.settle?(number.value)
        }
    }

    private func nudge(_ steps: Double) {
        let next = number.fitted(number.value + steps * step)
        guard next != number.value else { return }
        number.move(next)
        pause.after { number.settle?(next) }
    }

    private func write() {
        pause.now()
        guard typed != shown else { return }
        guard let read = Self.read(typed) else { return typed = shown }
        let next = number.fitted(read / number.shownTimes)
        if next == number.value { typed = shown } else { (number.settle ?? number.move)(next) }
    }

    /// "1:05.2" is a time, and everything else is a number with or without its sign.
    static func read(_ typed: String) -> Double? {
        let parts = typed.split(separator: ":").map { InspectorNumberField.read(String($0)) }
        guard !parts.isEmpty, !parts.contains(nil) else { return nil }
        return parts.compactMap { $0 }.reduce(0) { $0 * 60 + $1 }
    }
}

/// A slider with its number. The arrows on the slider move the number as they do in its field.
struct LookSlider: View {
    let says: String
    let number: InspectorRow.Number
    var sign = ""
    let step: Double
    var id = ""
    @State private var isHeld = false
    @State private var pause = LookPause()

    var body: some View {
        let _ = RenderProbe.hit("kit.lookSlider")
        HStack(spacing: 10) {
            EditorSlider(value: Binding(get: { number.value }, set: move), in: number.range) { held in
                isHeld = held
                if !held { number.settle?(number.fitted(number.value)) }
            }
            .environment(\.sliderNumber, .typed)
            .accessibilityLabel(says)
            .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow], phases: [.down, .repeat]) { press in
                let way: Double = press.key == .rightArrow || press.key == .upArrow ? 1 : -1
                let next = number.fitted(number.value + way * step * (press.modifiers.contains(.shift) ? 10 : 1))
                if next != number.value {
                    number.move(next)
                    pause.after { number.settle?(next) }
                }
                return .handled
            }
            .onDisappear { pause.now() }
            LookNumber(says: says, number: number, sign: sign, step: step, id: id, isBare: true).frame(minWidth: 46, alignment: .trailing)
        }
    }

    private func move(_ next: Double) {
        let next = number.fitted(next)
        guard next != number.value else { return }
        number.move(next)
        if !isHeld { pause.after { number.settle?(next) } }
    }
}

/// A switch without its words: they stand at the left of the line.
struct LookSwitch: View {
    let title: String
    let isOn: Bool
    let set: (Bool) -> Void

    var body: some View {
        Toggle(isOn: Binding(get: { isOn }, set: set)) { EmptyView() }.toggleStyle(EditorSwitchStyle()).fixedSize().frame(height: 28).accessibilityLabel(title)
    }
}

/// A key that is on or off: italic, a font style.
struct LookToggleKey<Label: View>: View {
    let title: String
    let isOn: Bool
    let set: (Bool) -> Void
    @ViewBuilder let label: Label
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("kit.lookToggleKey")
        Button { set(!isOn) } label: {
            label.foregroundStyle(isOn ? ToolInk.ink : skin.colors.text).frame(width: 28, height: 28)
                .background(isOn ? AnyShapeStyle(.white) : AnyShapeStyle(skin.colors.well), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.genHoverPlain())
        .instantTooltip(title)
        .accessibilityLabel(title)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}
