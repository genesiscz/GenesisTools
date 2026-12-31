import AppKit
import GenesisKitTestSupport
import ImageIO
import SwiftUI
import Vision
import GenesisKitTestHooks
import XCTest
@testable import GenesisKit

@MainActor
private final class NotifyFixtureSource: WorkSource {
    struct Call: Equatable { let scope: WorkNotifyScope; let type: String; let action: String; let level: String? }
    var rows = WorkNotifyPictureFixture.rows
    var calls: [Call] = []
    var restores: [[WorkNotifyChange]] = []
    var refuse = false
    var anotherWriter = false
    var hold = false
    var held: CheckedContinuation<Void, Never>?
    var machineValue = WorkNotifyPictureFixture.machine
    var machineWrites: [WorkMachineChange] = []
    var refuseMachine = false
    func machine() async throws -> WorkMachineSettings { machineValue }
    func setMachine(_ setting: WorkMachineSetting, to value: WorkMachineValue) async throws -> WorkMachineChange {
        if refuseMachine { throw WorkSourceError("The value is outside the bounds") }
        let change = WorkMachineChange(setting: setting, from: machineValue.value(setting), to: value)
        machineWrites.append(change)
        machineValue = machineValue.setting(setting, to: value)
        return change
    }
    var installs = 0
    var refuseInstall = false
    var holdInstall = false
    var heldInstall: CheckedContinuation<Void, Never>?
    func installTriggers() async throws -> WorkTriggersInstalled {
        installs += 1
        if holdInstall { await withCheckedContinuation { heldInstall = $0 }; heldInstall = nil }
        if refuseInstall { throw WorkSourceError("The daemon config could not be written: EACCES") }
        machineValue.scheduled = true
        return WorkTriggersInstalled(task: "work-triggers", every: "every 5 minutes")
    }
    var uninstalls = 0
    var refuseUninstall = false
    var holdUninstall = false
    var heldUninstall: CheckedContinuation<Void, Never>?
    func uninstallTriggers() async throws -> WorkTriggersUninstalled {
        uninstalls += 1
        if holdUninstall { await withCheckedContinuation { heldUninstall = $0 }; heldUninstall = nil }
        if refuseUninstall { throw WorkSourceError("The daemon config could not be written: EACCES") }
        let removed = machineValue.scheduled == true
        machineValue.scheduled = false
        return WorkTriggersUninstalled(task: "work-triggers", installed: false, removed: removed)
    }
    func projects() async throws -> [String] { ["Orchard"] }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }
    func snapshot(project: String) async throws -> WorkSnapshotValue { .init(project: project, containers: [], triage: []) }
    func detail(ref: String) async throws -> WorkItemDetail { throw WorkSourceError("Unknown fixture") }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome { throw WorkSourceError("Unsupported") }
    func notify(project: String) async throws -> [WorkNotifyRow] {
        anotherWriter ? WorkNotifyPictureFixture.rows : rows
    }
    func setNotify(project: String?, scope: WorkNotifyScope, type: String, action: String, level: String?) async throws -> WorkActionOutcome {
        calls.append(.init(scope: scope, type: type, action: action, level: level))
        if hold { await withCheckedContinuation { held = $0 }; held = nil }
        if refuse { throw WorkSourceError("The fixture refused the write") }
        let layer = scope == .project ? "config.project" : "config.global"
        var changes: [WorkNotifyChange] = []
        for i in rows.indices where type == "*" || type == rows[i].type {
            for j in rows[i].cells.indices {
                var cell = rows[i].cells[j]
                guard cell.writable, action == "*" || action == cell.action,
                      let index = cell.layers.firstIndex(where: { $0.layer == layer }) else { continue }
                let before = cell.layers[index].rule ?? .inherit
                let after: WorkNotifyRule = level.map { value in
                    if case let .threshold(_, severity) = before { return .threshold(level: value, minSeverity: severity) }
                    return .level(value)
                } ?? .inherit
                if before == after { continue }
                setRule(after, at: index, in: &cell)
                rows[i].cells[j] = cell
                let prefix = scope == .project ? "projects.Orchard" : "global"
                changes.append(.init(path: "\(prefix).rules.notify.\(rows[i].type).\(cell.action)",
                                     type: rows[i].type, action: cell.action, from: before, to: after))
            }
        }
        return .init(ok: true, message: "Rules updated", changes: changes)
    }
    func restoreNotify(project: String?, scope: WorkNotifyScope, changes: [WorkNotifyChange]) async throws -> WorkActionOutcome {
        restores.append(changes)
        var restored = rows
        let layer = scope == .project ? "config.project" : "config.global"
        for change in changes {
            guard let row = restored.firstIndex(where: { $0.type == change.type }),
                  let column = restored[row].cells.firstIndex(where: { $0.action == change.action }),
                  let index = restored[row].cells[column].layers.firstIndex(where: { $0.layer == layer }),
                  (restored[row].cells[column].layers[index].rule ?? .inherit) == change.to else {
                throw WorkSourceError("The fixture could not restore the supplied cell")
            }
            setRule(change.from, at: index, in: &restored[row].cells[column])
        }
        rows = restored
        return .init(ok: true, message: "Restored")
    }

    private func setRule(_ rule: WorkNotifyRule, at index: Int, in cell: inout WorkNotifyCell) {
        switch rule {
        case .inherit:
            cell.layers[index].rule = nil
            cell.layers[index].level = nil
        case .level(let level), .threshold(let level, _):
            cell.layers[index].rule = rule
            cell.layers[index].level = level
        }
        let effective = cell.layers.last { $0.level != nil }
        cell.level = effective?.level ?? cell.builtInLevel
        cell.from = effective?.layer ?? "default"
        if case .threshold(_, let severity) = effective?.rule { cell.minSeverity = severity }
        else { cell.minSeverity = nil }
    }
}

@MainActor
final class WorkNotifyTests: XCTestCase {
    func testArrowsMoveFromCellsToBothPinnedHeadsAndBack() {
        let rows = WorkNotifyPictureFixture.rows
        let actions = WorkNotifyPictureFixture.actions
        let cell = WorkNotifyCoordinate(type: "bug", action: "spotted")
        let rowHead = WorkNotifyCoordinate(type: "bug", action: nil)
        let columnHead = WorkNotifyCoordinate(type: nil, action: "spotted")
        XCTAssertEqual(cell.moved(.leftArrow, rows: rows, actions: actions), rowHead)
        XCTAssertEqual(cell.moved(.upArrow, rows: rows, actions: actions), columnHead)
        XCTAssertEqual(rowHead.moved(.rightArrow, rows: rows, actions: actions), cell)
        XCTAssertEqual(columnHead.moved(.downArrow, rows: rows, actions: actions), cell)
        XCTAssertEqual(rowHead.moved(.upArrow, rows: rows, actions: actions), rowHead)
    }
    private func ready(_ source: NotifyFixtureSource) async throws -> WorkScreenModel {
        let screen = WorkScreenModel(source: source)
        screen.pane = .notify
        screen.activate()
        try await wait { screen.notifyLoaded }
        return screen
    }

    private func wait(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while !condition() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(condition())
    }

    private func menu(_ target: WorkNotifyMenu.Target, _ screen: WorkScreenModel) -> NSMenu {
        MenuButtonPresenter.menu(WorkNotifyMenu.items(target: target, scope: .project, enabled: true, chooseScope: { _ in },
            apply: { scope, type, action, level in Task { await screen.setNotify(scope: scope, type: type, action: action, level: level) } }))
    }

    private func choose(_ title: String, in menu: NSMenu) throws {
        let item = try XCTUnwrap(menu.item(withTitle: title))
        XCTAssertTrue(item.isEnabled)
        let selector = try XCTUnwrap(item.action)
        XCTAssertTrue(NSApplication.shared.sendAction(selector, to: item.target, from: item))
    }

    func testTheCellMenuMarksItsLevelAndChangesOneProjectCell() async throws {
        let source = NotifyFixtureSource()
        let screen = try await ready(source)
        defer { screen.deactivate() }
        let cell = try XCTUnwrap(screen.notifyRows.first?.cells.first)
        let before = screen.notifyRows
        let native = menu(.init(type: "bug", action: "spotted", cells: [cell]), screen)
        XCTAssertEqual(Array(native.items.prefix(4).map(\.title)), ["Nobody", "In the list", "Inbox line", "Inbox and banner"])
        XCTAssertEqual(native.item(withTitle: "Inbox line")?.state, .on)
        XCTAssertTrue(native.items.prefix(4).allSatisfy { $0.image != nil })
        try choose("Inbox and banner", in: native)
        try await wait { screen.notifyRows.first?.cells.first?.level == "banner" }
        XCTAssertEqual(source.calls, [.init(scope: .project, type: "bug", action: "spotted", level: "banner")])
        XCTAssertEqual(Array(screen.notifyRows[0].cells.dropFirst()), Array(before[0].cells.dropFirst()))
        XCTAssertEqual(Array(screen.notifyRows.dropFirst()), Array(before.dropFirst()))
    }

    func testSingleCellResetUsesTheSelectedScope() throws {
        let cell = try XCTUnwrap(WorkNotifyPictureFixture.rows[0].cells.first { $0.action == "claimed" })
        XCTAssertEqual(cell.from, "config.global")
        let target = WorkNotifyMenu.Target(type: "bug", action: cell.action, cells: [cell])
        var applied: [WorkNotifyScope] = []
        func native(_ scope: WorkNotifyScope) -> NSMenu {
            MenuButtonPresenter.menu(WorkNotifyMenu.items(target: target, scope: scope, enabled: true,
                chooseScope: { _ in }, apply: { scope, _, _, level in XCTAssertNil(level); applied.append(scope) }))
        }
        XCTAssertEqual(native(.project).items.first { $0.title.hasPrefix("Use inherited") }?.isEnabled, false)
        try choose("Use the built-in level (In the list)", in: native(.global))
        XCTAssertEqual(applied, [.global])
    }

    // w_qhr1zs58: the hub and widget overrides (`projects.<p>.surfaces.<surface>.notify`) are set from the same grid.
    func testAHubOverrideIsSetAndResetFromTheGridEvenOverARepositoryRule() throws {
        let cell = WorkNotifyCell(action: "spotted", level: "banner", from: "surface.hub", layers: [
            .init(layer: "default", level: "list"),
            .init(layer: "config.repo", level: "off", rule: .level("off")),
            .init(layer: "config.project", level: nil),
            .init(layer: "surface.hub", level: "banner", rule: .level("banner")),
            .init(layer: "surface.widget", level: nil),
        ])
        XCTAssertFalse(cell.writable(at: .project), "the repository's file still decides the project rule")
        XCTAssertTrue(cell.writable(at: .hub))
        XCTAssertEqual(cell.inheriting(.hub).layer, "config.repo")
        XCTAssertEqual(WorkNotifyScope.hub.surface, "hub")
        XCTAssertNil(WorkNotifyScope.project.surface)

        let target = WorkNotifyMenu.Target(type: "bug", action: "spotted", cells: [cell])
        var applied: [(WorkNotifyScope, String?)] = []
        var chosen: [WorkNotifyScope] = []
        let native = MenuButtonPresenter.menu(WorkNotifyMenu.items(target: target, scope: .hub, enabled: true,
            chooseScope: { chosen.append($0) }, apply: { scope, _, _, level in applied.append((scope, level)) }))
        XCTAssertEqual(native.item(withTitle: "In the hub, for this project")?.state, .on)
        try choose("Use inherited level (Nobody, from this repository's file)", in: native)
        try choose("In the widget, for this project", in: native)
        XCTAssertEqual(applied.map(\.0), [.hub])
        XCTAssertEqual(applied.map(\.1), [nil])
        XCTAssertEqual(chosen, [.widget])
    }

    func testTheLevelCheckmarkFollowsTheScopeTheNextClickWrites() {
        let cell = WorkNotifyCell(action: "spotted", level: "off", from: "surface.widget", layers: [
            .init(layer: "default", level: "list"),
            .init(layer: "config.global", level: "inbox", rule: .level("inbox")),
            .init(layer: "config.project", level: nil),
            .init(layer: "surface.hub", level: "banner", rule: .level("banner")),
            .init(layer: "surface.widget", level: "off", rule: .level("off")),
        ])
        XCTAssertEqual(cell.level(at: .global), "inbox")
        XCTAssertEqual(cell.level(at: .project), "inbox", "the project rule inherits the global one, not a surface override")
        XCTAssertEqual(cell.level(at: .hub), "banner")
        XCTAssertEqual(cell.level(at: .widget), "off", "the widget never sees the hub's override")
        let target = WorkNotifyMenu.Target(type: "bug", action: "spotted", cells: [cell])
        func checked(_ scope: WorkNotifyScope) -> [String] {
            MenuButtonPresenter.menu(WorkNotifyMenu.items(target: target, scope: scope, enabled: true,
                chooseScope: { _ in }, apply: { _, _, _, _ in })).items.prefix(4).filter { $0.state == .on }.map(\.title)
        }
        XCTAssertEqual(checked(.project), ["Inbox line"])
        XCTAssertEqual(checked(.global), ["Inbox line"])
        XCTAssertEqual(checked(.hub), ["Inbox and banner"])
        XCTAssertEqual(checked(.widget), ["Nobody"])
        let bare = WorkNotifyCell(action: "spotted", level: "list", from: "default", layers: [
            .init(layer: "default", level: "list"),
            .init(layer: "surface.hub", level: nil),
        ], builtInLevel: "list")
        XCTAssertEqual(bare.level(at: .hub), "list")
    }

    func testACellTheRepositoryDecidesStillOffersTheHubAndWidgetScopes() throws {
        let cell = WorkNotifyCell(action: "spotted", level: "off", from: "config.repo", layers: [
            .init(layer: "default", level: "list"),
            .init(layer: "config.repo", level: "off", rule: .level("off")),
            .init(layer: "config.project", level: nil),
            .init(layer: "surface.hub", level: nil),
            .init(layer: "surface.widget", level: nil),
        ])
        XCTAssertFalse(cell.writable(at: .project))
        let target = WorkNotifyMenu.Target(type: "bug", action: "spotted", cells: [cell])
        var chosen: [WorkNotifyScope] = []
        let native = MenuButtonPresenter.menu(WorkNotifyMenu.items(target: target, scope: .project, enabled: true,
            chooseScope: { chosen.append($0) }, apply: { _, _, _, _ in XCTFail("a locked cell sets no level") }))
        XCTAssertTrue(native.items.contains { $0.title.hasPrefix("Set in ") })
        XCTAssertNil(native.item(withTitle: "Inbox line"), "a locked cell offers no level")
        XCTAssertEqual(native.item(withTitle: "For this project")?.state, .on)
        try choose("In the hub, for this project", in: native)
        try choose("In the widget, for this project", in: native)
        XCTAssertEqual(chosen, [.hub, .widget])
    }

    func testResetThatExposesARepositoryRuleDoesNotOfferUndo() async throws {
        let source = NotifyFixtureSource()
        let repo = try XCTUnwrap(source.rows[0].cells[0].layers.firstIndex { $0.layer == "config.repo" })
        source.rows[0].cells[0].layers[repo].rule = .level("off")
        source.rows[0].cells[0].layers[repo].level = "off"
        let screen = try await ready(source)
        defer { screen.deactivate() }
        await screen.setNotify(scope: .project, type: "bug", action: "spotted", level: nil)
        XCTAssertEqual(screen.notifyRows.first?.cells.first?.from, "config.repo")
        let notice = try XCTUnwrap(screen.noticeStack.notices.last)
        XCTAssertFalse(notice.actions.contains { $0.label == "Undo" })
    }

    func testBulkMenuMakesOneWriteAndTheNoticeRestoresEveryRawValue() async throws {
        let source = NotifyFixtureSource()
        let screen = try await ready(source)
        defer { screen.deactivate() }
        let row = try XCTUnwrap(screen.notifyRows.first)
        let native = menu(.init(type: row.type, action: "*", cells: row.cells), screen)
        try choose("Nobody", in: native)
        try await wait { !screen.noticeStack.notices.isEmpty }
        XCTAssertEqual(source.calls, [.init(scope: .project, type: "bug", action: "*", level: "off")])
        let notice = try XCTUnwrap(screen.noticeStack.notices.last)
        let undo = try XCTUnwrap(notice.actions.first(where: { $0.label == "Undo" }))
        undo.perform(notice.id)
        try await wait { source.restores.count == 1 && screen.notifyRows == WorkNotifyPictureFixture.rows }
        func expected(_ action: String, _ initial: WorkNotifyRule, _ edited: WorkNotifyRule = .level("off")) -> WorkNotifyChange {
            .init(path: "projects.Orchard.rules.notify.bug.\(action)", type: "bug", action: action, from: initial, to: edited)
        }
        XCTAssertEqual(source.restores.first, [
            expected("spotted", .level("inbox")),
            expected("accepted", .inherit),
            expected("claimed", .inherit),
            expected("fixed", .level("inbox")),
            expected("reopened", .threshold(level: "inbox", minSeverity: "high"), .threshold(level: "off", minSeverity: "high")),
            expected("reopen-undelivered", .inherit),
            expected("dropped", .inherit),
            expected("sync-held", .level("inbox")),
            expected("sync-failed", .inherit),
            expected("triggered", .inherit),
            // The bug row's "due" cell is the repository's, so a project write leaves it.
            expected("wait-nudge", .level("inbox")),
            expected("urgent", .level("inbox")),
        ])
        XCTAssertNotNil(screen.notifyCommand)
    }

    func testPendingGlyphRollsBackOnFailureAndReportsDetails() async throws {
        let source = NotifyFixtureSource()
        source.hold = true; source.refuse = true
        let screen = try await ready(source)
        defer { screen.deactivate() }
        let write = Task { await screen.setNotify(scope: .project, type: "bug", action: "spotted", level: "banner") }
        try await wait { source.held != nil }
        XCTAssertEqual(screen.notifyPending["notify:bug:spotted"], "banner")
        XCTAssertTrue(screen.pending.contains("notify:bug:spotted"))
        source.held?.resume()
        await write.value
        XCTAssertTrue(screen.notifyPending.isEmpty)
        XCTAssertEqual(screen.notifyRows, WorkNotifyPictureFixture.rows)
        let notice = try XCTUnwrap(screen.noticeStack.notices.last)
        XCTAssertEqual(notice.text, "The notification rules could not be saved")
        XCTAssertTrue(notice.actions.contains { $0.label == "Details" })
    }

    func testAColumnChoiceUsesOneCallAndACompetingValueWinsOnReadback() async throws {
        let source = NotifyFixtureSource()
        let screen = try await ready(source)
        defer { screen.deactivate() }
        source.anotherWriter = true
        let column = screen.notifyRows.compactMap { $0.cells.first { $0.action == "commented" } }
        let native = menu(.init(type: "*", action: "commented", cells: column), screen)
        try choose("Inbox and banner", in: native)
        try await wait { screen.noticeStack.notices.last?.text == "Changed by another writer" }
        XCTAssertEqual(source.calls, [.init(scope: .project, type: "*", action: "commented", level: "banner")])
        XCTAssertEqual(screen.notifyRows, WorkNotifyPictureFixture.rows)
        XCTAssertTrue(screen.notifyPending.isEmpty)
    }

    func testCrosshairRepaintsWithoutInvalidatingTheWholeGrid() async throws {
        let prior = RenderProbe.enabled
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = prior }
        let rows = WorkNotifyPictureFixture.rows
        let crosshair = WorkNotifyCrosshair()
        let grid = WorkNotifyFrozenGrid(rows: rows, allRows: rows, pending: [:], enabled: true,
                                        apply: nil, crosshair: crosshair)
        let host = NSHostingView(rootView: grid.frame(width: 1080, height: 300))
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 1080, height: 300), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderInForSnapshot()
        defer { window.close() }
        try await wait { RenderProbe.snapshot()["work.notify.row.bug", default: 0] > 0 }
        try await Task.sleep(for: .milliseconds(80))
        let before = RenderProbe.snapshot()
        crosshair.hover(.init(type: "bug", action: "spotted"), inside: true)
        try await wait { RenderProbe.snapshot()["work.notify.crosshair", default: 0] > before["work.notify.crosshair", default: 0] }
        let after = RenderProbe.snapshot()
        let rendered = rows.reduce(0) { count, row in
            let key = "work.notify.row." + row.type
            return count + after[key, default: 0] - before[key, default: 0]
        }
        XCTAssertLessThanOrEqual(rendered, 1)
        print("Work notification crosshair update evaluated " + String(rendered) + " value rows")
    }

    func testRepositoryMenuFilterWordsAndPictures() async throws {
        let source = NotifyFixtureSource()
        let screen = try await ready(source)
        defer { screen.deactivate() }
        let rows = screen.notifyRows
        XCTAssertEqual(WorkNotifyWords.filtered(rows, query: "bu").map(\.type), ["bug"])
        XCTAssertEqual(WorkNotifyWords.filtered(rows, query: "ha").map(\.type), ["handoff"])
        let row = try XCTUnwrap(rows.first)
        let locked = try XCTUnwrap(row.cells.first(where: { !$0.writable }))
        let lockedMenu = menu(.init(type: "bug", action: locked.action, cells: [locked]), screen)
        let limited = try XCTUnwrap(row.cells.first { $0.minSeverity == "high" })
        XCTAssertTrue(WorkNotifyWords.tooltip(type: row.type, cell: limited, level: limited.level, pending: false).contains("Only high and above"))
        XCTAssertTrue(lockedMenu.items.contains { $0.title == "Open the file" })
        XCTAssertFalse(lockedMenu.items.contains { $0.title == "Inbox line" })
        XCTAssertEqual(WorkNotifyWords.action("reopen-undelivered"), "Reopen not delivered")
        let pictures = ProcessInfo.processInfo.environment["WIDGET_SHOTS"]
        let probing = FrameProbe.enabled
        FrameProbe.enabled = pictures != nil
        defer { FrameProbe.enabled = probing }
        let image = try WorkNotifyPicture.render(WorkNotifyPane(screen: screen), name: "work-notify-after", folder: pictures)
        let request = GenesisKitFixtureTextRequest()
        try recognizeText(in: image, with: request)
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        for expected in ["Spotted", "Reopen", "delivered", "Bug", "Handoff", "Inbox line"] {
            XCTAssertTrue(text.contains(expected), "Missing \(expected) in \(text)")
        }
        for raw in ["reopen-undelivered", "sync-held", "tools work config set"] { XCTAssertFalse(text.contains(raw), text) }
        guard let folder = pictures else { return }
        let before = try WorkNotifyPicture.render(BaselineNotifyGrid(project: WorkNotifyPictureFixture.project, rows: rows),
                                                  name: "work-notify-before", folder: folder)
        XCTAssertEqual(before.width, image.width)
        XCTAssertEqual(before.height, image.height)
        let cell = try XCTUnwrap(row.cells.first)
        try WorkNativeMenuPicture.write(menu(.init(type: "bug", action: cell.action, cells: [cell]), screen),
                                        name: "work-notify-cell-menu", folder: folder, background: image,
                                        anchor: try XCTUnwrap(FrameProbe.frames["work-notify-cell-bug-spotted"]))
        try WorkNativeMenuPicture.write(menu(.init(type: "bug", action: "*", cells: row.cells), screen),
                                        name: "work-notify-row-menu", folder: folder, background: image,
                                        anchor: try XCTUnwrap(FrameProbe.frames["work-notify-type-bug"]))
    }
}

/// The trigger checks and reminders of this Mac below the notify grid (machineSet), each write with an Undo.
@MainActor
final class WorkMachineSettingsTests: XCTestCase {
    private func wait(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while !condition() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(condition())
    }

    func testAMachineSettingShowsAtOnceSavesAndItsUndoWritesTheValueBefore() async throws {
        let source = NotifyFixtureSource()
        let screen = WorkScreenModel(source: source)
        screen.pane = .notify
        screen.activate()
        defer { screen.deactivate() }
        try await wait { screen.notifyLoaded && screen.machine != nil }
        XCTAssertEqual(screen.machine, WorkNotifyPictureFixture.machine)

        await screen.setMachine(.dueEnabled, to: .flag(false))
        XCTAssertEqual(screen.machine?.reminders.due.enabled, false)
        XCTAssertEqual(source.machineWrites, [.init(setting: .dueEnabled, from: .flag(true), to: .flag(false))])
        let notice = try XCTUnwrap(screen.noticeStack.notices.last)
        XCTAssertEqual(notice.text, "The due-day reminder: off")
        notice.actions.first { $0.label == "Undo" }?.perform(notice.id)
        try await wait { source.machineWrites.count == 2 && screen.machine?.reminders.due.enabled == true }
        XCTAssertEqual(source.machineWrites.last, .init(setting: .dueEnabled, from: .flag(false), to: .flag(true)))
        XCTAssertEqual(screen.noticeStack.notices.last?.text, "Put back the due-day reminder")

        // The same value again writes nothing.
        await screen.setMachine(.everyMinutes, to: .number(10))
        XCTAssertEqual(source.machineWrites.count, 2)

        // A refused write puts the shown value back and says why.
        source.refuseMachine = true
        await screen.setMachine(.waitAfterDays, to: .number(400))
        XCTAssertEqual(screen.machine?.reminders.wait.afterDays, 7)
        XCTAssertEqual(screen.noticeStack.notices.last?.text, "The days before a wait nudge could not be saved")
        XCTAssertTrue(screen.machinePending.isEmpty)
    }

    func testInstallShowsProgressThenTheInstalledStateAndAFailureStaysInPlace() async throws {
        let source = NotifyFixtureSource()
        let screen = WorkScreenModel(source: source)
        screen.pane = .notify
        screen.activate()
        defer { screen.deactivate() }
        try await wait { screen.notifyLoaded && screen.machine != nil }
        XCTAssertEqual(screen.machine?.scheduled, false)

        // A refused install keeps the section as it was and says why, in place under the button.
        source.refuseInstall = true
        await screen.installTriggers()
        guard case let .failed(report) = screen.triggersInstall else { return XCTFail("the failure is not shown") }
        XCTAssertTrue(report.headline.hasPrefix("The trigger checks could not be installed"), report.headline)
        XCTAssertEqual(screen.machine?.scheduled, false)

        // Try again: the button runs while the service works, a second press starts nothing, then the task shows installed.
        source.refuseInstall = false
        source.holdInstall = true
        let install = Task { await screen.installTriggers() }
        try await wait { source.heldInstall != nil }
        XCTAssertEqual(screen.triggersInstall, .running)
        await screen.installTriggers()
        XCTAssertEqual(source.installs, 2)
        source.heldInstall?.resume()
        await install.value
        XCTAssertEqual(screen.triggersInstall, .idle)
        XCTAssertEqual(screen.machine?.scheduled, true)
        XCTAssertEqual(WorkMachineWords.scheduled(screen.machine?.scheduled),
                       "The daemon task work-triggers checks the due triggers every 5 minutes.")
        XCTAssertEqual(screen.noticeStack.notices.last?.text, "The daemon task runs the trigger checks every 5 minutes")
    }

    func testUninstallShowsProgressThenTheInstallButtonAndAFailureStaysInPlace() async throws {
        let source = NotifyFixtureSource()
        source.machineValue.scheduled = true
        let screen = WorkScreenModel(source: source)
        screen.pane = .notify
        screen.activate()
        defer { screen.deactivate() }
        try await wait { screen.notifyLoaded && screen.machine != nil }
        XCTAssertEqual(screen.machine?.scheduled, true)

        // A refused uninstall keeps the task shown as installed and says why, in place under the button.
        source.refuseUninstall = true
        await screen.uninstallTriggers()
        guard case let .failed(report) = screen.triggersUninstall else { return XCTFail("the failure is not shown") }
        XCTAssertTrue(report.headline.hasPrefix("The trigger checks could not be uninstalled"), report.headline)
        XCTAssertEqual(screen.machine?.scheduled, true)

        // Try again: the button runs while the service works, a second press starts nothing, then the Install button shows.
        source.refuseUninstall = false
        source.holdUninstall = true
        let uninstall = Task { await screen.uninstallTriggers() }
        try await wait { source.heldUninstall != nil }
        XCTAssertEqual(screen.triggersUninstall, .running)
        await screen.uninstallTriggers()
        XCTAssertEqual(source.uninstalls, 2)
        source.heldUninstall?.resume()
        await uninstall.value
        XCTAssertEqual(screen.triggersUninstall, .idle)
        XCTAssertEqual(screen.machine?.scheduled, false)
        XCTAssertEqual(WorkMachineWords.scheduled(screen.machine?.scheduled),
                       "No daemon task runs the checks yet, so a trigger fires only on a manual run.")
        XCTAssertEqual(screen.noticeStack.notices.last?.text, "The trigger checks and reminders stopped on this Mac")
    }

    func testTheWordsAreTheWebSettingsWords() {
        let machine = WorkNotifyPictureFixture.machine
        XCTAssertEqual(WorkMachineWords.summary(machine), "due-day reminder from 09:00 · no old-wait nudge · checks every 10 minutes")
        XCTAssertEqual(WorkMachineWords.battery(machine.settings),
                       "On battery a forge check runs every 30 minutes; a date is checked as on power.")
        XCTAssertEqual(WorkMachineWords.due(machine.reminders.due),
                       "On the day an open item is due, and once more the day after while it stays open, the inbox gets one notice from 09:00. The Due column above says where it goes.")
        XCTAssertEqual(WorkMachineWords.wait(machine.reminders.wait), "Off. No notice for a wait, however old.")
        XCTAssertEqual(WorkMachineWords.saved(.init(setting: .everyMinutes, from: .number(10), to: .number(15))),
                       "How often the triggers run: every 15 minutes")
        XCTAssertEqual(WorkMachineWords.saved(.init(setting: .onBattery, from: .choice("slow"), to: .choice("skip"))),
                       "The triggers on battery: wait for power")
        XCTAssertEqual(WorkMachineWords.saved(.init(setting: .waitAfterDays, from: .reset, to: .number(1))),
                       "The days before a wait nudge: 1 day")
        XCTAssertEqual(WorkMachineWords.saved(.init(setting: .dueHour, from: .number(9), to: .reset)),
                       "The hour of the due-day reminder: the built-in value")
        XCTAssertEqual(WorkMachineWords.scheduled(true), "The daemon task work-triggers checks the due triggers every 5 minutes.")
        XCTAssertEqual(WorkMachineWords.uninstallConsequence,
                       "Trigger checks and reminders stop on this Mac until you install them again.")
        XCTAssertEqual(WorkMachineWords.uninstalled(.init(task: "work-triggers", installed: false, removed: false)),
                       "No daemon task ran the trigger checks on this Mac")
    }

    /// The folded section and the open one drawn off screen and read back.
    func testTheSectionDrawsItsSummaryAndEachSettingWithItsControl() throws {
        let machine = WorkNotifyPictureFixture.machine
        let view = VStack(alignment: .leading, spacing: 18) {
            WorkMachineSection(machine: machine, enabled: true, set: { _, _ in })
            WorkMachineSettingsView(machine: machine, enabled: true, set: { _, _ in })
        }
            .padding(16)
            .frame(width: 960, alignment: .topLeading)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let (window, host) = HostedShot.host(view, size: CGSize(width: 960, height: 480))
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
        if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("work-notify-machine.png"))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        for expected in ["Reminders and trigger checks on this Mac", "due-day reminder from 09:00", "Due day", "From 09:00",
                         "Old wait", "How often on power", "minutes", "On battery", "As on power", "Slower",
                         "Wait for power", "No daemon task runs the checks yet", "Install", "triggers-install"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
    }

    /// An installed task: the sentence says the checks run, and a quiet Uninstall sits in that row instead of Install.
    func testTheInstalledSectionSaysTheChecksRunAndOffersAQuietUninstall() throws {
        var machine = WorkNotifyPictureFixture.machine
        machine.scheduled = true
        let view = WorkMachineSettingsView(machine: machine, enabled: true, set: { _, _ in })
            .padding(16)
            .frame(width: 960, alignment: .topLeading)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let drawn = try Self.drawnWords(of: view, shot: "work-notify-machine-installed.png")
        for expected in ["The daemon task work-triggers checks the due triggers every 5 minutes", "Uninstall"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
        XCTAssertFalse(drawn.contains("triggers-install"), "the install chip on an installed Mac:\n\(drawn)")
        XCTAssertFalse(drawn.contains("No daemon task"), "the not-installed sentence on an installed Mac:\n\(drawn)")
    }

    /// Draws a view in a hidden window at 960 x 480, writes it to WORK_SHOTS when set, and reads its words back.
    private static func drawnWords<V: View>(of view: V, shot: String) throws -> String {
        let (window, host) = HostedShot.host(view, size: CGSize(width: 960, height: 480))
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
        if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent(shot))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }

    /// A refused uninstall shows its reason in place, under the sentence and the Uninstall button that retries it; an older
    /// install failure does not show beside it, because its button is not on screen.
    func testAFailedUninstallShowsItsReasonInPlaceUnderTheUninstallButton() throws {
        var machine = WorkNotifyPictureFixture.machine
        machine.scheduled = true
        let app = FailureAppFacts(name: "GenesisKitTests")
        let refused = FailureReport.unexpected("The daemon config could not be written: EACCES",
                                               outcome: "The trigger checks could not be uninstalled",
                                               action: "Uninstall the trigger checks", app: app)
        let older = FailureReport.unexpected("The daemon config could not be written: EACCES",
                                             outcome: "The trigger checks could not be installed",
                                             action: "Install the trigger checks", app: app)
        let reporter = FailureReporter()
        reporter.environment = { nil }
        let view = WorkMachineSettingsView(machine: machine, enabled: true, set: { _, _ in }, install: .failed(older),
                                           uninstall: .failed(refused), failureReporter: reporter)
            .padding(16)
            .frame(width: 960, alignment: .topLeading)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let drawn = try Self.drawnWords(of: view, shot: "work-notify-machine-uninstall-failed.png")
        for expected in ["The daemon task work-triggers", "Uninstall", "could not be uninstalled", "Details"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
        XCTAssertFalse(drawn.contains("could not be installed"), "the hidden Install button's failure:\n\(drawn)")
        XCTAssertFalse(drawn.contains("Try again"), "a second retry beside Uninstall:\n\(drawn)")
    }

    /// A refused install shows its reason in place, under the sentence and the Install button that retries it.
    func testAFailedInstallShowsItsReasonInPlaceUnderTheInstallButton() throws {
        let report = FailureReport.unexpected("The daemon config could not be written: EACCES",
                                              outcome: "The trigger checks could not be installed",
                                              action: "Install the trigger checks", app: FailureAppFacts(name: "GenesisKitTests"))
        let reporter = FailureReporter()
        reporter.environment = { nil }
        let view = WorkMachineSettingsView(machine: WorkNotifyPictureFixture.machine, enabled: true, set: { _, _ in },
                                           install: .failed(report), failureReporter: reporter)
            .padding(16)
            .frame(width: 960, alignment: .topLeading)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let (window, host) = HostedShot.host(view, size: CGSize(width: 960, height: 480))
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
        if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("work-notify-machine-install-failed.png"))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        for expected in ["No daemon task runs the checks yet", "Install", "could not be installed", "Details"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
        XCTAssertFalse(drawn.contains("Try again"), "a second retry beside Install:\n\(drawn)")
    }
}

final class WorkNotifyFixedActionTests: XCTestCase {
    func testTheGridListsTheFixedActionAfterFinished() {
        let actions = WorkNotifyWords.actions
        XCTAssertEqual(actions.firstIndex(of: "fixed"), actions.firstIndex(of: "finished").map { $0 + 1 })
        XCTAssertEqual(WorkNotifyWords.action("fixed"), "Fixed, waits for you")
        XCTAssertEqual(WorkNotifyPictureFixture.actions, actions)
    }
}

enum WorkNotifyPictureFixture {
    static let project = "Orchard"
    static let size = CGSize(width: 1100, height: 600)
    static let actions = ["spotted", "accepted", "claimed", "finished", "fixed", "reopened", "reopen-undelivered",
                          "dropped", "commented", "sync-held", "sync-failed", "triggered", "due", "wait-nudge", "urgent"]
    static let types = ["bug", "task", "handoff"]
    /// The triggers read of a Mac with no daemon task, a slower check on battery and the old-wait nudge off.
    static let machine = WorkMachineSettings(
        settings: .init(everyMinutes: 10, onBattery: "slow", batteryEveryMinutes: 30),
        reminders: .init(due: .init(enabled: true, hour: 9), wait: .init(enabled: false, afterDays: 7)), scheduled: false)
    static let rows: [WorkNotifyRow] = types.enumerated().map { typeIndex, type in
        // "fixed" and "urgent" came after the other columns. They sit on the project layer, so every older cell keeps the
        // layer and the threshold its tests name.
        let older = actions.filter { !["fixed", "urgent"].contains($0) }
        return WorkNotifyRow(type: type, cells: actions.map { action in
            let index = older.firstIndex(of: action).map { (typeIndex * older.count + $0) % 4 } ?? 0
            let level = ["inbox", "list", "banner", "off"][index]
            let layer = ["config.project", "default", "config.global", "config.repo"][index]
            let threshold = action == "reopened" ? "high" : nil
            let rule: WorkNotifyRule = threshold.map { .threshold(level: level, minSeverity: $0) } ?? .level(level)
            let layers = [WorkNotifyCell.Layer(layer: "default", level: "list")] +
                ["config.global", "config.repo", "config.project"].map {
                    WorkNotifyCell.Layer(layer: $0, level: layer == $0 ? level : nil, rule: layer == $0 ? rule : nil)
                }
            return WorkNotifyCell(action: action, level: level, from: layer, layers: layers, minSeverity: threshold,
                                  repoPath: "/fixture/Orchard/genesis-tools.config.json")
        })
    }
}

@MainActor
enum WorkNotifyPicture {
    /// Snapshot the native scroll view, menus and text field in the same host for both versions.
    @discardableResult
    static func render(_ view: some View, name: String, folder: String?) throws -> CGImage {
        let size = WorkNotifyPictureFixture.size
        let host = NSHostingView(rootView: view
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).padding(16)
            .frame(width: size.width, height: size.height, alignment: .topLeading)
            .background(Color.black).environment(\.colorScheme, .dark))
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        window.orderInForSnapshot()
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.12))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let image = try XCTUnwrap(bitmap.cgImage)
        XCTAssertGreaterThanOrEqual(image.width, Int(size.width))
        if let folder {
            let directory = URL(fileURLWithPath: folder, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let url = directory.appendingPathComponent(name + ".png")
            let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
            CGImageDestinationAddImage(destination, image, nil)
            XCTAssertTrue(CGImageDestinationFinalize(destination))
        }
        return image
    }
}

// Layout at the original base, for same-size before and after captures.
private struct BaselineNotifyGrid: View {
    let project: String
    let rows: [WorkNotifyRow]

    public init(project: String, rows: [WorkNotifyRow]) {
        self.project = project
        self.rows = rows
    }

    private var actions: [String] { rows.first?.cells.map(\.action) ?? [] }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 6) {
                GridRow {
                    Text("Type").font(.system(size: 11, weight: .semibold)).foregroundStyle(KitPalette.dim)
                    ForEach(actions, id: \.self) { action in
                        Text(action).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(KitPalette.dim)
                            .lineLimit(2).frame(width: 74, alignment: .leading)
                    }
                }
                Divider().gridCellColumns(actions.count + 1)
                ForEach(rows) { row in
                    GridRow {
                        Text(row.type).font(.system(size: 12, weight: .medium))
                        ForEach(row.cells) { cell in
                            BaselineNotifyCell(cell: cell)
                        }
                    }
                }
            }
            HStack(spacing: 6) {
                Image(systemName: "terminal").foregroundStyle(KitPalette.faint)
                Text(verbatim: "tools work config set projects.\(project).rules.notify.<type>.<action> '\"inbox\"'")
                    .font(.system(size: 11, design: .monospaced)).foregroundStyle(KitPalette.dim)
                    .textSelection(.enabled)
            }
            Text("off: nobody · list: the tree only · inbox: one quiet inbox line · banner: the line with a notification")
                .font(.system(size: 11)).foregroundStyle(KitPalette.faint)
        }
        .accessibilityIdentifier("work-notify-grid")
    }
}

private struct BaselineNotifyCell: View {
    let cell: WorkNotifyCell

    static func color(_ level: String) -> Color {
        switch level {
        case "off": return KitPalette.faint
        case "inbox": return KitPalette.renamed
        case "banner": return KitPalette.modified
        default: return KitPalette.dim
        }
    }

    static func symbol(_ level: String) -> String {
        switch level {
        case "off": return "bell.slash"
        case "inbox": return "tray"
        case "banner": return "bell.badge"
        default: return "list.bullet"
        }
    }

    var body: some View {
        let decided = cell.from != "default"
        HStack(spacing: 4) {
            Image(systemName: Self.symbol(cell.level)).imageScale(.small)
            Text(cell.level).font(.system(size: 11, weight: decided ? .semibold : .regular))
        }
        .foregroundStyle(Self.color(cell.level))
        .frame(width: 74, alignment: .leading)
        .instantTooltip(title: "\(cell.action): \(cell.level), decided by \(cell.from)",
                        bullets: cell.layers.map { "\($0.layer): \($0.level ?? "not set")" })
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(cell.action) \(cell.level), decided by \(cell.from)")
        // The grid holds a cell per type and action (130 today): each one rests its tooltip like a list row.
        .liveRow(selected: false)
    }
}

/// Renders the production menu's choices at its measured keyboard anchor in the offscreen grid.
@MainActor
enum WorkNativeMenuPicture {
    static func write(_ menu: NSMenu, name: String, folder: String, background: CGImage, anchor: CGRect) throws {
        let view = WorkNativeMenuDrawing(menu: menu, highlightedIndex: nil)
        view.appearance = NSAppearance(named: .darkAqua)
        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let menuImage = try XCTUnwrap(bitmap.cgImage)
        let request = GenesisKitFixtureTextRequest()
        try recognizeText(in: menuImage, with: request)
        let words = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        XCTAssertTrue(words.contains("Inbox line") && words.contains("For this project"), words)
        let directory = URL(fileURLWithPath: folder, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let canvas = try XCTUnwrap(CGContext(data: nil, width: background.width, height: background.height,
                                              bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let size = WorkNotifyPictureFixture.size
        let scale = CGFloat(background.width) / size.width
        canvas.scaleBy(x: scale, y: scale)
        canvas.draw(background, in: CGRect(origin: .zero, size: size))
        let x = min(anchor.minX, size.width - view.bounds.width - 4)
        let y = max(4, size.height - anchor.maxY - view.bounds.height)
        let rect = CGRect(origin: CGPoint(x: x, y: y), size: view.bounds.size)
        let outline = CGPath(roundedRect: rect, cornerWidth: 6, cornerHeight: 6, transform: nil)
        canvas.setShadow(offset: CGSize(width: 0, height: -3), blur: 8)
        canvas.addPath(outline)
        canvas.fillPath()
        canvas.addPath(outline)
        canvas.clip()
        canvas.draw(menuImage, in: rect)
        let composite = NSBitmapImageRep(cgImage: try XCTUnwrap(canvas.makeImage()))
        try XCTUnwrap(composite.representation(using: .png, properties: [:]))
            .write(to: directory.appendingPathComponent(name + ".png"))
        let provenance: [String: Any] = [
            "capture": "Offscreen fixture of the production NSMenu with native menu symbols, titles and current choices",
            "isOpenMenuScreenshot": false,
            "items": menu.items.map { item -> [String: Any] in
                ["title": item.title, "checked": item.state == .on, "enabled": item.isEnabled,
                 "separator": item.isSeparatorItem, "hasImage": item.image != nil,
                 "submenuTitles": item.submenu?.items.map(\.title) ?? []]
            },
        ]
        try JSONSerialization.data(withJSONObject: provenance, options: [.prettyPrinted, .sortedKeys])
            .write(to: directory.appendingPathComponent(name + "-provenance.json"))
    }
}

@MainActor
private final class WorkNativeMenuDrawing: NSView {
    private let cells: [NSMenuItemCell]
    private let heights: [CGFloat]
    override var isFlipped: Bool { true }

    init(menu: NSMenu, highlightedIndex: Int?) {
        cells = menu.items.enumerated().map { index, item in
            let cell = NSMenuItemCell(textCell: item.title)
            cell.menuItem = item
            cell.font = menu.font
            cell.isEnabled = item.isEnabled
            cell.state = item.state
            cell.image = item.image
            cell.isHighlighted = index == highlightedIndex && item.isEnabled
            cell.calcSize()
            return cell
        }
        heights = zip(menu.items, cells).map { item, cell in
            item.isSeparatorItem ? 10 : max(22, cell.cellSize.height + 4)
        }
        let width = max(240, cells.map { $0.cellSize.width + 48 }.max() ?? 240)
        super.init(frame: CGRect(x: 0, y: 0, width: width, height: heights.reduce(12, +)))
    }

    required init?(coder: NSCoder) { return nil }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.controlBackgroundColor.setFill()
        bounds.fill()
        var y: CGFloat = 6
        for (cell, height) in zip(cells, heights) {
            let frame = CGRect(x: 6, y: y, width: bounds.width - 12, height: height)
            if cell.menuItem?.isSeparatorItem == true {
                cell.drawSeparatorItem(withFrame: frame, in: self)
            } else if let item = cell.menuItem {
                // A menu cell without a tracking menu window draws its symbol, but its title
                // and checkmark need an explicit drawing context in this offscreen fixture.
                let symbolRect = NSRect(x: 32, y: frame.midY - 8, width: 16, height: 16)
                item.image?.draw(in: symbolRect, from: .zero, operation: .sourceOver,
                                 fraction: item.isEnabled ? 1 : 0.5, respectFlipped: true, hints: nil)
                let font = item.menu?.font ?? NSFont.menuFont(ofSize: 0)
                let ink = item.isEnabled ? NSColor.labelColor : NSColor.disabledControlTextColor
                let style: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: ink]
                let title = NSAttributedString(string: item.title, attributes: style)
                title.draw(at: NSPoint(x: 54, y: frame.midY - title.size().height / 2))
                if item.state == .on {
                    let check = NSAttributedString(string: "✓", attributes: style)
                    check.draw(at: NSPoint(x: 12, y: frame.midY - check.size().height / 2))
                }
            }
            y += height
        }
    }
}


extension WorkNotifyTests {
    /// A rule that is not the built-in one has a mark of its own shape and says so in words; the built-in rule has
    /// neither.
    func testARuleThatIsNotTheBuiltInOneHasAMarkAndWords() {
        let builtIn = WorkNotifyCell(action: "spotted", level: "list", from: "default", layers: [], builtInLevel: "list")
        XCTAssertFalse(WorkNotifyWords.differs(builtIn, level: "list"))
        XCTAssertNil(WorkNotifyWords.changed(builtIn, level: "list"))

        let louder = WorkNotifyCell(action: "spotted", level: "banner", from: "config.project", layers: [], builtInLevel: "list")
        XCTAssertTrue(WorkNotifyWords.differs(louder, level: "banner"))
        XCTAssertEqual(WorkNotifyWords.changed(louder, level: "banner"),
                       "Changed from the built-in \(WorkNotifyWords.level("list").lowercased())")
        let same = WorkNotifyCell(action: "spotted", level: "list", from: "config.project", layers: [], builtInLevel: "list")
        XCTAssertEqual(WorkNotifyWords.changed(same, level: "list"), "Set by this project, the same level as built in")
        XCTAssertNotNil(WorkNotifyWords.changed(builtIn, level: "off"), "a level being saved differs too")
        for level in WorkNotifyWords.levels {
            XCTAssertNotEqual(WorkNotifyWords.symbol(level), WorkNotifyWords.changedSymbol, "the mark is not a level's glyph")
        }
    }
}
