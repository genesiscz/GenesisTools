import AppKit
import GenesisKit
import SwiftUI
import XCTest
@testable import GenesisToolsHub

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

    private static func png(_ view: NSView, to path: String) throws {
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        let data = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
        try data.write(to: URL(fileURLWithPath: path))
    }
}
