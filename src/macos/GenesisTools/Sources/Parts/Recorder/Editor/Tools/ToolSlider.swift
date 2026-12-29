import SwiftUI

/// One number on a page: its name, a slider, and the number itself, which can be typed over. A drag is one step of Undo,
/// because the editor joins the steps of a hand.
struct ToolSlider: View {
    let title: String
    let number: InspectorRow.Number
    let id: String
    var spoken: String?
    var help: String?

    /// `snap`: a value that the hand finds again without aiming, as 0 dB.
    init(_ title: String, _ value: Double, in range: ClosedRange<Double>, step: Double, id: String, spoken: String? = nil, help: String? = nil,
         shownTimes: Double = 1, words: @escaping (Double) -> String, move: @escaping (Double) -> Void) {
        self.title = title
        var number = InspectorRow.Number(value, in: range, step: step, words: words, move: move)
        number.shownTimes = shownTimes
        number.stepsFrom = range.lowerBound > 0 ? 0 : range.lowerBound
        self.number = number
        self.id = id
        self.spoken = spoken
        self.help = help
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.toolSlider")
        if let help { line.instantTooltip(help) } else { line }
    }

    private var line: some View {
        HStack(spacing: 10) {
            Text(verbatim: title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(RecorderPalette.dim).lineLimit(1).minimumScaleFactor(0.85)
                .frame(width: 92, alignment: .leading)
            EditorSlider(value: Binding(get: { number.value }, set: { value in
                let next = number.fitted(value)
                if next != number.value { number.move(next) }
            }), in: number.range)
                .environment(\.sliderNumber, .typed)
                .accessibilityLabel(spoken ?? title)
                .accessibilityValue(number.words(number.value))
                .accessibilityIdentifier(id)
            InspectorNumberField(spoken ?? title, number).fontWeight(.bold).fontDesign(.rounded).foregroundStyle(RecorderPalette.text)
                .accessibilityIdentifier("\(id).number")
        }
        .frame(minHeight: 29)
    }
}

/// A row of choices with its name, and in the page of a small window only the choices: half a name says less than none.
struct FittedLine<Controls: View>: View {
    let title: String
    @ViewBuilder let controls: Controls

    init(_ title: String, @ViewBuilder controls: () -> Controls) {
        self.title = title
        self.controls = controls()
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.fittedLine")
        ViewThatFits(in: .horizontal) {
            ToolLine(title) { controls }
            controls.frame(maxWidth: .infinity, minHeight: 29, alignment: .trailing)
        }
    }
}

/// Numbers in boxes, three in a row, and two in the page of a small window: a third one there has no room for its name.
struct FittedNumbers: View {
    let rows: [InspectorRow]
    @State private var isNarrow = false

    init(_ rows: [InspectorRow]) { self.rows = rows }

    var body: some View {
        let _ = RenderProbe.hit("recorder.fittedNumbers")
        ToolNumbers(rows, columns: isNarrow ? 2 : 3).onGeometryChange(for: Bool.self) { $0.size.width < 320 } action: { isNarrow = $0 }
    }
}

/// The words of a number: "380 ms", "7 %", "1.2×", "−12 dB". A minus is a minus and no hyphen.
enum NumberWords {
    static func ms(_ value: Double) -> String { "\(whole(value)) ms" }
    static func percent(_ value: Double) -> String { "\(whole(value * 100)) %" }
    /// Per cent to a tenth, for sizes and places: "2.2 %".
    static func share(_ value: Double) -> String { "\(plain(value * 100, 1)) %" }
    static func times(_ value: Double) -> String { "\(plain(value, 2))×" }
    static func degrees(_ value: Double) -> String { "\(whole(value))°" }
    static func seconds(_ value: Double) -> String { "\(plain(value, 2)) s" }

    static func whole(_ value: Double) -> String { minus(String(Int(value.rounded()))) }

    /// At most so many digits after the point, and none that says nothing: "1.5", "2".
    static func plain(_ value: Double, _ digits: Int) -> String {
        var words = String(format: "%.\(digits)f", locale: Locale(identifier: "en_US_POSIX"), value)
        while words.contains("."), words.hasSuffix("0") || words.hasSuffix(".") { words.removeLast() }
        return minus(words == "-0" ? "0" : words)
    }

    private static func minus(_ words: String) -> String { words.replacingOccurrences(of: "-", with: "\u{2212}") }
}
