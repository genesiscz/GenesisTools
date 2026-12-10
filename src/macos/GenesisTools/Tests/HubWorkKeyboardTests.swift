import AppKit
@testable import GenesisKit
import GenesisKitTestHooks
import GenesisKitTestSupport
import SwiftUI
import XCTest
@testable import GenesisToolsHub

/// A project with a plan tree (an epic with two features) and two spotted bugs. It records every write.
@MainActor
private final class KeyboardWorkSource: WorkSource {
    var performed: [WorkScreenAction] = []
    let titles = ["w_epic0001": "Plan the outline", "w_feat0001": "Show the outline", "w_feat0002": "Keyboard folding",
                  "w_spot0001": "The badge lags a write", "w_spot0002": "The count shows the previous value"]

    func projects() async throws -> [String] { ["App"] }
    func snapshot(project: String) async throws -> WorkSnapshotValue {
        WorkSnapshotValue(project: "App", containers: [], triage: [
            WorkTriageValue(ref: "w_spot0001", group: "spotted", type: "bug", state: "spotted",
                            title: "The badge lags a write", severity: "high"),
            WorkTriageValue(ref: "w_spot0002", group: "spotted", type: "bug", state: "spotted",
                            title: "The count shows the previous value"),
        ])
    }
    func outline(project: String, root: String?) async throws -> WorkOutlineValue {
        WorkOutlineValue(project: "App", nodes: [
            .init(ref: "w_epic0001", type: "epic", title: "Plan the outline", project: "App", children: 2,
                  rollup: .init(total: 2, open: 2)),
            .init(ref: "w_feat0001", state: "active", type: "feature", title: "Show the outline", project: "App",
                  parent: "w_epic0001", key: "w_epic0001>w_feat0001", above: "w_epic0001", via: "parent", depth: 1),
            .init(ref: "w_feat0002", type: "feature", title: "Keyboard folding", project: "App", parent: "w_epic0001",
                  key: "w_epic0001>w_feat0002", above: "w_epic0001", via: "parent", depth: 1),
        ])
    }
    func detail(ref: String) async throws -> WorkItemDetail {
        WorkItemDetail(item: .init(id: ref, title: titles[ref] ?? ref, type: ref.hasPrefix("w_spot") ? "bug" : "feature",
                                   state: ref.hasPrefix("w_spot") ? "spotted" : "open", project: "App"))
    }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        performed.append(action)
        return WorkActionOutcome(ok: true, message: "\(action.done): \(action.ref)")
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }
}

/// The keyboard checks of the Work screen that once needed the key window: a row click gives the list the arrows,
/// Left and Right fold a plan row, a move goes on the window's undo list with a notice and Undo takes it back. The
/// window is a panel that never becomes key, at alpha 0 below the desktop, and the events go to it in process, so a
/// run never takes the user's keyboard or pointer.
@MainActor
final class HubWorkKeyboardTests: XCTestCase {
    private func open(_ source: KeyboardWorkSource) async throws -> (WorkScreenModel, QuietWindow) {
        HubDefaults.isolate()
        let suite = "HubWorkKeyboardTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let outline = WorkOutlinePreferences(store: defaults)
        outline.openLevels = 0
        let screen = WorkScreenModel(source: source, outlinePreferences: outline)
        screen.project = "App"
        screen.activate()
        let deadline = Date().addingTimeInterval(10)
        while (screen.results?.outline.count ?? 0) < 3 && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(screen.results?.outline.count, 3, screen.failure ?? "the plan tree did not load")
        let preferences = HubPreferences(defaults: defaults, broadcasts: false, observeExternalChanges: false)
        let size = NSSize(width: 1200, height: 700)
        let window = QuietWindow(AnyView(WorkMain(screen: screen, preferences: preferences)
            .frame(width: size.width, height: size.height).environment(\.colorScheme, .dark)), size: size)
        window.claimKey()
        await window.settle(0.8)
        return (screen, window)
    }

    /// The middle of row `ref` in the window: the marker behind the selected row, read after a routed selection.
    private func center(of ref: String, _ screen: WorkScreenModel, _ window: QuietWindow) async throws -> NSPoint {
        screen.select(ref)
        await window.settle(0.4)
        let frame = try XCTUnwrap(window.viewFrame(named: "MarkerView"), "no single marker behind \(ref)")
        screen.closeItem()
        await window.settle(0.3)
        return NSPoint(x: frame.minX + 80, y: frame.midY)
    }

    private func settle(_ window: QuietWindow, timeout: TimeInterval = 3, _ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() && Date() < deadline { await window.settle(0.02) }
    }

    func testARowClickGivesTheListTheArrowKeysAndLeftAndRightFoldAPlanRow() async throws {
        let source = KeyboardWorkSource()
        let (screen, window) = try await open(source)
        defer { window.close(); screen.deactivate() }
        let refs = screen.visibleRefs
        print("WORKKEYS refs=\(refs) elements=\(window.elements().count) axChildren=\((window.window.contentView?.accessibilityChildren() ?? []).map { String(describing: Swift.type(of: $0)) })")
        XCTAssertTrue(refs.contains("w_feat0001") && refs.contains("w_spot0001"), "\(refs)")
        let spot = try await center(of: "w_spot0001", screen, window)
        let epic = try await center(of: "w_epic0001", screen, window)
        let feature = try await center(of: "w_feat0001", screen, window)
        let refusedBefore = GenesisKitTestHooksRefusedFocus()

        window.press(.down)
        await window.settle(0.2)
        XCTAssertNil(screen.itemRef, "before a click, the arrows are not the list's")

        await window.click(at: spot)
        await settle(window) { screen.itemRef == "w_spot0001" }
        XCTAssertEqual(screen.itemRef, "w_spot0001", "the click selects its row")
        print("WORKKEYS afterClick chain=\(window.responderChain) refused=\(GenesisKitTestHooksRefusedFocus() - refusedBefore) active=\(NSApp.isActive)")
        let index = try XCTUnwrap(refs.firstIndex(of: "w_spot0001"))
        let next = index + 1 < refs.count ? refs[index + 1] : refs[index - 1]
        window.press(index + 1 < refs.count ? .down : .up)
        await settle(window) { screen.itemRef == next }
        XCTAssertEqual(screen.itemRef, next, "an arrow moves the selection after a click")

        await window.click(at: epic)
        await settle(window) { screen.itemRef == "w_epic0001" }
        XCTAssertEqual(screen.itemRef, "w_epic0001")
        window.press(.left)
        await settle(window) { !screen.visibleRefs.contains("w_feat0001") }
        XCTAssertFalse(screen.visibleRefs.contains("w_feat0001"), "Left closes the selected plan row")
        window.press(.right)
        await settle(window) { screen.visibleRefs.contains("w_feat0001") }
        XCTAssertTrue(screen.visibleRefs.contains("w_feat0001"), "Right opens it again")

        // The click's own ⌘ adds a row to the selection (NSApp.currentEvent, not the keyboard's state now).
        await window.click(at: feature, modifiers: .command)
        await settle(window) { screen.isMultiSelection }
        XCTAssertEqual(screen.selectedRefs.sorted(), ["w_epic0001", "w_feat0001"])
        window.press(.escape)
        await settle(window) { !screen.isMultiSelection }
        XCTAssertFalse(screen.isMultiSelection, "Esc goes back to one row")
        XCTAssertFalse(NSApp.isActive, "the run never activates the test app")
    }

    func testAMoveGoesOnTheWindowsUndoListWithANoticeAndUndoTakesItBack() async throws {
        let source = KeyboardWorkSource()
        let (screen, window) = try await open(source)
        defer { window.close(); screen.deactivate() }
        let manager = try XCTUnwrap(window.window.undoManager)
        XCTAssertTrue(screen.undoManager === manager, "the Work screen files its moves on its own window's undo list")
        let moved = await screen.write(.move(ref: "w_feat0002", parent: .under("w_feat0001")))
        XCTAssertTrue(moved)
        XCTAssertEqual(manager.undoActionName, "Move “Keyboard folding”")
        let notice = try XCTUnwrap(screen.noticeStack.notices.last, "a move shows a notice")
        XCTAssertTrue(notice.actions.contains { $0.label == "Undo" }, "the notice offers Undo")
        // ⌘Z is Edit > Undo, whose action `undo:` travels the responder chain of the key window: in the app, this one.
        print("WORKKEYS undo chain=\(window.responderChain)")
        XCTAssertTrue(window.send(Selector(("undo:"))), "undo: reaches the window's undo list")
        await settle(window) { source.performed.count == 2 }
        XCTAssertEqual(source.performed.last, .move(ref: "w_feat0002", parent: .under("w_epic0001"), after: "w_feat0001"),
                       "Undo puts it back below its parent, after the sibling it followed")
        await settle(window) { manager.canRedo }
        XCTAssertEqual(manager.redoActionName, "Move “Keyboard folding”")
    }
}
