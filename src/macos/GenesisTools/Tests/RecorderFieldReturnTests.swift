import AppKit
import SwiftUI
import XCTest
@testable import GenesisKitEditing

/// Return in a field of the shared editor writes once and gives the keys back: the next plain letter is a key of the
/// window and no text of the field.
@MainActor
final class InspectorFieldReturnTests: XCTestCase {
    @MainActor
    private final class Box: ObservableObject {
        @Published var seconds = 12.0
        @Published var words = "one"
        var numbers: [Double] = []
        var texts: [String] = []
    }

    private struct Fields: View {
        @ObservedObject var box: Box
        let isNumber: Bool

        var body: some View {
            if isNumber {
                InspectorNumberField("From", InspectorRow.Number(box.seconds, in: 0...60, step: 0.1, words: { String(format: "%.1f s", $0) }, move: { _ in }, settle: {
                    box.numbers.append($0)
                    box.seconds = $0
                }))
            } else {
                InspectorTextField("Words", value: box.words, move: { _ in }, settle: {
                    box.texts.append($0)
                    box.words = $0
                })
            }
        }
    }

    /// The window never shows and never takes the keys of the Mac; the field gets its text from its own editor.
    private func typed(_ text: String, isNumber: Bool) throws -> (Box, NSWindow) {
        _ = NSApplication.shared
        let box = Box()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 120), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.level = NSWindow.Level(rawValue: -1000)
        window.contentView = NSHostingView(rootView: Fields(box: box, isNumber: isNumber).frame(width: 300, height: 120))
        window.orderFrontRegardless()
        pump()
        let field = try XCTUnwrap(window.contentView.flatMap(Self.field), "the field is in the window")
        XCTAssertTrue(window.makeFirstResponder(field))
        pump()
        let editor = try XCTUnwrap(window.firstResponder as? NSTextView, "the field types")
        editor.selectAll(nil)
        editor.insertText(text, replacementRange: editor.selectedRange())
        pump()
        editor.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        pump()
        return (box, window)
    }

    private static func field(in view: NSView) -> NSTextField? {
        (view as? NSTextField) ?? view.subviews.lazy.compactMap(field).first
    }

    private func pump() { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }

    func testReturnInANumberWritesOnceAndGivesTheKeysBack() throws {
        let (box, window) = try typed("13.5", isNumber: true)
        defer { window.close() }
        XCTAssertEqual(box.numbers, [13.5])
        XCTAssertFalse(window.firstResponder is NSText, "the next letter is a key of the window")
    }

    func testReturnInWordsWritesOnceAndGivesTheKeysBack() throws {
        let (box, window) = try typed("two", isNumber: false)
        defer { window.close() }
        XCTAssertEqual(box.texts, ["two"])
        XCTAssertFalse(window.firstResponder is NSText, "the next letter is a key of the window")
    }
}
