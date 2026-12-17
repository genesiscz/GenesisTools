import AppKit
@testable import GenesisKit
import GenesisKitTestSupport
import SwiftUI
import XCTest
@testable import GenesisToolsHub

/// A store of one project that records every write; the create sheet tests below never send one.
@MainActor
private final class CreateDraftSource: WorkSource {
    var performed: [WorkScreenAction] = []

    func projects() async throws -> [String] { ["App"] }
    func snapshot(project: String) async throws -> WorkSnapshotValue {
        WorkSnapshotValue(project: project, containers: [], triage: [])
    }
    func detail(ref: String) async throws -> WorkItemDetail { throw WorkSourceError("No fixture item \(ref)") }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        performed.append(action)
        return WorkActionOutcome(ok: true, message: action.done)
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }
}

/// The create sheet against a real store, run by hand: `WORK_CREATE_LIVE=1` with `GENESIS_TOOLS_HOME` on a sandbox
/// home and `GENESIS_TOOLS_BIN` on the checkout's `tools`. Return in the sheet (a key equivalent sent to a window that
/// is never shown or activated) adds an item with two tags; the test prints its ref for `tools work show` with the same
/// home. `WORK_CREATE_SNAPSHOT=<png>` also draws the sheet into a file.
@MainActor
final class HubWorkCreateTests: XCTestCase {
    func testReturnInTheCreateSheetAddsAnItemWithTwoTagsToTheStore() async throws {
        let env = ProcessInfo.processInfo.environment
        guard env["WORK_CREATE_LIVE"] == "1" else { throw XCTSkip("WORK_CREATE_LIVE=1 runs it against GENESIS_TOOLS_HOME") }
        let home = try XCTUnwrap(env[GenesisToolsHome.variable], "a sandbox home: this test writes to its store")
        guard GenesisToolsHome.path("work/work.db").hasPrefix(home) else {
            throw XCTSkip("The store is not under the sandbox home \(home)")
        }
        HubDefaults.isolate()
        let project = env["WORK_CREATE_PROJECT"] ?? "atlas-api"
        let screen = WorkScreenModel(source: LiveWorkSource())
        screen.project = project
        screen.activate()
        defer { screen.deactivate() }
        var deadline = Date().addingTimeInterval(60)
        while screen.snapshot == nil && screen.failure == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertNotNil(screen.snapshot, screen.failure ?? "no snapshot of \(project)")

        let title = "Added from the create sheet \(UUID().uuidString.prefix(6))"
        let item = WorkNewItem(type: "bug", title: title, project: project, severity: "medium",
                               tags: ["sheet-probe", "two-tags"], estimate: 2, body: "Made by HubWorkCreateTests.")
        var closed = false
        let size = NSSize(width: 480, height: 760)
        let rig = ScrollRig(AnyView(WorkCreateSheet(model: screen, item: item) { closed = true }
            .frame(width: size.width, height: size.height).background(Color(nsColor: .windowBackgroundColor))
            .environment(\.colorScheme, .dark)), size: size)
        defer { rig.close() }
        rig.settle(1)
        if let path = env["WORK_CREATE_SNAPSHOT"], let view = rig.window.contentView { try Self.png(view, to: path) }
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                                                   timestamp: ProcessInfo.processInfo.systemUptime,
                                                   windowNumber: rig.window.windowNumber, context: nil, characters: "\r",
                                                   charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        XCTAssertTrue(rig.window.performKeyEquivalent(with: event), "Return is the sheet's default action")
        deadline = Date().addingTimeInterval(90)
        while !closed && Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertTrue(closed, "the sheet closes when the store took the item: \(screen.lastOutcome?.message ?? "no answer")")
        let ref = try XCTUnwrap(screen.itemRef, "the new item opens")
        deadline = Date().addingTimeInterval(60)
        while screen.itemDetail?.item.id != ref && Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertEqual(screen.itemDetail?.item.title, title)
        XCTAssertEqual(Set(screen.itemDetail?.item.tags ?? []), ["sheet-probe", "two-tags"])
        print("WORKCREATE ref=\(ref) project=\(project) title=\(title)")

        do {
            let tags = try await screen.tagOptions("", project: project)
            print("WORKCREATE tags=\(tags.count) first=\(tags.first?.name ?? "-")")
        } catch { print("WORKCREATE tags failed: \(error)") }
        // The tag picker over the same store, drawn once its registry read is in.
        if let path = env["WORK_CREATE_SNAPSHOT"] {
            let picker = ScrollRig(AnyView(WorkTagPicker(tags: ["two-tags"], options: { try await screen.tagOptions($0, project: project) },
                                                         change: { _ in })
                .background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark)),
                                   size: NSSize(width: 300, height: 420))
            defer { picker.close() }
            picker.settle(0.3)
            try await Task.sleep(for: .seconds(4))
            picker.settle(0.5)
            if let view = picker.window.contentView { try Self.png(view, to: path.replacingOccurrences(of: ".png", with: "-tags.png")) }
        }
    }

    /// The sheet as the hub opens it (`WorkCreateSheet(model:item:close:)`, HubWork.swift): typed words wait in the
    /// screen's drafts store when Esc closes it, a new sheet of the same screen opens with them and its "Not created
    /// yet" line, and Cancel throws them away. The source is never asked to write.
    func testTheHubsCreateSheetKeepsTypedWordsForTheNextOpeningAndCancelThrowsThemAway() async throws {
        let source = CreateDraftSource()
        let screen = WorkScreenModel(source: source)
        let store = WorkItemInspectorDrafts.store(for: screen)
        XCTAssertTrue(store === WorkItemInspectorDrafts.store(for: screen), "one drafts store for each screen")
        var closed = 0
        let size = NSSize(width: 480, height: 720)
        let first = QuietWindow(AnyView(WorkCreateSheet(model: screen, item: WorkNewItem(project: "App")) { closed += 1 }
            .environment(\.colorScheme, .dark)), size: size)
        first.claimKey()
        await first.settle(0.5)
        XCTAssertNotNil(first.editingText, "the title takes the keys when the sheet opens")
        first.type("Keep the typed title")
        await first.settle(0.2)
        first.press(.escape)
        await first.settle(0.2)
        first.close()
        XCTAssertEqual(closed, 1, "Esc closes the sheet")
        XCTAssertEqual(store.createDraft?.item.title, "Keep the typed title", "Esc keeps the typed words")

        FrameProbe.reset()
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false; FrameProbe.reset() }
        let again = QuietWindow(AnyView(WorkCreateSheet(model: screen, item: WorkNewItem(project: "App")) { closed += 1 }
            .environment(\.colorScheme, .dark)), size: size)
        defer { again.close() }
        again.claimKey()
        await again.settle(0.5)
        XCTAssertEqual(again.editingText?.string, "Keep the typed title", "the next opening shows the kept title")
        if let path = ProcessInfo.processInfo.environment["WORK_CREATE_SNAPSHOT"], let view = again.window.contentView {
            try Self.png(view, to: path.replacingOccurrences(of: ".png", with: "-kept.png"))
        }
        let cancel = try XCTUnwrap(FrameProbe.frames["work.create.cancel"], "the Cancel button")
        await again.click(at: NSPoint(x: cancel.midX, y: size.height - cancel.midY))
        await again.settle(0.2)
        XCTAssertEqual(closed, 2, "Cancel closes the sheet")
        XCTAssertNil(store.createDraft, "Cancel throws the typed words away")
        XCTAssertTrue(source.performed.isEmpty, "no write reached the store")
    }

    private static func png(_ view: NSView, to path: String) throws {
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        let data = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
        try data.write(to: URL(fileURLWithPath: path))
    }
}
