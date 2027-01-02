import GenesisKit
import SwiftUI

/// The name of a control and its value above it: the name in the text colour (dim read as disabled), the value dim.
public struct InspectorLabel: View {
    let text: String
    let value: String?
    @Environment(\.editorSkin) private var skin

    public init(text: String, value: String? = nil) {
        self.text = text
        self.value = value
    }

    public var body: some View {
        HStack {
            let isRaised = skin.look == .cutout
            Text(text).font(.system(size: isRaised ? 13.5 : 12.5, weight: isRaised ? .bold : .medium, design: skin.letters)).foregroundStyle(skin.colors.text)
            Spacer()
            if let value {
                Text(verbatim: value).font(.system(size: isRaised ? 12.5 : 12, weight: isRaised ? .semibold : .regular, design: skin.letters).monospacedDigit()).foregroundStyle(skin.colors.dim)
            }
        }
    }
}

/// A sentence under a control: what it does, or why it is off.
public struct InspectorNote: View {
    let text: String
    @Environment(\.editorSkin) private var skin

    public init(_ text: String) { self.text = text }

    public var body: some View {
        Text(verbatim: text).font(.system(size: 11.5, design: skin.letters)).foregroundStyle(skin.colors.dim)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// A switch at the right edge of the inspector with its label on the left, like the rows of System Settings.
public struct InspectorSwitch: View {
    let title: String
    @Binding var isOn: Bool
    @Environment(\.editorSkin) private var skin

    public init(_ title: String, isOn: Binding<Bool>) {
        self.title = title
        _isOn = isOn
    }

    public var body: some View {
        // The switch style draws the title beside the switch, which VoiceOver then read without a name.
        if skin.look == .cutout {
            toggle.toggleStyle(EditorSwitchStyle()).accessibilityLabel(title)
        } else {
            toggle.toggleStyle(.switch).accessibilityLabel(title)
        }
    }

    private var toggle: some View {
        Toggle(isOn: $isOn) {
            Text(title).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// A button as wide as the inspector.
public struct InspectorButton: View {
    let title: String
    let systemImage: String?
    let role: ButtonRole?
    let action: () -> Void
    @Environment(\.editorSkin) private var skin

    public init(title: String, systemImage: String? = nil, role: ButtonRole? = nil, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.role = role
        self.action = action
    }

    public var body: some View {
        if skin.look == .cutout {
            // lint-rules-ignore: a wide action button; the only ForEach of them is the four fixed export presets
            Button(role: role, action: action) { words }.buttonStyle(EditorKeyStyle(fills: true)).padding(.bottom, 3)
        } else { flat }
    }

    private var words: some View {
        HStack(spacing: 6) {
            if let systemImage { Image(systemName: systemImage) }
            Text(title)
        }
    }

    private var flat: some View {
        // lint-rules-ignore: a wide action button; the only ForEach of them is the four fixed export presets
        Button(role: role, action: action) {
            words
            .font(.system(size: 13, weight: .medium, design: skin.letters))
            .frame(maxWidth: .infinity, minHeight: 30)
            .background(RoundedRectangle(cornerRadius: skin.key.radius, style: .continuous).fill(skin.key.fill))
            .foregroundStyle(role == .destructive ? skin.key.warning : skin.colors.text)
        }
        .buttonStyle(.genHoverPlain())
    }
}

/// A number with its name, its slider and the number itself, which can be typed over. `step` rounds what the hand sets (0: not at
/// all).
public struct InspectorSlider: View {
    let title: String
    let aside: String?
    let number: InspectorRow.Number
    let id: String?
    let spoken: String?
    let help: String?
    let isOff: Bool
    @Environment(\.editorSkin) private var skin

    /// `words` writes the number, "50 %" or "off". `aside` says the same in another unit: "24 px" beside "2.2 %". `spoken` names it
    /// for VoiceOver when the title alone is too short.
    public init(_ title: String, words: @escaping (Double) -> String, value: Double, in range: ClosedRange<Double>, step: Double = 0, aside: String? = nil,
                id: String? = nil, spoken: String? = nil, help: String? = nil, isOff: Bool = false, move: @escaping (Double) -> Void) {
        self.title = title
        self.aside = aside
        number = InspectorRow.Number(value, in: range, step: step, words: words, move: move)
        self.id = id
        self.spoken = spoken
        self.help = help
        self.isOff = isOff
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.inspectorSlider")
        if skin.look == .cutout, title.count <= (aside == nil ? 17 : 12) {
            HStack(spacing: 10) {
                name.frame(minWidth: 86, alignment: .leading)
                helped
                if let aside { other(aside) }
                field
            }
            .frame(minHeight: 29)
        } else {
            // A long name keeps its own line: beside it the slider would have no way left.
            VStack(spacing: skin.look == .cutout ? 0 : 6) {
                HStack(spacing: 8) {
                    if skin.look == .cutout { name } else { InspectorLabel(text: title) }
                    Spacer(minLength: 0)
                    if let aside { other(aside) }
                    field
                }
                helped
            }
        }
    }

    private var name: some View { Text(verbatim: title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(skin.colors.dim).lineLimit(1) }

    private func other(_ aside: String) -> some View {
        Text(verbatim: aside).font(.system(size: 12, design: skin.letters).monospacedDigit()).foregroundStyle(skin.colors.dim).lineLimit(1).fixedSize()
    }

    private var field: some View {
        InspectorNumberField(spoken ?? title, number).fontWeight(.bold).fontDesign(skin.letters).foregroundStyle(skin.colors.text).disabled(isOff)
            .accessibilityIdentifier(id.map { "\($0).number" } ?? "")
    }

    @ViewBuilder private var helped: some View { if let help { slider.instantTooltip(help) } else { slider } }

    private var slider: some View {
        NumberSlider(number: number).disabled(isOff)
            .accessibilityLabel(spoken ?? title)
            .accessibilityValue([number.words(number.value), aside].compactMap { $0 }.joined(separator: ", "))
            .accessibilityIdentifier(id ?? "")
    }

    /// The nearest step inside the range.
    public nonisolated static func fitted(_ value: Double, step: Double, in range: ClosedRange<Double>) -> Double {
        guard step > 0 else { return min(range.upperBound, max(range.lowerBound, value)) }
        // Divided by a whole number where there is one: 3 / 20 is 0.15, and 3 * 0.05 is 0.15000000000000002.
        let parts = (1 / step).rounded()
        let stepped = parts >= 1 && abs(parts * step - 1) < 1e-9 ? (value * parts).rounded() / parts : (value / step).rounded() * step
        return min(range.upperBound, max(range.lowerBound, stepped))
    }
}

/// A control as data: its name, its value now, and what to do with a new one. An inspector is a list of these.
public struct InspectorRow: Identifiable {
    /// A number between two ends, in steps, with the words that say it.
    public struct Number {
        public var value: Double
        public var range: ClosedRange<Double>
        public var step: Double
        /// Where the steps count from: 0, or the lower end for a range like 0.1 to 3 in steps of 0.25.
        public var stepsFrom: Double = 0
        public var words: (Double) -> String
        /// How the words show the value: 100 for a share that reads as per cent. Nobody says it: read from the words.
        public var shownTimes: Double {
            get { saidTimes ?? Self.times(words, in: range) }
            set { saidTimes = newValue }
        }
        private var saidTimes: Double?
        /// It stands in a box of its own, beside others, and has no slider.
        public var isTyped = false
        /// The value moves under the hand; one call for each step.
        public var move: (Double) -> Void
        /// The hand let go, or a key changed it (nil: `move` is enough).
        public var settle: ((Double) -> Void)?

        public init(_ value: Double, in range: ClosedRange<Double>, step: Double, words: @escaping (Double) -> String,
                    move: @escaping (Double) -> Void, settle: ((Double) -> Void)? = nil) {
            self.value = value
            self.range = range
            self.step = step
            self.words = words
            self.move = move
            self.settle = settle
        }

        /// Words that write "60 %" for 0.6 write the upper end a hundred times larger, and "1.5 s" for 1500 a thousand times
        /// smaller. Only a power of ten counts, because words round. A time as "1:05" is no number to compare.
        static func times(_ words: (Double) -> String, in range: ClosedRange<Double>) -> Double {
            let end = abs(range.upperBound) >= abs(range.lowerBound) ? range.upperBound : range.lowerBound, said = words(end)
            guard end != 0, !said.contains(":"), let read = InspectorNumberField.read(said), read != 0 else { return 1 }
            let ratio = abs(read / end), power = pow(10, log10(ratio).rounded())
            return abs(ratio / power - 1) < 0.12 ? power : 1
        }

        public func fitted(_ value: Double) -> Double {
            let stepped = stepsFrom + InspectorSlider.fitted(value - stepsFrom, step: step, in: (range.lowerBound - stepsFrom)...(range.upperBound - stepsFrom))
            return min(range.upperBound, max(range.lowerBound, stepped))
        }
    }

    public struct Choice {
        public struct Option: Identifiable, Equatable, Sendable {
            public let id: String
            public let title: String

            public init(_ id: String, _ title: String) {
                self.id = id
                self.title = title
            }
        }

        public var value: String?
        public var options: [Option]
        public var pick: (String) -> Void

        public init(_ value: String?, _ options: [Option], pick: @escaping (String) -> Void) {
            self.value = value
            self.options = options
            self.pick = pick
        }
    }

    public enum Control {
        case number(Number)
        case toggle(Bool, (Bool) -> Void)
        case choice(Choice)
        /// Words: what they are, each keystroke, and the end of typing.
        case text(String, move: (String) -> Void, settle: (String) -> Void)
        /// A colour as "#FFD60A", the usual ones to click, and what to do with a new one.
        case color(String?, usual: [Choice.Option], move: (String) -> Void, settle: (String) -> Void)
        case button(symbol: String?, role: ButtonRole?, () -> Void)
        case note
        /// Something only this window has.
        case own(AnyView)
    }

    /// Also the accessibility identifier of its control.
    public let id: String
    public var title: String
    public var control: Control
    /// What VoiceOver says when the title alone is too short.
    public var spoken: String?
    public var help: String?
    public var isOff: Bool
    /// The words of a thing that was just made: their field takes the keys at once, all words chosen, and then says so.
    public var wantsKeys: (() -> Void)?

    public init(_ id: String, _ title: String, _ control: Control, spoken: String? = nil, help: String? = nil, isOff: Bool = false,
                wantsKeys: (() -> Void)? = nil) {
        self.id = id
        self.title = title
        self.control = control
        self.spoken = spoken
        self.help = help
        self.isOff = isOff
        self.wantsKeys = wantsKeys
    }
}

/// The rows of an inspector, drawn from data.
public struct InspectorRows: View {
    public enum Labels: Equatable, Sendable {
        /// The name and the value over the control, as in the recording editor.
        case above
        /// The name beside it, this wide.
        case beside(CGFloat)
    }

    let rows: [InspectorRow]
    let labels: Labels

    public init(_ rows: [InspectorRow], labels: Labels = .above) {
        self.rows = rows
        self.labels = labels
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.inspectorRows")
        ForEach(rows) { row in
            // Always live: a row that wakes under the pointer makes its content anew, and a field in it lost the keyboard
            // while somebody typed. An inspector has a few rows and is no dense list.
            InspectorRowView(row: row, labels: labels).disabled(row.isOff).rowLive(true)
        }
    }
}

private struct InspectorRowView: View {
    let row: InspectorRow
    let labels: InspectorRows.Labels
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("kit.inspectorRowView")
        if let help = row.help { laidOut.instantTooltip(help) } else { laidOut }
    }

    @ViewBuilder private var laidOut: some View {
        if case .beside(let width) = labels, hasLabel {
            HStack(alignment: .center, spacing: 10) {
                Text(verbatim: row.title).font(.callout).foregroundStyle(.secondary).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(width: width, alignment: .leading)
                control.frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(minHeight: 24)
        } else {
            if hasLabel, !isTitled {
                HStack(spacing: 8) {
                    InspectorLabel(text: row.title)
                    // Beside the name, so that the slider keeps the whole width.
                    if case .number(let number) = row.control { InspectorNumberField(row.title, number) }
                }
            }
            control
        }
    }

    /// A button and a note are their own words.
    private var hasLabel: Bool {
        switch row.control {
        case .button, .note: false
        default: true
        }
    }

    /// The switch has its title inside when the labels stand above.
    private var isTitled: Bool { if case .toggle = row.control { true } else { false } }

    @ViewBuilder private var control: some View {
        switch row.control {
        case .number(let number):
            HStack(spacing: 8) {
                if !number.isTyped {
                    NumberSlider(number: number)
                        .accessibilityLabel(row.spoken ?? row.title)
                        .accessibilityValue(number.words(number.value))
                        .accessibilityIdentifier(row.id)
                }
                if labels != .above { InspectorNumberField(row.title, number).accessibilityIdentifier(number.isTyped ? row.id : "") }
            }
        case .toggle(let isOn, let set):
            let binding = Binding(get: { isOn }, set: set)
            if labels == .above {
                InspectorSwitch(row.title, isOn: binding).accessibilityIdentifier(row.id)
            } else {
                Toggle(row.title, isOn: binding).toggleStyle(.switch).controlSize(.mini).labelsHidden().accessibilityIdentifier(row.id)
            }
        case .choice(let choice): ChoiceControl(row: row, choice: choice)
        case .text(let value, let move, let settle):
            InspectorTextField(row.title, value: value, move: move, settle: settle).accessibilityIdentifier(row.id)
        case .color(let value, let usual, let move, let settle):
            InspectorColors(value: value, colors: usual, move: move, settle: settle).accessibilityIdentifier(row.id)
        case .button(let symbol, let role, let action):
            InspectorButton(title: row.title, systemImage: symbol, role: role, action: action).accessibilityIdentifier(row.id)
        case .note:
            InspectorNote(row.title).accessibilityIdentifier(row.id)
        case .own(let view): view
        }
    }
}

/// Up to four short options stand side by side; more open as a menu.
private struct ChoiceControl: View {
    let row: InspectorRow
    let choice: InspectorRow.Choice
    @Environment(\.kitLook) private var look

    var body: some View {
        let _ = RenderProbe.hit("kit.choiceControl")
        let picked = Binding(get: { choice.value ?? "" }, set: choice.pick)
        if choice.options.count <= 4, choice.options.reduce(0, { $0 + $1.title.count }) <= 28 {
            GenSegmentedTabs(row.spoken ?? row.title, items: choice.options.map { .init($0.id, $0.title) }, selection: picked,
                             minSegmentWidth: 44, identifier: row.id, fillsWidth: true)
        } else if look == .keys {
            LookMenu(title: row.spoken ?? row.title, options: choice.options.map { .init(id: $0.id, title: $0.title) }, chosen: choice.value, pick: choice.pick).fixedSize()
                .accessibilityIdentifier(row.id)
        } else {
            Picker(row.title, selection: picked) {
                ForEach(choice.options) { Text(verbatim: $0.title).tag($0.id) }
            }
            .labelsHidden()
            .fixedSize()
            .accessibilityIdentifier(row.id)
        }
    }
}

/// The arrow keys of a focused slider have no end of a drag, so each press is a change of its own.
private struct NumberSlider: View {
    let number: InspectorRow.Number
    @State private var isHeld = false

    var body: some View {
        let _ = RenderProbe.hit("kit.numberSlider")
        EditorSlider(value: Binding(get: { number.value }, set: change), in: number.range) { held in
            isHeld = held
            if !held { number.settle?(number.fitted(number.value)) }
        }
        .labelsHidden()
        .environment(\.sliderNumber, .typed)
    }

    private func change(_ next: Double) {
        let next = number.fitted(next)
        guard next != number.value else { return }
        if !isHeld, let settle = number.settle { settle(next) } else { number.move(next) }
    }
}
