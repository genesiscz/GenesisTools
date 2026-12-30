import SwiftUI
import XCTest
@testable import GenesisKitEditing

/// The tools of an editor: one table with one order, and a window whose picture stands still.
@MainActor
final class EditingToolTests: XCTestCase {
    private final class Clock: TimelineClock { var outUs: Int64 = 0 }

    private func tool(_ id: EditorToolID, owns: Set<String> = [], isShown: Bool = true) -> EditorTool {
        EditorTool(id, owns: owns, isShown: { _ in isShown }) { _ in AnyView(EmptyView()) }
    }

    private func context() -> ToolContext { ToolContext(editPath: "/tmp/alice/edit.json", clock: Clock(), choose: { _ in }, open: { _ in }) }

    func testTheToolsOfTwoPartsStandInOneOrder() {
        let shared = [tool(.export), tool(.sound), tool(.zoom, owns: ["zoom"]), tool(.cut), tool(.text, owns: ["text"]), tool(.find, isShown: false)]
        let clips = [tool(.check), tool(.layout, owns: ["scene"])]
        let table = ToolTable([shared, clips])
        XCTAssertEqual(table.problems, [])
        XCTAssertEqual(table.shown(context()).map(\.id), [.cut, .layout, .zoom, .text, .sound, .check], "Export has its key in the head, and Find has nothing to find")
        XCTAssertEqual(table.tool(owning: "scene")?.id, .layout)
        XCTAssertNil(table.tool(owning: "marker"))
        XCTAssertNotNil(table[.export])
        XCTAssertEqual(ToolRail.tools(table, open: .find, context: context()).map(\.id), [.cut, .layout, .zoom, .text, .sound, .find, .check], "the open tool has its sign")
    }

    func testATableSaysWhatIsWrongWithIt() {
        let table = ToolTable([[tool(.text, owns: ["text"]), tool(.notes, owns: ["text"])], [tool(.text), tool(EditorToolID("someday"))]])
        XCTAssertEqual(table.problems, ["text and notes both own text", "two tools have the id text", "someday has no name in ToolNames"])
        XCTAssertEqual(table.tools.map(\.id.rawValue), ["text", "notes", "someday"], "the first tool of an id counts")
    }

    func testEveryNameStandsOnce() {
        XCTAssertEqual(Set(ToolNames.table.map(\.id)).count, ToolNames.table.count)
        XCTAssertEqual(Set(ToolNames.table.map(\.word)).count, ToolNames.table.count)
        for name in ToolNames.table {
            XCTAssertNotNil(NSImage(systemSymbolName: name.symbol, accessibilityDescription: nil), "\(name.symbol) is no symbol")
            XCTAssertLessThanOrEqual(name.word.count, 11)
        }
        let groups = ToolNames.table.map(\.group.rawValue)
        XCTAssertEqual(groups, groups.sorted(), "a group stands in one piece")
    }

    func testAnUprightPictureHasADeskAndAWideOneHasNot() throws {
        let upright = ToolLayout(size: CGSize(width: 1500, height: 940), shape: 9.0 / 16, timeline: 260)
        XCTAssertEqual(upright.column, 480)
        XCTAssertEqual(upright.stage.height, 608)
        XCTAssertEqual(upright.stage.maxX, 1482)
        let desk = try XCTUnwrap(upright.desk)
        XCTAssertGreaterThan(desk.width, 600)
        XCTAssertLessThan(desk.maxX, upright.stage.minX)
        let wide = ToolLayout(size: CGSize(width: 1500, height: 940), shape: 16.0 / 9, timeline: 260)
        XCTAssertNil(wide.desk)
        XCTAssertGreaterThan(wide.stage.width, 980)
        XCTAssertGreaterThanOrEqual(wide.stage.minY, wide.head.maxY)
        XCTAssertNotNil(ToolLayout(size: CGSize(width: 1100, height: 720), shape: 9.0 / 16, timeline: 219).desk, "the small window of the drawing keeps its desk")
        for shape in [9.0 / 16, 1, 4.0 / 3, 16.0 / 9, 21.0 / 9] {
            for size in [CGSize(width: 980, height: 640), CGSize(width: 1100, height: 720), CGSize(width: 1440, height: 900), CGSize(width: 2560, height: 1400)] {
                let place = ToolLayout(size: size, shape: shape, timeline: size.height * 0.4)
                XCTAssertTrue(place.room.contains(place.stage), "\(shape) in \(size): \(place.stage) leaves \(place.room)")
                XCTAssertFalse(place.stage.intersects(place.head), "\(shape) in \(size): the head stands on the picture")
                XCTAssertEqual(place.stage.width / place.stage.height, shape, accuracy: 0.03)
                XCTAssertEqual(place.timeline.maxY, size.height)
                XCTAssertEqual(place.keys.maxY, place.timeline.minY)
            }
        }
    }

    /// A row rests until a hover event reaches it. A list that came under a still pointer sends none, and the press must act all the same.
    func testOnePressChoosesARowThatRests() throws {
        let refs = ["one", "two", "three"].map { ItemRef(kind: "join", id: $0) }
        var chosen: [ItemRef?] = []
        let context = ToolContext(editPath: "/tmp/alice/edit.json", clock: Clock(), choose: { chosen.append($0) }, open: { _ in })
        let list = ToolItems(.cut, title: "All 3 joins", items: refs.map { ToolItem($0, title: $0.id, time: "0:12", note: nil) }, context: context)
        let host = NSHostingView(rootView: list.frame(width: 300, height: 200, alignment: .top))
        // No title bar: a window that has one and is not the key window keeps the first press for itself.
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 200), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.level = NSWindow.Level(rawValue: -1000)
        window.contentView = host
        window.orderFrontRegardless()
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        for y in stride(from: CGFloat(195), to: 0, by: -10) {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: 150, y: y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                                  windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        XCTAssertEqual(Set(chosen), Set(refs.map(Optional.some)), "every row takes a press")
    }

    func testTheSignsStandCloserInALowWindow() {
        XCTAssertEqual(ToolGroups.pitch(room: 800, tools: 14, groups: 5, between: 41...66), 54)
        XCTAssertEqual(ToolGroups.pitch(room: 400, tools: 14, groups: 5, between: 41...66), 41, "closer is not readable, so it scrolls")
        XCTAssertEqual(ToolGroups.pitch(room: 2000, tools: 3, groups: 1, between: 41...66), 66)
    }

    func testEveryToolOfTheClipEditorIsOnTheRailOfALowWindow() {
        // The rail of a window that is 720 high has about 610 for its 15 tools.
        let low = ToolGroups.row(room: 610, tools: 15, groups: 6), usual = ToolGroups.row(room: 800, tools: 15, groups: 6)
        XCTAssertLessThanOrEqual(low.pitch * 15 + low.gap * 5, 610)
        XCTAssertLessThan(low.gap, usual.gap)
        XCTAssertGreaterThanOrEqual(usual.pitch, 41, "nothing moves closer while there is room")
        XCTAssertGreaterThanOrEqual(ToolGroups.row(room: 300, tools: 15, groups: 6).pitch, 34, "closer is not readable, so it scrolls")
    }
}
