import AppKit
import GenesisKitTestSupport
import SwiftUI
import Vision
import Foundation
import XCTest
@testable import GenesisKit

/// Invented project data shared by the matcher tests and the later Items pane rendering tests.
enum WorkFindFixture {
    static let project = "Orchard"
    static let basketRef = "h_orchard1"
    static let basketTaskRef = "h_orchard1:t2"

    static var snapshot: WorkSnapshotValue {
        WorkSnapshotValue(project: project, containers: [
            WorkContainerValue(ref: basketRef, type: "handoff", state: "active", title: "Prepare the autumn release",
                               open: 3, total: 4, members: [
                                   WorkRowValue(ref: "h_orchard1:t1", state: "open", type: "task", title: "Read the release checklist", slot: "t1"),
                                   WorkRowValue(ref: basketTaskRef, state: "active", type: "task", worker: "codex abcd1234",
                                                title: "Keep a basket after checkout", slot: "t2"),
                                   WorkRowValue(ref: "h_orchard1:t3", state: "reopened", type: "test", title: "Repeat the receipt check", slot: "t3"),
                                   WorkRowValue(ref: "h_orchard1:t4", state: "done", type: "task", title: "Write release notes", slot: "t4"),
                               ]),
            WorkContainerValue(ref: "h_orchard2", type: "handoff", state: "open", title: "Improve account settings",
                               open: 1, total: 1, members: [
                                   WorkRowValue(ref: "h_orchard2:t1", state: "open", type: "task", title: "Explain profile visibility", slot: "t1"),
                               ]),
            WorkContainerValue(ref: "w_orchard3", type: "epic", state: "open", title: "Make delivery times clear",
                               open: 1, total: 1, members: [
                                   WorkRowValue(ref: "w_orchard4", state: "open", type: "feature", title: "Show the next delivery window"),
                               ]),
        ], triage: spotted + reopened)
    }

    static var spotted: [WorkTriageValue] {
        (0..<10).map { number in
            let type = ["bug", "idea", "task"][number % 3]
            return WorkTriageValue(ref: "w_spotted\(number)", group: "spotted", type: type, state: "spotted",
                                   title: number == 0 ? "The widget inbox overview shows blurred images" : "Review orchard item \(number)",
                                   where: "src/fixture/view\(number).ts:\(number + 1)",
                                   why: number == 0 ? "The thumbnail cache keeps an older size" : "A fixture observation",
                                   userSees: number == 0 ? "Small pictures look fuzzy" : nil,
                                   severity: number % 2 == 0 ? "high" : nil)
        }
    }

    static var reopened: [WorkTriageValue] {
        [
            WorkTriageValue(ref: "w_reopened1", group: "reopened-no-worker", type: "bug", state: "reopened",
                            title: "Restore the delivery reminder", severity: "medium"),
            WorkTriageValue(ref: "w_reopened2", group: "reopened-no-worker", type: "test", state: "reopened",
                            title: "Check the empty receipt again"),
        ]
    }

    static var index: [WorkRowValue] {
        [
            WorkRowValue(ref: "w_finished1", state: "done", type: "bug", severity: "high", title: "Repair archived invoice images", project: project),
            WorkRowValue(ref: "w_dropped01", state: "dropped", type: "idea", title: "Add a seasonal greeting", project: project),
            WorkRowValue(ref: "h_orchard1:t4", state: "done", type: "task", title: "Write release notes", project: project, slot: "t4"),
        ]
    }

    // The work.show reply shape: worker and actor are stamps; refs have out/in arrays; events carry payloads.
    // Values and identities are invented. Collection order follows the service reply.
    static let detailJSON = #"""
    {
      "item": {
        "id": "w_fixture01", "title": "Keep receipt images readable", "type": "bug", "state": "done",
        "project": "Orchard", "body": "## Receipt images\nKeep the original image size.",
        "acceptance": "A downloaded receipt stays readable.", "severity": "high", "tags": ["receipt", "images"], "rev": 7,
        "worker": {"kind":"agent","harness":"codex","sessionId":"abcd1234-fixture","sessionTitle":"Receipt repair",
                   "model":null,"host":null},
        "fields": {"where":"src/fixture/receipt.ts:42","why":"The preview replaces the original",
                   "userSees":"Text becomes blurred","production":true,"cost":4,"optional":null,
                   "measured":{"height":80,"width":120},"remind":[{"at":"2026-12-01T09:00:00Z","label":"Check again"}]}
      },
      "members": [{"ref":"w_child0001","state":"open","type":"task","title":"Check receipt export","slot":"t1"}],
      "refs": {
        "out": [{"from":"w_fixture01","kind":"spotted-in","to":"h_orchard1",
                 "by":{"kind":"agent","harness":"codex","sessionTitle":"Receipt repair"},"ts":"2026-11-19T10:00:00.000Z"}],
        "in": [{"from":"w_blocker01","kind":"blocks","to":"w_fixture01",
                "by":{"kind":"owner","harness":"cli","sessionTitle":null},"ts":"2026-11-19T10:00:00Z"}]
      },
      "pointers": [{"kind":"commit","target":"abc1234"},{"kind":"file","target":"src/fixture/receipt.ts:42"},
                   {"kind":"pr","target":"example/project#12"},{"kind":"url","target":"https://example.com/receipt"},
                   {"kind":"future-kind","target":"opaque-fixture"}],
      "log": [
        {"seq":7,"v":1,"ts":"2026-11-19T10:07:00.000Z","item":"w_fixture01",
         "actor":{"kind":"owner","harness":"cli","sessionTitle":null},"kind":"moved",
         "payload":{"from":"active","to":"done","proof":{"text":"The export check passed."}},"origin":{"via":"local"}},
        {"seq":6,"v":1,"ts":"2026-11-19T10:06:00Z","item":"w_fixture01",
         "actor":{"kind":"agent","harness":"codex","sessionTitle":"Receipt repair"},"kind":"commented",
         "payload":{"text":"The original size is preserved."},"origin":{"via":"local"}},
        {"seq":5,"v":1,"ts":"2026-11-19T10:05:00.000Z","item":"w_fixture01",
         "actor":{"kind":"agent","harness":"codex","sessionTitle":null},"kind":"logged",
         "payload":{"result":"failed","note":"The first resize still blurred text."},"origin":{"via":"local"}},
        {"seq":4,"v":1,"ts":"2026-11-19T10:04:00Z","item":"w_fixture01",
         "actor":{"kind":"agent","harness":"codex","sessionTitle":"Receipt repair"},"kind":"pointed",
         "payload":{"pointer":{"kind":"commit","target":"abc1234"}},"origin":{"via":"local"}}
      ]
    }
    """#

    static func detail() throws -> WorkItemDetail {
        try JSONDecoder().decode(WorkItemDetail.self, from: Data(detailJSON.utf8))
    }
}

@MainActor
private final class WorkFindSource: WorkSource {
    var itemProject = WorkFindFixture.project
    var writeOutcome: WorkActionOutcome?
    var listedProjects: [String] = []
    var detailRefs: [String] = []
    var delayedRef: String?
    var delayedDetail: CheckedContinuation<WorkItemDetail, Never>?
    var delayedReturned = false
    private var changesContinuation: AsyncStream<WorkSourceEvent>.Continuation?
    var additionalTriage: [WorkTriageValue] = []
    var holdNextIndex = false
    var heldIndex: CheckedContinuation<Void, Never>?

    func projects() async throws -> [String] { [WorkFindFixture.project, "Meadow"] }
    func snapshot(project: String) async throws -> WorkSnapshotValue {
        var value = WorkFindFixture.snapshot
        value.project = project
        value.triage += additionalTriage
        return value
    }
    func list(project: String) async throws -> [WorkRowValue] {
        listedProjects.append(project)
        if holdNextIndex {
            holdNextIndex = false
            await withCheckedContinuation { heldIndex = $0 }
            heldIndex = nil
        }
        return WorkFindFixture.index.map { row in
            var value = row
            value.project = project
            return value
        }
    }
    func detail(ref: String) async throws -> WorkItemDetail {
        detailRefs.append(ref)
        if ref == delayedRef {
            let value = await withCheckedContinuation { delayedDetail = $0 }
            delayedReturned = true
            return value
        }
        return detailValue(ref: ref)
    }
    func detailValue(ref: String) -> WorkItemDetail {
        let state = WorkFindFixture.index.first { $0.ref == ref }?.state ?? "open"
        return WorkItemDetail(item: .init(id: ref, title: "Fixture \(ref)", type: "task", state: state, project: itemProject))
    }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        writeOutcome ?? WorkActionOutcome(ok: true, message: action.done)
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { changesContinuation = $0 } }
    func tick() { changesContinuation?.yield(.serviceChange) }
    func finishDelayed() {
        guard let ref = delayedRef else { return }
        delayedDetail?.resume(returning: detailValue(ref: ref))
        delayedDetail = nil
    }
}

final class WorkFindTests: XCTestCase {
    func testTheShowReplyDecodesEveryDetailFieldReferencePointerAndEvent() throws {
        let detail = try WorkFindFixture.detail()
        XCTAssertEqual(detail.item.id, "w_fixture01")
        XCTAssertEqual(detail.item.title, "Keep receipt images readable")
        XCTAssertEqual(detail.item.type, "bug")
        XCTAssertEqual(detail.item.state, "done")
        XCTAssertEqual(detail.item.project, "Orchard")
        XCTAssertEqual(detail.item.body, "## Receipt images\nKeep the original image size.")
        XCTAssertEqual(detail.item.acceptance, "A downloaded receipt stays readable.")
        XCTAssertEqual(detail.item.severity, "high")
        XCTAssertEqual(detail.item.worker, "Receipt repair")
        XCTAssertEqual(detail.item.tags, ["receipt", "images"])
        XCTAssertEqual(detail.item.rev, 7)
        let fields = try XCTUnwrap(detail.item.fields)
        XCTAssertEqual(fields["where"], "src/fixture/receipt.ts:42")
        XCTAssertEqual(fields["why"], "The preview replaces the original")
        XCTAssertEqual(fields["userSees"], "Text becomes blurred")
        XCTAssertEqual(fields["production"], "true")
        XCTAssertEqual(fields["cost"], "4")
        XCTAssertEqual(fields["optional"], "")
        XCTAssertEqual(fields["measured"], "Height: 80, Width: 120")
        XCTAssertNil(fields["remind"], "reminders have their own section")
        XCTAssertEqual(detail.item.reminders, [WorkReminder(at: "2026-12-01T09:00:00Z", label: "Check again")])
        XCTAssertEqual(detail.members?.map(\.ref), ["w_child0001"])
        XCTAssertEqual(detail.members?.first?.slot, "t1")

        XCTAssertEqual(detail.refs.count, 2)
        let outgoing = try XCTUnwrap(detail.refs.first)
        XCTAssertEqual(outgoing.kind, "spotted-in")
        XCTAssertEqual(outgoing.other, "h_orchard1")
        XCTAssertTrue(outgoing.outgoing)
        XCTAssertEqual(outgoing.byTitle, "Receipt repair")
        XCTAssertEqual(outgoing.id, "out:spotted-in:h_orchard1")
        let incoming = detail.refs[1]
        XCTAssertEqual(incoming.kind, "blocks")
        XCTAssertEqual(incoming.other, "w_blocker01")
        XCTAssertFalse(incoming.outgoing)
        XCTAssertNil(incoming.byTitle)
        XCTAssertEqual(incoming.id, "in:blocks:w_blocker01")

        XCTAssertEqual(detail.pointers.map(\.kind), ["commit", "file", "pr", "url", "future-kind"])
        XCTAssertEqual(detail.pointers.map(\.target), ["abc1234", "src/fixture/receipt.ts:42", "example/project#12",
                                                     "https://example.com/receipt", "opaque-fixture"])
        XCTAssertEqual(detail.pointers.last?.id, "future-kind:opaque-fixture")
        XCTAssertEqual(detail.log.map(\.seq), [7, 6, 5, 4])
        XCTAssertEqual(detail.log.map(\.kind), ["moved", "commented", "logged", "pointed"])
        XCTAssertEqual(detail.log.map(\.actor), ["you", "Receipt repair", "codex", "Receipt repair"])
        XCTAssertEqual(detail.log.map(\.summary), ["The export check passed.", "The original size is preserved.",
                                                 "The first resize still blurred text.", nil])
        let finished = try XCTUnwrap(detail.log.first)
        XCTAssertEqual(finished.action, "finished it")
        XCTAssertEqual(finished.id, 7)
        XCTAssertEqual(detail.log[1].ts.timeIntervalSince(finished.ts), -60, accuracy: 0.001)
    }

    func testOnlyAProofIsReadAsMarkdown() throws {
        let merged = WorkFindFixture.detailJSON.replacingOccurrences(
            of: "The export check passed.", with: "auto: [acme/web#12 was merged](https://example.com/12)")
        let history = try JSONDecoder().decode(WorkItemDetail.self, from: Data(merged.utf8)).history
        XCTAssertEqual(history.filter(\.summaryIsProof).map(\.seq), [7])
        let proof = try XCTUnwrap(history.first { $0.seq == 7 }?.summary)
        let shown = MarkdownContentView.inline(proof, codeBackground: .clear)
        XCTAssertEqual(String(shown.characters), "acme/web#12 was merged", "the mark of the store is no text for a person")
        XCTAssertEqual(shown.runs.compactMap(\.link), [URL(string: "https://example.com/12")])
    }

    func testAnOlderReplyWithoutDetailCollectionsStillDecodes() throws {
        let bytes = Data(#"{"item":{"id":"t_fixture01","title":"Review a question","type":"task","state":"open"}}"#.utf8)
        let detail = try JSONDecoder().decode(WorkItemDetail.self, from: bytes)
        XCTAssertEqual(detail.item.id, "t_fixture01")
        XCTAssertNil(detail.item.project)
        XCTAssertNil(detail.item.fields)
        XCTAssertNil(detail.members)
        XCTAssertEqual(detail.refs, [])
        XCTAssertEqual(detail.pointers, [])
        XCTAssertEqual(detail.log, [])
    }

    func testEverySearchWordMustMatchAWordPrefix() {
        let images = WorkFilter.Row(ref: "w_images001", title: "The widget inbox overview shows blurred images", type: "bug", state: "spotted")
        let count = WorkFilter.Row(ref: "w_count0001", title: "Inbox count", type: "bug", state: "spotted")
        XCTAssertTrue(WorkFilter(text: "inbox imag").matches(images))
        XCTAssertFalse(WorkFilter(text: "inbox imag").matches(count))
        XCTAssertFalse(WorkFilter(text: "box").matches(count), "a suffix is not a word prefix")
        XCTAssertTrue(WorkFilter(text: "INBOX, IMÁG").matches(images))
    }

    func testSearchIncludesRefTypeWorkerAndAdditionalFields() {
        let row = WorkFilter.Row(ref: "h_fixture01:t2", title: "Preserve the original", type: "cleanup", state: "active",
                                 worker: "codex abcd1234", text: ["src/fixture/receipt.ts:42", "Café preview", "t2"])
        for query in ["h_fixture01:t2", "clean", "abcd", "receipt", "CAFE", "t2", "pres orig"] {
            XCTAssertTrue(WorkFilter(text: query).matches(row), "missing search field for \(query)")
        }
        XCTAssertFalse(WorkFilter(text: "receipt missing").matches(row))
    }

    func testTheDefaultFilterKeepsTheExistingOpenSpottedAndReopenedRows() {
        XCTAssertFalse(WorkFilter.default.isActive)
        XCTAssertEqual(WorkFilter.default.states, [.open, .fixed, .spotted, .reopened])
        for state in ["open", "active", "spotted", "reopened", "done", "dropped"] {
            let row = WorkFilter.Row(ref: "w_state0001", title: "State fixture", type: "task", state: state)
            XCTAssertEqual(WorkFilter.default.matches(row), ["open", "active", "spotted", "reopened"].contains(state), state)
        }
        let snapshot = WorkFindFixture.snapshot
        let visible = WorkItemsProjection(snapshot: snapshot).visibleRefs
        let expected = snapshot.containers.map(\.ref) + snapshot.containers.flatMap(\.members).map(\.ref)
            + snapshot.spotted.map(\.ref) + snapshot.reopened.map(\.ref)
        let expanded = WorkItemsProjection(snapshot: snapshot, expanded: Set(snapshot.containers.map(\.ref)))
        XCTAssertEqual(Set(expanded.visibleRefs), Set(expected))
        XCTAssertFalse(visible.contains("h_orchard1:t4"))
        XCTAssertEqual(expanded.archive, [])
    }

    func testDoneAloneOnlyShowsDoneRows() {
        let filter = WorkFilter(states: [.done])
        XCTAssertTrue(filter.isActive)
        for state in ["open", "active", "spotted", "reopened", "done", "dropped"] {
            let row = WorkFilter.Row(ref: "w_state0001", title: "State fixture", type: "task", state: state)
            XCTAssertEqual(filter.matches(row), state == "done", state)
        }
        let result = WorkItemsProjection(snapshot: WorkFindFixture.snapshot, filter: filter, index: WorkFindFixture.index)
        XCTAssertEqual(Set(result.archive.map(\.ref)), ["w_finished1", "h_orchard1:t4"])
        XCTAssertEqual(result.containers.count, 0)
        XCTAssertEqual(result.reopened.count, 0)
        XCTAssertEqual(result.spottedGroups.count, 0)
    }

    func testFacetsCombineAndMineExcludesAnAgentClaim() {
        let row = WorkFilter.Row(ref: "w_facets001", title: "Repair the export", type: "bug", state: "open", severity: "high")
        XCTAssertTrue(WorkFilter(types: ["bug"], severities: ["high"], mine: true).matches(row))
        XCTAssertFalse(WorkFilter(types: ["task"]).matches(row))
        XCTAssertFalse(WorkFilter(severities: ["low"]).matches(row))
        var claimed = row
        claimed.worker = "codex abcd1234"
        XCTAssertFalse(WorkFilter(mine: true).matches(claimed))
        XCTAssertTrue(WorkFilter.default.matches(claimed))
        for worker in ["hub ?", "unknown ?", "human ?"] {
            claimed.worker = worker
            XCTAssertTrue(WorkFilter(mine: true).matches(claimed), worker)
        }
        claimed.worker = "hub abcd1234"
        XCTAssertFalse(WorkFilter(mine: true).matches(claimed))
    }

    func testMineUsesKnownOwnershipAndAHiddenTriageRowsFieldsRemainSearchable() {
        let container = WorkContainerValue(ref: "h_orchard1", type: "handoff", state: "active",
                                           title: "Check the checkout", open: 0, total: 0, members: [])
        let triage = WorkTriageValue(ref: "w_stalled1", group: "active-worker-gone", type: "task",
                                    state: "active", title: "Review the receipt", why: "The thumbnail expired")
        let snapshot = WorkSnapshotValue(project: "Orchard", containers: [container], triage: [triage])
        var indexedContainer = WorkRowValue(ref: container.ref, state: container.state, type: container.type,
                                           worker: "helper ab123456", title: container.title)
        let mine = WorkFilter(mine: true)
        XCTAssertTrue(WorkItemsProjection(snapshot: snapshot, filter: mine).containers.isEmpty)
        XCTAssertTrue(WorkItemsProjection(snapshot: snapshot, filter: mine, index: [indexedContainer]).containers.isEmpty)
        indexedContainer.worker = "hub ?"
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot, filter: mine, index: [indexedContainer]).containers.map(\.ref), [container.ref])
        let row = WorkRowValue(ref: triage.ref, state: triage.state, type: triage.type, title: triage.title)
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot, filter: .init(text: "thumbnail"), index: [row]).other, [row])
    }

    func testUppercaseReferenceMatchesOnlyItsItem() {
        let filter = WorkFilter(text: "W_ABCD1234")
        let target = WorkFilter.Row(ref: "w_abcd1234", title: "Find work by ref", type: "task", state: "open")
        let mention = WorkFilter.Row(ref: "w_other001", title: "See w_abcd1234", type: "task", state: "open")
        XCTAssertEqual(filter.fullRef, target.ref)
        XCTAssertTrue(filter.matches(target))
        // One row still matches a mention (the fallback when the item is not loaded); the list keeps only the item.
        XCTAssertTrue(filter.matches(mention))
        let snapshot = WorkSnapshotValue(project: "Orchard", containers: [], triage: [
            WorkTriageValue(ref: mention.ref, group: "spotted", type: "task", state: "spotted", title: mention.title),
            WorkTriageValue(ref: target.ref, group: "spotted", type: "task", state: "spotted", title: target.title),
        ])
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot, filter: filter).visibleRefs, [target.ref])
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot, filter: WorkFilter(text: "w_abcd1234")).visibleRefs,
                       [target.ref])
        XCTAssertEqual(WorkFilter(text: "H_ABCD1234:T5").fullRef, "h_abcd1234:T5")
    }

    func testArchivedIndexRowUsesItsOwnStateAndTheTriageSearchText() {
        let ref = "w_filing01"
        let stale = WorkTriageValue(ref: ref, group: "reopened-no-worker", type: "task", state: "reopened",
                                   title: "File the receipt", why: "The export timed out")
        let snapshot = WorkSnapshotValue(project: "Orchard", containers: [], triage: [stale])
        let closed = WorkRowValue(ref: ref, state: "done", type: "task", title: "File the receipt")
        let filter = WorkFilter(text: "timed", states: [.done])
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot, filter: filter, index: [closed]).archive, [closed])
        XCTAssertTrue(WorkFilter(severities: ["high"]).requiresIndex)
    }

    @MainActor
    func testDeactivationDiscardsABlockedDetailAndActivationReadsItAgain() async {
        let source = WorkFindSource()
        let model = WorkScreenModel(source: source)
        model.activate()
        await settle { model.snapshot != nil }
        let ref = "w_delayed1"
        source.delayedRef = ref
        model.select(ref)
        await settle { source.delayedDetail != nil }
        model.deactivate()
        source.finishDelayed()
        await settle { source.delayedReturned }
        XCTAssertNil(model.itemDetail)
        XCTAssertFalse(model.isLoading)
        source.delayedRef = nil
        model.activate()
        defer { model.deactivate() }
        await settle { model.itemDetail?.item.id == ref }
        XCTAssertEqual(source.detailRefs, [ref, ref])
    }

    @MainActor
    func testMineLoadsOwnershipAndChangesDoNotStarveTheIndexOrAnOpenList() async {
        let source = WorkFindSource()
        let model = WorkScreenModel(source: source, reloadInterval: 0.02, settle: 0.01)
        model.activate()
        defer { source.heldIndex?.resume(); model.deactivate() }
        await settle { model.snapshot != nil }
        model.select("w_fixture01")
        await settle { model.itemDetail?.item.id == "w_fixture01" && !model.isLoading }
        source.holdNextIndex = true
        model.filter = WorkFilter(mine: true)
        await settle { source.heldIndex != nil }
        XCTAssertEqual(source.listedProjects, ["Orchard"])
        source.additionalTriage = [.init(ref: "w_new00001", group: "spotted", type: "bug", state: "spotted", title: "New work")]
        let reloads = model.changeReloads
        source.tick()
        await settle { model.changeReloads > reloads && model.snapshot?.spotted.contains { $0.ref == "w_new00001" } == true }
        XCTAssertEqual(source.listedProjects, ["Orchard"])
        source.heldIndex?.resume()
        await settle { source.listedProjects.count == 2 && !model.indexLoading }
        XCTAssertEqual(model.itemDetail?.item.id, "w_fixture01")
        XCTAssertFalse(model.index.isEmpty)
    }

    @MainActor
    func testFailedSavesAndLaterEditsKeepTheirOwnDraft() async throws {
        let drafts = WorkItemInspectorDrafts()
        let key = WorkItemInspectorDrafts.Key(ref: "w_receipt1", purpose: "finish")
        let text = drafts.binding(key)
        text.wrappedValue = "Archive read back"
        let saving = try XCTUnwrap(drafts.submit(key) { submitted in
            XCTAssertEqual(submitted, "Archive read back")
            return true
        })
        XCTAssertNil(drafts.submit(key) { _ in XCTFail("Duplicate write"); return true })
        text.wrappedValue = "Second proof"
        _ = await saving.value
        XCTAssertEqual(text.wrappedValue, "Second proof")
        let failed = try XCTUnwrap(drafts.submit(key) { _ in false })
        let ok = await failed.value
        XCTAssertFalse(ok)
        XCTAssertEqual(text.wrappedValue, "Second proof")
        let retried = try XCTUnwrap(drafts.submit(key) { _ in true })
        _ = await retried.value
        XCTAssertEqual(text.wrappedValue, "")
    }

    func testAFullRefRanksBeforeAnIncidentalTextMatch() {
        let exact = WorkFilter.Row(ref: "w_target01", title: "Receipt repair", type: "bug", state: "spotted")
        let incidental = WorkFilter.Row(ref: "w_other001", title: "Recheck w_target01 after export", type: "task", state: "spotted")
        let filter = WorkFilter(text: "w_target01")
        XCTAssertTrue(filter.matches(exact))
        XCTAssertTrue(filter.matches(incidental))
        XCTAssertLessThan(filter.rank(exact), filter.rank(incidental))
        let snapshot = WorkSnapshotValue(project: "Orchard", containers: [], triage: [
            WorkTriageValue(ref: incidental.ref, group: "spotted", type: "task", state: "spotted", title: incidental.title),
            WorkTriageValue(ref: exact.ref, group: "spotted", type: "bug", state: "spotted", title: exact.title),
        ])
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot, filter: filter).visibleRefs.first, exact.ref)
        let archiveHit = WorkRowValue(ref: exact.ref, state: "done", type: "bug", title: exact.title)
        let onlyMention = WorkSnapshotValue(project: "Orchard", containers: [], triage: [snapshot.triage[0]])
        let acrossSections = WorkItemsProjection(snapshot: onlyMention, filter: filter, index: [archiveHit])
        XCTAssertEqual(acrossSections.visibleRefs, [exact.ref])
        XCTAssertEqual(acrossSections.archive.map(\.ref), [exact.ref])
    }

    func testTextSearchIncludesArchivedRowsWithoutShowingUnrelatedArchive() {
        let result = WorkItemsProjection(snapshot: WorkFindFixture.snapshot, filter: WorkFilter(text: "invoice imag"),
                                         index: WorkFindFixture.index)
        XCTAssertEqual(result.archive.map(\.ref), ["w_finished1"])
        XCTAssertTrue(WorkFilter(text: "invoice").requiresIndex)
        XCTAssertTrue(WorkFilter(states: [.dropped]).requiresIndex)
        XCTAssertFalse(WorkFilter.default.requiresIndex)
    }

    @MainActor
    private func settle(file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(3)
        while !condition() && Date() < deadline { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), "the fixture load did not settle", file: file, line: line)
    }

    @MainActor
    func testTheModelReadsTheIndexOnDemandCachesDetailsAndRejectsAnOlderSelection() async {
        let source = WorkFindSource()
        let model = WorkScreenModel(source: source, reloadInterval: 0.02, settle: 0.01)
        model.activate()
        defer { source.finishDelayed(); model.deactivate() }
        await settle { model.snapshot != nil && !model.isLoading }
        XCTAssertEqual(source.listedProjects, [], "the default pane needs only tree and triage")

        model.filter = WorkFilter(text: "invoice")
        await settle { !model.indexLoading && !model.index.isEmpty }
        XCTAssertEqual(source.listedProjects, ["Orchard"])
        model.filter = WorkFilter(text: "images")
        model.loadIndexIfNeeded()
        XCTAssertEqual(source.listedProjects, ["Orchard"], "another query reuses the project index")

        source.tick()
        await settle { source.listedProjects.count == 2 && !model.indexLoading }
        XCTAssertEqual(source.listedProjects, ["Orchard", "Orchard"], "a store change invalidates the index")
        model.project = "Meadow"
        await settle { model.snapshot?.project == "Meadow" && !model.isLoading }
        XCTAssertEqual(model.filter, .default)
        XCTAssertEqual(model.index, [])
        XCTAssertEqual(source.listedProjects.count, 2)
        model.filter = WorkFilter(states: [.done])
        await settle { source.listedProjects.last == "Meadow" && !model.indexLoading }
        XCTAssertTrue(model.index.allSatisfy { $0.project == "Meadow" })

        model.project = WorkFindFixture.project
        await settle { model.snapshot?.project == WorkFindFixture.project && !model.isLoading }
        model.select("w_cached01")
        await settle { model.itemDetail?.item.id == "w_cached01" && !model.isLoading }
        model.select("w_cached02")
        await settle { model.itemDetail?.item.id == "w_cached02" && !model.isLoading }
        model.select("w_cached01")
        XCTAssertEqual(model.itemDetail?.item.id, "w_cached01", "a cached detail is available in the selection frame")
        XCTAssertEqual(source.detailRefs.filter { $0 == "w_cached01" }.count, 1)
        source.tick()
        await settle { source.detailRefs.filter { $0 == "w_cached01" }.count == 2 && !model.isLoading }

        source.delayedRef = "w_slow0001"
        model.select("w_slow0001")
        await settle { source.delayedDetail != nil }
        model.select("w_latest01")
        await settle { model.itemDetail?.item.id == "w_latest01" && !model.isLoading }
        source.finishDelayed()
        await settle { source.delayedReturned }
        XCTAssertEqual(model.selection, "w_latest01")
        XCTAssertEqual(model.itemDetail?.item.id, "w_latest01", "an earlier reply cannot replace the current selection")
    }

    func testFilterFiveThousandRowsPerformance() {
        let rows = (0..<5_000).map { number in
            WorkFilter.Row(ref: "w_perf\(number)", title: number.isMultiple(of: 10) ? "Inbox images need a preview" : "Inbox count needs a label",
                           type: "task", state: "open", text: ["src/fixture/view\(number).ts", "A generated observation"])
        }
        let filter = WorkFilter(text: "inbox imag")
        var matched = 0
        measure { matched = rows.filter { filter.matches($0) }.count }
        XCTAssertEqual(matched, 500)
    }

    @MainActor
    func testTheInspectorKeepsAMovedItemUntilTheReaderFollowsIt() async {
        let source = WorkFindSource()
        let model = WorkScreenModel(source: source, reloadInterval: 0.02, settle: 0.01)
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        let ref = WorkFindFixture.basketTaskRef
        model.select(ref)
        await settle { model.itemDetail?.item.id == ref }
        source.itemProject = "Meadow"
        source.tick()
        await settle { model.movedFrom == WorkFindFixture.project && model.itemDetail?.item.project == "Meadow" }
        XCTAssertEqual(model.project, WorkFindFixture.project)
        model.openMovedItem()
        await settle { model.project == "Meadow" && model.snapshot?.project == "Meadow" && !model.isLoading }
        XCTAssertEqual(model.selection, ref)
        XCTAssertNil(model.movedFrom)
        source.writeOutcome = .init(ok: false, message: "Could not save this comment")
        let saved = await model.write(.comment(ref: ref, text: "Keep the draft for retry"))
        XCTAssertFalse(saved)
        // The notice carries the screen's own words; the service's reason is in the failure details.
        XCTAssertEqual(model.notice?.ok, false)
        XCTAssertEqual(model.notices.last?.ref, ref)
        XCTAssertEqual(model.notices.last?.failure?.log, source.writeOutcome?.message)
        XCTAssertEqual(model.itemDetail?.item.id, ref)
        XCTAssertTrue(model.pending.isEmpty)
    }

    @MainActor
    func testReturningToWorkRefreshesTheSelectedItemAfterTimeAway() async {
        let source = WorkFindSource()
        let screen = WorkScreenModel(source: source)
        screen.activate()
        defer { screen.deactivate() }
        await settle { screen.snapshot != nil }
        screen.select(WorkFindFixture.basketTaskRef)
        await settle { screen.itemDetail != nil && !screen.isLoading }
        screen.deactivate()
        screen.activate()
        await settle { source.detailRefs.count == 2 && !screen.isLoading }
        XCTAssertEqual(screen.selection, WorkFindFixture.basketTaskRef)
    }
}

@MainActor
private final class WorkFindRenderInput {
    let snapshot: WorkSnapshotValue
    let index: [WorkRowValue]
    var filter: WorkFilter = .default
    var expanded: Set<String> = []
    var collapsed: Set<String> = []

    init(snapshot: WorkSnapshotValue = WorkFindFixture.snapshot,
         index: [WorkRowValue] = WorkFindFixture.index) {
        self.snapshot = snapshot
        self.index = index
    }

    func change(_ value: WorkFilter) {
        if filter != value { collapsed = [] }
        filter = value
    }

    func clear() { change(.default) }

    var projection: WorkItemsProjection {
        WorkItemsProjection(snapshot: snapshot, filter: filter, index: index,
                            expanded: expanded, collapsed: collapsed)
    }

    var view: some View {
        let projected = projection
        return VStack(alignment: .leading, spacing: 0) {
            WorkFindBar(filter: Binding(get: { self.filter }, set: { self.change($0) }),
                        matchedCount: projected.matchedCount, totalCount: projected.totalCount,
                        onClear: clear, onSubmit: {})
            Divider()
            WorkItemsView(snapshot: snapshot, projection: projected, filter: filter,
                          selection: nil, pending: [], indexLoading: false, indexFailure: nil,
                          select: { _ in }, toggleExpansion: { ref, opens in
                              if opens {
                                  self.expanded.insert(ref)
                                  self.collapsed.remove(ref)
                              } else {
                                  self.expanded.remove(ref)
                                  self.collapsed.insert(ref)
                              }
                          }, showMore: {}, clearFilters: clear, retryIndex: {}, perform: { _ in true })
                .padding(12)
            Spacer(minLength: 0)
        }
        .background(Color.black)
        .environment(\.colorScheme, .dark)
    }
}

@MainActor
extension WorkFindTests {
    func testFindRendersTheFixtureBasketDoneAndClearRestoresTheFirstText() throws {
        let input = WorkFindRenderInput()
        // The rows are one line each beside an inspector, so 1000 pt holds the list. The accurate recognizer found no
        // text at all in a 1500 pt picture whose lower third was empty.
        let size = CGSize(width: 1000, height: 1000)
        let (window, rawHost) = HostedShot.host(input.view, size: size)
        defer { window.close() }
        let host = try XCTUnwrap(rawHost as? NSHostingView<AnyView>)

        func draw(_ name: String? = nil) throws -> String {
            host.rootView = AnyView(input.view.frame(width: size.width, height: size.height, alignment: .topLeading))
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
            let image = try XCTUnwrap(bitmap.cgImage)
            if let name, let folder = ProcessInfo.processInfo.environment["WIDGET_SHOTS"] {
                let directory = URL(fileURLWithPath: folder, isDirectory: true)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: directory.appendingPathComponent(name + ".png"))
            }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: image, with: request)
            let lines = (request.results ?? []).compactMap { result in
                result.topCandidates(1).first.map { (text: $0.string, y: result.boundingBox.midY, x: result.boundingBox.minX) }
            }.sorted { left, right in
                if abs(left.y - right.y) > 0.004 { return left.y > right.y }
                return left.x < right.x
            }.map(\.text)
            XCTAssertFalse(lines.isEmpty, "The offscreen capture must contain readable text")
            return lines.joined(separator: "\n")
        }

        let first = try draw("work-find-before")
        for expected in ["Find items by words or ref", "Prepare the autumn release", "Improve account settings",
                         "Make delivery times clear", "Spotted", "Review orchard item 9",
                         "Restore the delivery reminder", "Check the empty receipt again"] {
            XCTAssertTrue(first.contains(expected), "Missing \(expected) in:\n\(first)")
        }
        XCTAssertFalse(first.contains("Clear filters"), first)
        XCTAssertFalse(first.contains("Done and dropped"), first)

        func editableField(in view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap { editableField(in: $0) }.first
        }
        let field = try XCTUnwrap(editableField(in: host))
        XCTAssertTrue(window.makeFirstResponder(field))
        let editor = try XCTUnwrap(field.currentEditor() as? NSTextView)
        editor.insertText("basket", replacementRange: editor.selectedRange())
        _ = window.makeFirstResponder(nil)
        let typed = Date().addingTimeInterval(2)
        while input.filter.text != "basket" && Date() < typed {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertEqual(input.filter.text, "basket")
        let basket = try draw("work-find-after")
        for expected in ["basket", "Keep a basket after checkout", "1 of 4 tasks match",
                         "No match in Spotted", "No match in Reopened", "Clear filters"] {
            XCTAssertTrue(basket.contains(expected), "Missing \(expected) in:\n\(basket)")
        }
        for hidden in ["Improve account settings", "Make delivery times clear", "Read the release checklist",
                       "Review orchard item 9", "Restore the delivery reminder", "Repair archived invoice images"] {
            XCTAssertFalse(basket.contains(hidden), "Unexpected \(hidden) in:\n\(basket)")
        }
        XCTAssertEqual(input.projection.containers.map(\.ref), [WorkFindFixture.basketRef])
        XCTAssertTrue(try XCTUnwrap(input.projection.containers.first).isExpanded)

        input.change(WorkFilter(states: [.done]))
        let done = try draw()
        for expected in ["State: Done", "Done and dropped", "Repair archived invoice images", "Write release notes"] {
            XCTAssertTrue(done.contains(expected), "Missing \(expected) in:\n\(done)")
        }
        for hidden in ["Handoffs and epics", "Spotted", "Reopened, nobody working", "Prepare the autumn release",
                       "Keep a basket after checkout", "Add a seasonal greeting", "Review orchard item 9"] {
            XCTAssertFalse(done.contains(hidden), "Unexpected \(hidden) in:\n\(done)")
        }

        // This is the same callback passed to the production bar and the list's Clear filters button.
        input.clear()
        let restored = try draw()
        XCTAssertEqual(restored, first, "Clearing every facet restores the first rendering's complete drawn text")
    }

    func testOneFilterChangeAndRenderWithOneHundredOpenRowsPerformance() throws {
        let rows = (0..<100).map { number in
            WorkRowValue(ref: "h_render01:t\(number)", state: "open", type: "task",
                         title: number.isMultiple(of: 2) ? "Keep basket item \(number)" : "Read receipt item \(number)",
                         slot: "t\(number)")
        }
        let snapshot = WorkSnapshotValue(project: WorkFindFixture.project, containers: [
            WorkContainerValue(ref: "h_render01", type: "handoff", state: "open", title: "Prepare the fixture release",
                               open: 100, total: 100, members: rows),
        ], triage: [])
        let input = WorkFindRenderInput(snapshot: snapshot, index: [])
        input.expanded = ["h_render01"]
        let size = CGSize(width: 1000, height: 900)
        let (window, rawHost) = HostedShot.host(input.view, size: size)
        defer { window.close() }
        let host = try XCTUnwrap(rawHost as? NSHostingView<AnyView>)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        _ = try XCTUnwrap(HostedShot.bitmap(host))
        var iteration = 0
        var lastImage: CGImage?
        var renderFailure: Error?

        // XCTest reports wall time for a changed query, projection, view update, layout and drawing.
        // OCR, file output, host construction and fixed settling waits are outside the measured block.
        // Compare the reported mean with P2's 16 ms target and 50 ms debounce decision threshold.
        measure {
            iteration += 1
            input.change(WorkFilter(text: iteration.isMultiple(of: 2) ? "basket" : "receipt"))
            host.rootView = AnyView(input.view.frame(width: size.width, height: size.height, alignment: .topLeading))
            host.layoutSubtreeIfNeeded()
            do {
                let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
                lastImage = try XCTUnwrap(bitmap.cgImage)
            } catch { renderFailure = error }
        }
        XCTAssertNil(renderFailure)
        let image = try XCTUnwrap(lastImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        let expected = iteration.isMultiple(of: 2) ? "Keep basket item" : "Read receipt item"
        let hidden = iteration.isMultiple(of: 2) ? "Read receipt item" : "Keep basket item"
        XCTAssertTrue(drawn.contains(expected), drawn)
        XCTAssertFalse(drawn.contains(hidden), drawn)
        XCTAssertEqual(input.projection.containers.first?.matchingCount, 50)
    }
}

@MainActor
extension WorkFindTests {
    func testArrowSelectionTraversesOnlyMatchingVisibleRowsAndStopsAtTheEnds() async {
        let model = WorkScreenModel(source: WorkFindSource())
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        model.filter.text = "basket"
        let rows = [WorkFindFixture.basketRef, WorkFindFixture.basketTaskRef]
        XCTAssertEqual(model.visibleRefs, rows)
        model.moveSelection(1)
        XCTAssertEqual(model.selection, rows.first)
        model.moveSelection(-1)
        XCTAssertEqual(model.selection, rows.first)
        model.moveSelection(1)
        XCTAssertEqual(model.selection, rows.last)
        model.moveSelection(1)
        XCTAssertEqual(model.selection, rows.last)
        model.moveSelection(-1)
        XCTAssertEqual(model.selection, rows.first)
        model.toggleContainer(WorkFindFixture.basketRef)
        XCTAssertEqual(model.visibleRefs, [WorkFindFixture.basketRef])
    }

    func testAWorkRouteRevealsTheItemAndExplainsAReset() async {
        let model = WorkScreenModel(source: WorkFindSource())
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        model.filter = WorkFilter(text: "unrelated", types: ["feature"], mine: true)
        await settle { !model.indexLoading }
        model.openItem(WorkFindFixture.basketTaskRef)
        await settle { model.visibleRefs.contains(WorkFindFixture.basketTaskRef) }
        XCTAssertEqual(model.filter, .default)
        XCTAssertEqual(model.filterNotice, "Filter cleared to show " + WorkFindFixture.basketTaskRef)
        XCTAssertEqual(model.selection, WorkFindFixture.basketTaskRef)
        model.closeItem()
        model.openItem("w_finished1")
        await settle { model.visibleRefs.contains("w_finished1") }
        XCTAssertEqual(model.selection, "w_finished1")
        XCTAssertEqual(model.filter.states, [.done])
    }

    func testAFullRefOfAnotherProjectSaysWhereTheItemIs() async {
        let source = WorkFindSource()
        let model = WorkScreenModel(source: source)
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        source.itemProject = "Meadow"
        model.filter = WorkFilter(text: "W_FARAWAY1", states: [])
        await settle { model.foundElsewhere != nil }
        XCTAssertEqual(model.foundElsewhere?.item.id, "w_faraway1")
        XCTAssertEqual(model.foundElsewhere?.item.project, "Meadow")
        XCTAssertEqual(model.results?.matchedCount, 0)
        model.filter.text = "faraway words"
        XCTAssertNil(model.foundElsewhere)
        source.itemProject = WorkFindFixture.project
        model.filter.text = WorkFindFixture.basketRef
        await settle { source.detailRefs.contains(WorkFindFixture.basketRef) }
        await Task.yield()
        XCTAssertNil(model.foundElsewhere)
    }

    func testAnOpenItemWithNoParentAndNoChildrenIsInThePlanTree() {
        func node(_ ref: String, _ type: String, _ state: String) -> WorkOutlineNodeValue {
            WorkOutlineNodeValue(ref: ref, state: state, type: type, title: ref, project: WorkFindFixture.project)
        }
        let plan = WorkItemsProjection.planNodes([
            node("w_looseopn", "task", "open"), node("w_loosespt", "bug", "spotted"),
            node("w_loosefix", "task", "fixed"), node("h_handoff1", "handoff", "open"), node("w_anepic01", "epic", "open"),
        ])
        XCTAssertEqual(plan.map(\.ref), ["w_looseopn", "w_anepic01"])
    }
}


/// Phase 2 of the Work follow-ups in the list: snoozed items leave it until shown, the "Assigned to me" filter, and the
/// rows that something blocks.
extension WorkFindTests {
    private var snoozedSnapshot: WorkSnapshotValue {
        var snapshot = WorkFindFixture.snapshot
        snapshot.snoozed = ["w_spotted1": "2026-12-15", "h_orchard2:t1": "2026-12-20T09:00"]
        return snapshot
    }

    func testSnoozedItemsLeaveTheListUntilShownAndAFullRefStillFindsOne() {
        let snapshot = snoozedSnapshot
        let hidden = WorkItemsProjection(snapshot: snapshot, expanded: Set(snapshot.containers.map(\.ref)))
        XCTAssertFalse(hidden.visibleRefs.contains("w_spotted1"))
        XCTAssertFalse(hidden.visibleRefs.contains("h_orchard2:t1"))
        XCTAssertTrue(hidden.visibleRefs.contains("w_spotted2"))
        XCTAssertTrue(hidden.visibleRefs.contains("h_orchard2"), "the handoff stays; only its snoozed task leaves")

        let showing = WorkFilter(showsSnoozed: true)
        XCTAssertFalse(showing.isActive, "showing the snoozed items is a view choice, not a find")
        XCTAssertFalse(showing.requiresIndex)
        let shown = WorkItemsProjection(snapshot: snapshot, filter: showing, expanded: Set(snapshot.containers.map(\.ref)))
        XCTAssertTrue(shown.visibleRefs.contains("w_spotted1"))
        XCTAssertTrue(shown.visibleRefs.contains("h_orchard2:t1"))
        XCTAssertEqual(shown.marks(for: "w_spotted1").snoozedUntil, "2026-12-15")
        XCTAssertNil(shown.marks(for: "w_spotted2").snoozedUntil)

        let byRef = WorkItemsProjection(snapshot: snapshot, filter: WorkFilter(text: "w_spotted1"))
        XCTAssertEqual(byRef.spotted.map(\.ref), ["w_spotted1"], "a pasted full ref finds a snoozed item")
        XCTAssertEqual(WorkFindBar.snoozedWords(1, shown: false), "One snoozed item is hidden until its day.")
        XCTAssertEqual(WorkFindBar.snoozedWords(2, shown: false), "2 snoozed items are hidden until their day.")
        XCTAssertEqual(WorkFindBar.snoozedWords(2, shown: true), "2 snoozed items are shown.")
    }

    func testAParentWhoseRowsBelowAreAllSnoozedHasNothingToOpen() {
        let outline = WorkOutlineValue(project: "Orchard", nodes: [
            WorkOutlineNodeValue(ref: "w_parent01", type: "epic", title: "Plan the harvest", project: "Orchard", children: 1),
            WorkOutlineNodeValue(ref: "w_child001", title: "Book the pickers", project: "Orchard", parent: "w_parent01",
                                 key: "w_parent01>w_child001", above: "w_parent01", via: "parent", depth: 1),
        ])
        var snapshot = WorkSnapshotValue(project: "Orchard", containers: [], triage: [])
        snapshot.snoozed = ["w_child001": "2026-12-15"]
        let hidden = WorkItemsProjection(snapshot: snapshot, outline: outline)
        XCTAssertEqual(hidden.outline.map(\.ref), ["w_parent01"])
        XCTAssertEqual(hidden.outline.first?.isExpandable, false)
        let shown = WorkItemsProjection(snapshot: snapshot, filter: WorkFilter(showsSnoozed: true), outline: outline)
        XCTAssertEqual(shown.outline.map(\.ref), ["w_parent01", "w_child001"])
        XCTAssertEqual(shown.outline.first?.isExpandable, true)
    }

    func testAssignedToMeKeepsTheOwnersItemsAndReadsATriageRowsAssigneeFromTheIndex() {
        let filter = WorkFilter(assignedToMe: true)
        XCTAssertTrue(filter.isActive)
        XCTAssertTrue(filter.requiresIndex, "a triage row carries no assignee; the index does")
        var row = WorkFilter.Row(ref: "w_assign01", title: "Wire the count", type: "task", state: "open", assignee: "owner")
        XCTAssertTrue(filter.matches(row))
        XCTAssertTrue(WorkFilter(mine: true, assignedToMe: true).matches(row))
        row.assignee = "alice"
        XCTAssertFalse(filter.matches(row))
        row.assignee = nil
        XCTAssertFalse(filter.matches(row))
        XCTAssertTrue(WorkFilter.default.matches(row))

        let snapshot = WorkFindFixture.snapshot
        let index = [WorkRowValue(ref: "w_spotted3", state: "spotted", type: "bug", title: "Review orchard item 3",
                                  assignee: "Owner"),
                     WorkRowValue(ref: "w_spotted4", state: "spotted", type: "idea", title: "Review orchard item 4",
                                  assignee: "alice")]
        let result = WorkItemsProjection(snapshot: snapshot, filter: filter, index: index)
        XCTAssertEqual(result.spotted.map(\.ref), ["w_spotted3"])
        XCTAssertTrue(result.containers.isEmpty)
    }

    func testABlockedRowCountsTheStoreAndTheOutsideBlockers() {
        let outline = WorkOutlineValue(project: "Orchard", nodes: [
            WorkOutlineNodeValue(ref: "w_blocked1", title: "Ship the label", project: "Orchard", blockedBy: 1, outsideBlockers: 1),
            WorkOutlineNodeValue(ref: "w_free0001", title: "Print the label", project: "Orchard", blockedBy: 0),
        ])
        var snapshot = WorkFindFixture.snapshot
        snapshot.containers[1].members[0].outsideBlockers = 2
        let result = WorkItemsProjection(snapshot: snapshot, outline: outline)
        XCTAssertEqual(result.marks(for: "w_blocked1").blocks, WorkRowBlocks(inside: 1, outside: 1))
        XCTAssertEqual(result.marks(for: "w_blocked1").blocks?.words, "Blocked by 1 item and 1 outside blocker")
        XCTAssertNil(result.marks(for: "w_free0001").blocks)
        XCTAssertEqual(result.marks(for: "h_orchard2:t1").blocks?.words, "Blocked by 2 outside blockers")
        XCTAssertEqual(result.marks(for: ["h_orchard2:t1", "w_free0001"]).keys.sorted(), ["h_orchard2:t1"])
    }

    func testTheSprintLineSaysItsDaysAndWhenItEnds() {
        let sprint = WorkSprintValue(id: "s_fixture1", name: "Sprint 50", start: "2026-12-08", end: "2026-12-19")
        let day = { (date: Int) in Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: date, hour: 15)) ?? Date() }
        XCTAssertEqual(WorkSprintLine.words(sprint, now: day(10)), "Dec 8 to Dec 19 · ends in 9 days")
        XCTAssertEqual(WorkSprintLine.words(sprint, now: day(18)), "Dec 8 to Dec 19 · ends tomorrow")
        XCTAssertEqual(WorkSprintLine.words(sprint, now: day(19)), "Dec 8 to Dec 19 · last day today")
    }
}

@MainActor
extension WorkFindTests {
    /// The find bar drawn off screen at a wide and a narrow width: the "Assigned to me" check, the sprint line and the
    /// quiet count of snoozed items with its control.
    func testTheFindBarDrawsAssignedToMeTheSprintAndTheSnoozedCount() throws {
        let sprint = WorkSprintValue(id: "s_fixture1", name: "Sprint 50", start: "2026-12-08", end: "2026-12-19")
        for width in [740.0, 320.0] {
            var filter = WorkFilter.default
            let bar = WorkFindBar(filter: Binding(get: { filter }, set: { filter = $0 }), matchedCount: 3, totalCount: 9,
                                  snoozedCount: 2, sprint: sprint, onClear: {}, onSubmit: {})
                .frame(width: width, alignment: .topLeading)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
            let (window, host) = HostedShot.host(bar, size: CGSize(width: width, height: 220))
            defer { window.close() }
            RunLoop.main.run(until: Date().addingTimeInterval(0.15))
            host.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
            if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
                let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("work-findbar-\(Int(width)).png"))
            }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
            let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
            for expected in ["Mine", "Assigned to me", "Sprint 50", "2 snoozed items are hidden", "Show them"] {
                XCTAssertTrue(drawn.contains(expected), "missing \(expected) at \(width) pt in:\n\(drawn)")
            }
        }
    }

    /// The rows drawn off screen: a blocked task says Blocked, and a shown snoozed task says until when.
    func testTheRowsSayBlockedAndSnoozedUntilADay() throws {
        var snapshot = WorkFindFixture.snapshot
        snapshot.triage = []
        snapshot.containers[1].members[0].outsideBlockers = 1
        snapshot.snoozed = ["h_orchard1:t1": "2026-12-15"]
        let filter = WorkFilter(showsSnoozed: true)
        let projection = WorkItemsProjection(snapshot: snapshot, filter: filter, expanded: Set(snapshot.containers.map(\.ref)))
        let list = WorkItemsView(snapshot: snapshot, projection: projection, filter: filter, selection: nil, pending: [],
                                 select: { _ in }, toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {},
                                 retryIndex: {}, perform: { _ in true })
            .padding(12)
            .frame(width: 720, height: 600, alignment: .topLeading)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let (window, host) = HostedShot.host(list, size: CGSize(width: 720, height: 600))
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
        if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("work-rows-marks.png"))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        for expected in ["Blocked", "Snoozed until Dec 15"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
    }
}

@MainActor
extension WorkFindTests {
    /// The worker facet: the find bar names the worker by its session's title, beside a clear control; a filter with
    /// no worker has no facet.
    func testTheFindBarShowsTheWorkerFacetByName() throws {
        let sessions = [WorkSessionValue(sessionId: "a1b2c3d4-1111-4222-8333-444455556666", harness: "claude-code",
                                         harnessLabel: "Claude Code", title: "Tidy the parser", items: 1)]
        func drawn(_ worker: String?) throws -> String {
            var filter = WorkFilter.default
            filter.worker = worker
            let bar = WorkFindBar(filter: Binding(get: { filter }, set: { filter = $0 }), matchedCount: 1, totalCount: 9,
                                  sessions: sessions, onClear: {}, onSubmit: {})
                .frame(width: 740, alignment: .topLeading)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
            let (window, host) = HostedShot.host(bar, size: CGSize(width: 740, height: 160))
            defer { window.close() }
            RunLoop.main.run(until: Date().addingTimeInterval(0.15))
            host.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
            if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
                let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("work-findbar-worker-\(worker == nil ? "none" : "set").png"))
            }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
            return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        }
        let shown = try drawn("claude-code a1b2c3d4")
        XCTAssertTrue(shown.contains("Worker"), "the facet names what it filters by:\n\(shown)")
        XCTAssertTrue(shown.contains("Tidy the parser"), "the worker reads by its session's title:\n\(shown)")
        XCTAssertFalse(shown.contains("claude-code"), "never by the store's label:\n\(shown)")
        let none = try drawn(nil)
        XCTAssertFalse(none.contains("Tidy the parser"), "no worker, no facet:\n\(none)")
    }
}
