import GenesisKitBase
import SwiftUI

/// A key of an editor in the raised look: it stands on a foot and goes down under the finger. In the classic look a window
/// keeps its own buttons, so this style is only asked for where the skin is raised.
public struct EditorKeyStyle: ButtonStyle {
    public enum Kind: Sendable { case plain, main }

    let kind: Kind
    let height: CGFloat
    let fills: Bool

    public init(_ kind: Kind = .plain, height: CGFloat = 34, fills: Bool = false) {
        self.kind = kind
        self.height = height
        self.fills = fills
    }

    public func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration, kind: kind, height: height, fills: fills) }

    private struct Face: View {
        let configuration: Configuration
        let kind: Kind
        let height: CGFloat
        let fills: Bool
        @Environment(\.editorSkin) private var skin
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion
        @State private var isPointed = false

        var body: some View {
            let isSmall = height < 30
            let shape = RoundedRectangle(cornerRadius: height > 40 ? 15 : isSmall ? 9 : skin.key.radius, style: .continuous), foot: CGFloat = height > 40 ? 5 : isSmall ? 2 : 3
            let isDown = configuration.isPressed, ink = kind == .main ? skin.key.mainInk : skin.colors.text
            configuration.label
                .font(.system(size: height > 40 ? 16 : isSmall ? 12.5 : 13, weight: .bold, design: skin.letters))
                .foregroundStyle(configuration.role == .destructive ? skin.key.warning : ink)
                .lineLimit(1)
                .padding(.horizontal, fills ? 6 : 12)
                .frame(maxWidth: fills ? .infinity : nil)
                .frame(minWidth: height, minHeight: height)
                .background(shape.fill(kind == .main ? skin.key.main : skin.key.fill).overlay(shape.fill(ink.opacity(isPointed && isEnabled && !isDown ? 0.07 : 0))))
                .offset(y: isDown && !reduceMotion ? foot - 1 : 0)
                .background(shape.fill(kind == .main ? skin.key.mainEdge : skin.key.edge).offset(y: foot).opacity(isEnabled ? 1 : 0))
                .opacity(isEnabled ? isDown && reduceMotion ? 0.7 : 1 : 0.45)
                .contentShape(Rectangle())
                .onHover { isPointed = $0 }
                .animation(.easeOut(duration: isDown ? 0.05 : 0.16), value: isDown)
        }
    }
}

/// A slider in the look of its window: the one of the system, or a line in the colour of the tool with a white knob.
public struct EditorSlider: View {
    @Binding var value: Double
    let range: ClosedRange<Double>
    let step: Double?
    let changing: (Bool) -> Void
    @Environment(\.editorSkin) private var skin
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.sliderNumber) private var number
    @State private var isHeld = false
    @FocusState private var isFocused: Bool
    @Environment(\.controlActiveState) private var windowState

    public init(value: Binding<Double>, in range: ClosedRange<Double>, step: Double? = nil, onEditingChanged: @escaping (Bool) -> Void = { _ in }) {
        _value = value
        self.range = range
        self.step = step
        changing = onEditingChanged
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.editorSlider")
        let _ = SliderAudit.saw?(number, range)
        if skin.look == .cutout { colored } else { system }
    }

    @ViewBuilder private var system: some View {
        if let step { Slider(value: $value, in: range, step: step, onEditingChanged: changing) } else { Slider(value: $value, in: range, onEditingChanged: changing) }
    }

    /// How far one arrow key goes: a step, as the slider of the system goes, or a twentieth of one without steps.
    nonisolated static func arrowStep(_ step: Double?, length: Double) -> Double {
        if let step, step > 0 { return step }
        return 0.05 * length
    }

    private func fitted(_ next: Double) -> Double {
        guard let step, step > 0 else { return min(range.upperBound, max(range.lowerBound, next)) }
        return min(range.upperBound, range.lowerBound + ((next - range.lowerBound) / step).rounded() * step)
    }

    private var colored: some View {
        let length = max(range.upperBound - range.lowerBound, .ulpOfOne), share = min(1, max(0, (value - range.lowerBound) / length)), knob: CGFloat = 17
        return GeometryReader { place in
            let way = max(1, place.size.width - knob), x = way * share
            ZStack(alignment: .leading) {
                Capsule().fill(skin.colors.text.opacity(0.16)).frame(height: 5)
                Capsule().fill(skin.colors.accent).frame(width: x + knob / 2, height: 5)
                Circle().fill(.white).frame(width: knob, height: knob).shadow(color: .black.opacity(0.45), radius: 1.5, y: 1)
                    .overlay { if isFocused, windowState == .key { Circle().strokeBorder(skin.colors.accent, lineWidth: 2).padding(-4) } }
                    .offset(x: x)
            }
            .frame(height: 24)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { hand in
                if !isHeld {
                    isHeld = true
                    changing(true)
                }
                StepPace.step("kit.slider.drag")
                value = fitted(range.lowerBound + min(1, max(0, (hand.location.x - knob / 2) / way)) * length)
            }.onEnded { _ in
                isHeld = false
                StepPace.end("kit.slider.drag")
                PerfMainBusy.measure("kit.slider.release")
                changing(false)
            })
        }
        .frame(height: 24)
        .opacity(isEnabled ? 1 : 0.45)
        // VoiceOver and the arrow keys have the slider that they know.
        .accessibilityRepresentation { system }
        // A drag takes the focus too, so that the arrow keys go on from there. The ring stands around the knob: the one of the
        // system draws a box around the whole row after every drag.
        .focusable(isEnabled)
        .focused($isFocused)
        .focusEffectDisabled()
        .onMoveCommand { direction in
            guard direction == .left || direction == .right else { return }
            let by = Self.arrowStep(step, length: length)
            value = fitted(min(range.upperBound, max(range.lowerBound, value + (direction == .right ? by : -by))))
        }
    }
}

/// A switch that says on and off by its colour also on a coloured field, where the one of the system is white on pale.
public struct EditorSwitchStyle: ToggleStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @Environment(\.editorSkin) private var skin
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion

        var body: some View {
            Button { configuration.isOn.toggle() } label: {
                HStack {
                    configuration.label.font(.system(size: 12.5, weight: .medium)).foregroundStyle(skin.colors.dim)
                    Capsule().fill(configuration.isOn ? skin.colors.sound : skin.colors.text.opacity(0.18)).frame(width: 40, height: 24)
                        .overlay(alignment: configuration.isOn ? .trailing : .leading) { Circle().fill(.white).frame(width: 20, height: 20).padding(2).shadow(color: .black.opacity(0.3), radius: 1, y: 1) }
                }
                .contentShape(Rectangle())
                .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isOn)
            }
            .buttonStyle(.genHoverPlain())
            .opacity(isEnabled ? 1 : 0.45)
            .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
        }
    }
}
