import AppKit
import GenesisKit
import GenesisKitEditing
import SwiftUI
import XCTest

/// Words in the editing blocks: the field that keeps what is typed, the chips to pick, and the steps of a slider.
final class EditingTextTests: XCTestCase {
    func testADraftStaysOnlyWhileItIsTheStoredWordsUpToTheTrim() {
        XCTAssertEqual(FieldDraft.shown(draft: "Hello ", stored: "Hello"), "Hello ")
        XCTAssertEqual(FieldDraft.shown(draft: "Hello", stored: "Goodbye"), "Goodbye", "an undo shows")
        XCTAssertEqual(FieldDraft.shown(draft: nil, stored: "Hello"), "Hello")
    }

    private final class Typed: ObservableObject {
        @Published var words = "first"
    }

    private struct Field: View {
        @ObservedObject var typed: Typed
        let axis: Axis

        var body: some View { TextField("", text: $typed.words, axis: axis).frame(width: 200) }
    }

    @MainActor func testWhatIsTakenBackInAFieldIsTakenBackInItsValueToo() throws {
        FieldUndo.install()
        func fields(in view: NSView) -> [NSTextField] { view.subviews.flatMap { [$0 as? NSTextField].compactMap { $0 } + fields(in: $0) } }
        func turn() { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }

        for axis in [Axis.horizontal, .vertical] {
            let typed = Typed()
            let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 300, height: 100), styleMask: .titled, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            defer { window.close() }
            let content = NSHostingView(rootView: Field(typed: typed, axis: axis))
            window.contentView = content
            window.orderBack(nil)
            turn()
            XCTAssertTrue(window.makeFirstResponder(try XCTUnwrap(fields(in: content).first)))
            let editor = try XCTUnwrap(window.firstResponder as? NSTextView)
            editor.selectAll(nil)
            editor.insertText("second", replacementRange: editor.selectedRange())
            turn()
            XCTAssertEqual(typed.words, "second")
            editor.undoManager?.undo()
            turn()
            XCTAssertEqual(editor.string, "first")
            XCTAssertEqual(typed.words, "first", "SwiftUI alone keeps the second words")
            editor.undoManager?.redo()
            turn()
            XCTAssertEqual(typed.words, "second")
        }
    }

    func testAShiftClickPicksEveryWordFromTheFirstClickAndASecondClickLetsGo() {
        let first = WordChips.picking(4, extending: false, picked: nil, anchor: nil)
        XCTAssertEqual(first.picked, 4...4)
        let back = WordChips.picking(2, extending: true, picked: first.picked, anchor: first.anchor)
        XCTAssertEqual(back.picked, 2...4)
        let on = WordChips.picking(6, extending: true, picked: back.picked, anchor: back.anchor)
        XCTAssertEqual(on.picked, 4...6, "it counts from the word clicked first")
        XCTAssertNil(WordChips.picking(4, extending: false, picked: 4...4, anchor: 4).picked)
        XCTAssertEqual(WordChips.picking(1, extending: true, picked: nil, anchor: nil).picked, 1...1, "without a first word it is a click")
    }

    func testASliderKeepsWholeStepsInsideItsRange() {
        XCTAssertEqual(InspectorSlider.fitted(0.1512, step: 1.0 / 20, in: 0...1), 0.15, "no 0.15000000000000002 in a saved edit")
        XCTAssertEqual(InspectorSlider.fitted(312, step: 50, in: 0...1500), 300)
        XCTAssertEqual(InspectorSlider.fitted(9, step: 1, in: 0...4), 4)
        XCTAssertEqual(InspectorSlider.fitted(0.3333, step: 0, in: 0...1), 0.3333, "no step, no rounding")
        var number = InspectorRow.Number(1, in: 0.1...3, step: 0.25, words: { "\($0)" }, move: { _ in })
        XCTAssertEqual(number.fitted(0.62), 0.5)
        number.stepsFrom = 0.1
        XCTAssertEqual(number.fitted(0.62), 0.6, accuracy: 1e-9, "the steps count from the lower end")
        XCTAssertEqual(number.fitted(9), 3)
    }

    func testWordsAreKeptOnceAlsoWhenEachKeystrokeComesBackAsTheValue() {
        var words = TypedWords()
        words.arrived("old", isTyping: false)
        for next in ["old w", "old wo", "old words"] {
            words.typed(next)
            words.arrived(next, isTyping: true)
        }
        XCTAssertEqual(words.rested(), "old words", "the value is the same by now, and the words are not kept yet")
        XCTAssertNil(words.rested(), "a pause and then the end of typing keep them once")
        words.typed("old")
        XCTAssertEqual(words.rested(), "old", "back to the first words is a change too")
        words.typed("late")
        words.arrived("late", isTyping: false)
        XCTAssertEqual(words.rested(), "late", "the last keystroke came back as the field was left")
        words.arrived("undone", isTyping: false)
        XCTAssertEqual(words.text, "undone")
        XCTAssertNil(words.rested())
    }

    /// Reads the liveness that a row gives to what stands in it.
    private struct Probe: View {
        let seen: (Bool) -> Void
        @Environment(\.rowLive) private var isLive

        var body: some View { Color.clear.frame(width: 10, height: 10).onAppear { seen(isLive) } }
    }

    /// A row that rests and wakes under the pointer makes its content anew, and a field in it loses the keyboard while
    /// somebody types. No pointer is over this window, so a row that could rest would rest.
    @MainActor
    func testTheRowsOfAnInspectorNeverRest() {
        var seen: [Bool] = []
        let row = InspectorRow("own", "Own", .own(AnyView(Probe { seen.append($0) })), help: "What it does")
        for labels in [InspectorRows.Labels.above, .beside(104)] {
            let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 300, height: 100), styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.alphaValue = 0
            window.contentView = NSHostingView(rootView: VStack { InspectorRows([row], labels: labels) })
            window.orderBack(nil)
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
            window.close()
        }
        XCTAssertEqual(seen, [true, true])
    }

    func testATypedNumberTakesACommaAndIgnoresItsUnit() {
        XCTAssertEqual(InspectorNumberField.read("1,5 s"), 1.5)
        XCTAssertEqual(InspectorNumberField.read("-60 %"), -60)
        XCTAssertEqual(InspectorNumberField.read("−100 %"), -100, "the minus that the words of a control write")
        XCTAssertNil(InspectorNumberField.read("auto"))
        XCTAssertEqual(InspectorNumberField.read("2.5×"), 2.5)
        XCTAssertNil(InspectorNumberField.read("1:30"), "two numbers are not one")
        XCTAssertNil(InspectorNumberField.read("12 34"))
    }

    func testAColourGoesBothWays() {
        XCTAssertEqual(HexColor.hex(HexColor.color("#FFD60A")), "#FFD60A")
        XCTAssertEqual(HexColor.hex(HexColor.color("nothing")), "#FFFFFF")
    }
}
