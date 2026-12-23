import ApplicationServices
import Foundation
import XCTest
@testable import SnapshotSupport

/// Elements keyed by a fake pid: `AXUIElementCreateApplication` builds a real, hashable
/// handle without touching the AX server, so the builder is exercised exactly as in production.
private struct FakeNode {
    var role: String
    var subrole: String? = nil
    var attributes: [String: Any] = [:]
    var children: [pid_t] = []
    var actions: [String] = []
    var settable: Bool? = nil
    var frame = CGRect(x: 0, y: 0, width: 100, height: 100)
    var childrenError: AXError? = nil
    /// The element went away during the walk (`VanishedElement`).
    var vanished = false
}

private final class FakeSource: RowSource {
    var nodes: [pid_t: FakeNode] = [:]
    /// Attributes that hold elements, such as the visible rows of a table.
    var parts: [pid_t: [String: [pid_t]]] = [:]
    /// Elements whose children were read.
    var asked: Set<pid_t> = []
    /// Attributes whose read the app does not answer in time.
    var busy: Set<String> = []
    private var handles: [pid_t: AXUIElement] = [:]

    func element(_ pid: pid_t) -> AXUIElement {
        if let handle = handles[pid] {
            return handle
        }
        let handle = AXUIElementCreateApplication(pid)
        handles[pid] = handle
        return handle
    }

    private func answered(_ name: String) throws {
        if busy.contains(name) { throw ObservedTreeError("the app did not answer a read of \(name)") }
    }

    func count(_ element: AXUIElement, _ name: String) throws -> Int? {
        try answered(name)
        return parts[pid(element)]?[name]?.count
    }

    func elements(_ element: AXUIElement, _ name: String, limit: Int) throws -> [AXUIElement] {
        try answered(name)
        return (parts[pid(element)]?[name] ?? []).prefix(limit).map(self.element)
    }

    /// One element is an attribute and no list, as in AppKit, so a list read of it gives nothing.
    func element(_ element: AXUIElement, _ name: String) throws -> AXUIElement? {
        try answered(name)
        return (nodes[pid(element)]?.attributes[name] as? pid_t).map(self.element)
    }

    func pid(_ element: AXUIElement) -> pid_t {
        var value: pid_t = 0
        AXUIElementGetPid(element, &value)
        return value
    }

    func attribute(_ element: AXUIElement, _ name: String) -> Any? {
        guard let node = nodes[pid(element)] else {
            return nil
        }
        switch name {
        case "AXRole": return node.role
        case "AXSubrole": return node.subrole
        case kAXPositionAttribute:
            var point = node.frame.origin
            return AXValueCreate(.cgPoint, &point)
        case kAXSizeAttribute:
            var size = node.frame.size
            return AXValueCreate(.cgSize, &size)
        default: return node.attributes[name]
        }
    }

    func children(of element: AXUIElement) throws -> [AXUIElement] {
        asked.insert(pid(element))
        guard let node = nodes[pid(element)] else {
            return []
        }
        if node.vanished {
            throw VanishedElement()
        }
        if let error = node.childrenError {
            if error == .failure { throw UnreadableChildren(error.rawValue) }
            throw ObservedTreeError("AX tree read failed (\(error.rawValue)); refresh instead of assuming an empty subtree")
        }
        return node.children.map(self.element)
    }

    func actionNames(of element: AXUIElement) -> [String] {
        nodes[pid(element)]?.actions ?? []
    }

    func isValueSettable(_ element: AXUIElement) -> Bool? {
        nodes[pid(element)]?.settable
    }
}

final class ObservedTreeBuilderTests: XCTestCase {
    func testBulkNodesWithoutRolesTriggerFallbackInsteadOfEmptyActionableRows() throws {
        let keys = BulkHierarchyKeys(arrayAttributes:"arrays",maxArrayCount:"max",maxDepth:"depth",returnAttributeErrors:"errors",incomplete:"incomplete",count:"count",error:"error",value:"value")
        let element = AXUIElementCreateApplication(999999)
        var keyCallbacks = kCFTypeDictionaryKeyCallBacks
        var valueCallbacks = kCFTypeDictionaryValueCallBacks
        let dictionary = CFDictionaryCreateMutable(nil, 0, &keyCallbacks, &valueCallbacks)!
        let missing: NSDictionary = ["AXChildren":["value":[]]]
        CFDictionarySetValue(dictionary, Unmanaged.passUnretained(element).toOpaque(), Unmanaged.passUnretained(missing).toOpaque())
        let source = BulkHierarchySource(dictionary: dictionary, keys: keys)
        XCTAssertThrowsError(try source.children(of: element)) { error in
            guard case BulkHierarchyError.missingElement = error else { return XCTFail("Expected structural fallback") }
        }
        let valid: NSDictionary = ["AXRole":["value":"AXWindow"],"AXChildren":["value":[]]]
        CFDictionarySetValue(dictionary, Unmanaged.passUnretained(element).toOpaque(), Unmanaged.passUnretained(valid).toOpaque())
        XCTAssertTrue(try source.children(of: element).isEmpty)
    }
    private func source() -> FakeSource {
        let source = FakeSource()
        source.nodes[1] = FakeNode(role: "AXWindow", attributes: ["AXTitle": "Main"], children: [2, 3], frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        source.nodes[2] = FakeNode(role: "AXButton", attributes: ["AXDescription": "Save", "AXEnabled": NSNumber(value: true)], actions: ["AXShowMenu", "AXPress"], settable: false, frame: CGRect(x: 10, y: 10, width: 50, height: 20))
        source.nodes[3] = FakeNode(role: "AXGroup", children: [4], frame: CGRect(x: 0, y: 100, width: 400, height: 200))
        source.nodes[4] = FakeNode(role: "AXStaticText", attributes: ["AXValue": "hello"], settable: false, frame: CGRect(x: 20, y: 120, width: 60, height: 20))
        return source
    }

    /// A window with a sidebar, a button and a table of `rows` rows, of which the first `visible` are on the screen.
    private func mailbox(rows: Int, visible: Int) -> FakeSource {
        let source = FakeSource()
        source.nodes[1] = FakeNode(role: "AXWindow", children: [2, 3], frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        source.nodes[2] = FakeNode(role: "AXButton", attributes: ["AXDescription": "Reply"], actions: ["AXPress"])
        source.nodes[3] = FakeNode(role: "AXScrollArea", children: [4], frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        let all = (0..<rows).map { pid_t(1000 + $0) }
        source.nodes[4] = FakeNode(role: "AXTable", children: all + [5], frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        source.nodes[5] = FakeNode(role: "AXColumn")
        source.parts[4] = ["AXRows": all, "AXVisibleRows": Array(all.prefix(visible)), "AXColumns": [5]]
        for row in all { source.nodes[row] = FakeNode(role: "AXRow", attributes: ["AXTitle": "Mail \(row - 1000)"]) }
        return source
    }

    private func tree(_ fake: FakeSource, read: ((AXUIElement) throws -> HierarchySource)? = nil) throws -> ObservedTreeData {
        let lists = try LongLists(in: fake.element(1), source: fake)
        let source = LongListSource(lists: lists, live: fake, read: read ?? { _ in fake })
        return try buildObservedTree(root: fake.element(1), source: source, depth: 10, scope: "window")
    }

    func testALongListIsReadByItsVisibleRowsAndSaysWhatIsMissing() throws {
        let fake = mailbox(rows: 1811, visible: 19)
        let rows = try tree(fake).rows
        XCTAssertEqual(rows.filter { $0["role"] as? String == "AXRow" }.compactMap { $0["AXTitle"] as? String }, (0..<19).map { "Mail \($0)" })
        XCTAssertEqual(rows.filter { $0["role"] as? String == "AXColumn" }.count, 1)
        XCTAssertEqual(rows.first { $0["role"] as? String == "AXTable" }?["childrenOmitted"] as? String,
                       "1792 of 1811 rows were not read; scroll the list to bring them into view")
        XCTAssertNil(rows[0]["childrenOmitted"])
        XCTAssertTrue(fake.asked.isDisjoint(with: [4] + (1019..<2811)), "the whole list or a row outside the view was asked for its content")
    }

    func testABulkReadNeverStartsAtOrAboveALongList() throws {
        let fake = mailbox(rows: 1811, visible: 19)
        var starts: [pid_t] = []
        _ = try tree(fake) { element in starts.append(fake.pid(element)); return fake }
        XCTAssertEqual(starts, [2] + (1000..<1019).map { pid_t($0) } + [5])
    }

    func testAGapInOnePieceIsReadAttributeByAttributeAndTheOthersStay() throws {
        let fake = mailbox(rows: 1811, visible: 3)
        let whole = try tree(fake)
        let patched = try tree(fake) { element in
            if fake.pid(element) == 1001 { throw BulkHierarchyError.missingElement }
            return fake
        }
        XCTAssertEqual(patched.digest, whole.digest)
    }

    func testASearchReadsEveryRowInAPieceOfItsOwn() throws {
        let fake = mailbox(rows: 300, visible: 19)
        var starts: [pid_t] = []
        let source = LongListSource(lists: try LongLists(in: fake.element(1), source: fake), everyRow: true, live: fake) { element in
            starts.append(fake.pid(element))
            return fake
        }
        let found = try buildQueryTree(root: fake.element(1), source: source, depth: 10, query: TreeQuery(text: "Mail 250", role: nil))
        XCTAssertEqual(found.tree.rows.last?["AXTitle"] as? String, "Mail 250")
        XCTAssertTrue(found.tree.rows.allSatisfy { $0["childrenOmitted"] == nil })
        XCTAssertFalse(starts.contains(4), "the whole list was asked for in one read")
        XCTAssertTrue(starts.contains(1250))
    }

    func testAShortListAndAListWithoutVisibleRowsAreNoLongLists() throws {
        let short = mailbox(rows: longListRows, visible: 19)
        XCTAssertTrue(try LongLists(in: short.element(1), source: short).isEmpty)
        let silent = mailbox(rows: 1811, visible: 19)
        silent.parts[4]?["AXVisibleRows"] = nil
        XCTAssertTrue(try LongLists(in: silent.element(1), source: silent).isEmpty)
        let all = mailbox(rows: 150, visible: 150)
        XCTAssertTrue(try LongLists(in: all.element(1), source: all).isEmpty)
    }

    func testALongTableKeepsItsHeader() throws {
        let fake = mailbox(rows: 1811, visible: 19)
        fake.nodes[4]?.attributes["AXHeader"] = pid_t(6)
        fake.nodes[6] = FakeNode(role: "AXGroup", children: [7])
        fake.nodes[7] = FakeNode(role: "AXButton", attributes: ["AXTitle": "Sender"], actions: ["AXPress"])
        XCTAssertTrue(try tree(fake).rows.contains { $0["AXTitle"] as? String == "Sender" })
    }

    func testAListReadThatIsNotAnsweredIsNoEmptyList() {
        for name in ["AXRows", "AXVisibleRows", "AXColumns", "AXHeader"] {
            let fake = mailbox(rows: 1811, visible: 19)
            fake.busy = [name]
            XCTAssertThrowsError(try LongLists(in: fake.element(1), source: fake), name)
        }
    }

    func testTheSearchForLongListsEndsWithTheTimeBudget() throws {
        let fake = mailbox(rows: 1811, visible: 19)
        var reads = 0
        let lists = try LongLists(in: fake.element(1), source: fake) {
            reads += 1
            return reads > 1
        }
        XCTAssertTrue(lists.isEmpty)
        XCTAssertEqual(fake.asked, [1], "parts below the window were read after the budget")
    }

    func testAListThatCallsNoRowVisibleGivesItsFirstRows() throws {
        let rows = try tree(mailbox(rows: 1811, visible: 0)).rows
        XCTAssertEqual(rows.filter { $0["role"] as? String == "AXRow" }.count, longListRows)
    }

    func testExpansionCanBeVerifiedOnTheFirstObservation() throws {
        let fake = source()
        fake.nodes[3]?.attributes["AXExpanded"] = NSNumber(value: false)
        let closed = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertNil(closed.rows[1]["AXExpanded"])
        XCTAssertEqual(closed.rows[2]["AXExpanded"] as? String, "0")
        fake.nodes[3]?.attributes["AXExpanded"] = NSNumber(value: true)
        let open = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(open.rows[2]["AXExpanded"] as? String, "1")
        XCTAssertNotEqual(closed.digest, open.digest)
    }

    func testRowsAreIndexedInPreOrderWithTheContractFields() throws {
        let fake = source()
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(tree.rows.map { $0["index"] as? Int }, [0, 1, 2, 3])
        XCTAssertEqual(tree.rows.map { $0["depth"] as? Int }, [0, 1, 1, 2])
        XCTAssertEqual(tree.rows.map { $0["role"] as? String }, ["AXWindow", "AXButton", "AXGroup", "AXStaticText"])
        let button = tree.rows[1]
        XCTAssertEqual(button["actions"] as? [String], ["AXPress", "AXShowMenu"], "actions are sorted")
        XCTAssertEqual(button["AXDescription"] as? String, "Save")
        XCTAssertEqual(button["AXEnabled"] as? String, "1", "booleans arrive as strings, like the live walk")
        XCTAssertNil(button["valueSettable"], "no AXValue means settability is never asked; one IPC per element saved")
        XCTAssertEqual(button["x"] as? Int, 10)
        XCTAssertEqual(button["visible"] as? Bool, true)
        XCTAssertEqual(tree.rows[3]["valueSettable"] as? Bool, false, "an element with a value reports settability")
        XCTAssertEqual(tree.frames.count, 4)
        XCTAssertEqual(tree.digest.count, 64)
    }

    func testPopoverEscapesItsOwningScrollClip() throws {
        let fake = FakeSource()
        fake.nodes[1] = FakeNode(role: "AXWindow", children: [2], frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        fake.nodes[2] = FakeNode(role: "AXScrollArea", children: [3, 5], frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        fake.nodes[3] = FakeNode(role: "AXPopover", children: [4], frame: CGRect(x: 200, y: 150, width: 150, height: 100))
        fake.nodes[4] = FakeNode(role: "AXTextField", frame: CGRect(x: 210, y: 160, width: 100, height: 20))
        fake.nodes[5] = FakeNode(role: "AXTextField", frame: CGRect(x: 210, y: 160, width: 100, height: 20))

        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(tree.rows[2]["visible"] as? Bool, true)
        XCTAssertEqual(tree.rows[3]["visible"] as? Bool, true)
        XCTAssertEqual(tree.rows[4]["visible"] as? Bool, false, "ordinary scroll children keep their clip")
    }

    func testAVanishedElementLeavesNoRowAndNoSubtree() throws {
        let fake = source()
        fake.nodes[3]?.vanished = true
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(tree.rows.map { $0["role"] as? String }, ["AXWindow", "AXButton"], "the group and its text are gone")
        XCTAssertEqual(tree.elements.count, 2)
        XCTAssertEqual(tree.vanished, 1)
    }

    func testSharedChildIsVisitedOnce() throws {
        let fake = source()
        fake.nodes[3]?.children = [4, 4]
        fake.nodes[1]?.children = [2, 3, 4]
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(tree.rows.count, 4)
    }

    func testValidationChangeInvalidatesTheObservationWithoutChangingItsValue() throws {
        let fake = source()
        fake.nodes[4] = FakeNode(role: "AXTextField", attributes: ["AXValue": "unchanged", "AXInvalid": "false"], settable: true)
        let valid = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        fake.nodes[4]?.attributes["AXInvalid"] = "true"
        let invalid = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(valid.rows[3]["AXValue"] as? String, invalid.rows[3]["AXValue"] as? String)
        XCTAssertEqual(invalid.rows[3]["AXInvalid"] as? String, "true")
        XCTAssertNotEqual(valid.digest, invalid.digest)
    }

    // Regression test: #447 — "increase depth" named neither the maximum nor a value that could work
    func testDepthOverflowIsRefusedNotTruncated() {
        let fake = source()
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 1, scope: "window")) { error in
            XCTAssertEqual((error as? ObservedTreeError)?.message, "AX tree exceeds --depth 1 (max 50); retry with --depth auto (50), or add --truncate to get the tree cut at depth 1 with truncated: true")
        }
    }

    // Regression test: #447 — at the maximum, "increase depth" sent the user to a value the tool rejects
    func testDepthOverflowAtTheMaximumSaysTheTreeIsDeeperThanTheMaximum() {
        let fake = FakeSource()
        for pid in pid_t(1)...52 {
            fake.nodes[pid] = FakeNode(role: pid == 1 ? "AXWindow" : "AXGroup", children: pid < 52 ? [pid + 1] : [])
        }
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 50, scope: "window")) { error in
            XCTAssertEqual((error as? ObservedTreeError)?.message,
                           "AX tree exceeds --depth 50, the maximum: this window's tree is deeper than see can observe; add --truncate to get it cut at depth 50 with truncated: true")
        }
    }

    // Regression test: #447 D3 — an Electron window deeper than --depth gave no tree at all
    func testTruncateCutsTheTreeAtTheDepthAndNamesTheRowsWhoseChildrenWereDropped() throws {
        let fake = source()
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 1, scope: "window", truncate: true)

        XCTAssertEqual(tree.rows.map { $0["role"] as? String }, ["AXWindow", "AXButton", "AXGroup"])
        XCTAssertEqual(tree.truncatedAt, [2])
    }

    // Regression test: #447 D3 — act re-walks the window, so a cut tree must come out the same every time
    func testATruncatedTreeIsTheSameOnEveryWalk() throws {
        let fake = source()
        let first = try buildObservedTree(root: fake.element(1), source: fake, depth: 1, scope: "window", truncate: true)
        let second = try buildObservedTree(root: fake.element(1), source: fake, depth: 1, scope: "window", truncate: true)

        XCTAssertEqual(first.digest, second.digest)
        XCTAssertEqual(first.rows.count, second.rows.count)
    }

    func testTruncateLeavesATreeThatFitsTheDepthUntouched() throws {
        let fake = source()
        let cut = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window", truncate: true)
        let whole = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")

        XCTAssertEqual(cut.truncatedAt, [])
        XCTAssertEqual(cut.digest, whole.digest)
    }

    func testDepthBoundsAreValidated() {
        let fake = source()
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 0, scope: "window"))
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 51, scope: "window"))
    }

    func testChromeScopeOmitsWebAreaDescendantsAndSaysSo() throws {
        let fake = source()
        fake.nodes[3] = FakeNode(role: "AXWebArea", children: [4])
        let chrome = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "chrome")
        XCTAssertEqual(chrome.rows.count, 3)
        XCTAssertEqual(chrome.rows[2]["childrenOmitted"] as? String, "chrome scope")
        let window = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(window.rows.count, 4)
        XCTAssertNil(window.rows[2]["childrenOmitted"])
    }

    func testWindowButtonsAreLeaves() throws {
        let fake = source()
        fake.nodes[2] = FakeNode(role: "AXButton", subrole: "AXCloseButton", children: [4])
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(tree.rows.map { $0["role"] as? String }, ["AXWindow", "AXButton", "AXGroup", "AXStaticText"])
        XCTAssertEqual(tree.rows[1]["AXSubrole"] as? String, "AXCloseButton")
    }

    func testScrollAreaNarrowsTheVisibilityClip() throws {
        let fake = source()
        fake.nodes[3] = FakeNode(role: "AXScrollArea", children: [4], frame: CGRect(x: 0, y: 100, width: 400, height: 50))
        fake.nodes[4]?.frame = CGRect(x: 20, y: 200, width: 60, height: 20)
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(tree.rows[3]["visible"] as? Bool, false, "scrolled out of the scroll area is not visible")
        fake.nodes[3]?.role = "AXGroup"
        let plain = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(plain.rows[3]["visible"] as? Bool, true, "a plain group does not clip")
    }

    func testSelectedTextRangeAndUnreadableValues() throws {
        let fake = source()
        var range = CFRange(location: 3, length: 4)
        fake.nodes[4]?.attributes = ["AXValue": NSObject(), "AXSelectedTextRange": AXValueCreate(.cfRange, &range) as Any]
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(tree.rows[3]["AXSelectedTextRange"] as? String, "3:4")
        XCTAssertEqual(tree.rows[3]["AXValueReadable"] as? Bool, false)
        XCTAssertNil(tree.rows[3]["AXValue"])
    }

    func testChildrenReadFailurePropagates() {
        let fake = source()
        fake.nodes[3]?.childrenError = .cannotComplete
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window"))
    }

    func testElementLimitIsRefused() {
        let fake = FakeSource()
        var children: [pid_t] = []
        for pid in 2...pid_t(observedElementLimit + 1) {
            fake.nodes[pid] = FakeNode(role: "AXGroup")
            children.append(pid)
        }
        fake.nodes[1] = FakeNode(role: "AXWindow", children: children)
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")) { error in
            XCTAssertEqual((error as? ObservedTreeError)?.message, "AX tree exceeds \(observedElementLimit) elements; snapshot refused rather than truncated")
        }
    }

    /// A sheet listing thousands of files made each read slow enough that the walk outlived the
    /// caller's deadline and was killed with the dispatched result. The deadline now stops the walk
    /// itself, with an error that says how far it got, and never with a partial tree.
    func testCallerDeadlineStopsTheWalkWithoutAPartialTree() {
        let fake = FakeSource()
        var children: [pid_t] = []
        for pid in 2...pid_t(40) {
            fake.nodes[pid] = FakeNode(role: "AXGroup")
            children.append(pid)
        }
        fake.nodes[1] = FakeNode(role: "AXWindow", children: children)
        var checks = 0
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window",
                                                   expired: { checks += 1; return checks > 10 })) { error in
            XCTAssertEqual((error as? ObservedTreeError)?.message, observationBudgetMessage(walked: 10))
        }
        XCTAssertNoThrow(try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window",
                                               expired: { false }))
    }
}

final class BulkHierarchySourceTests: XCTestCase {
    private let keys = BulkHierarchyKeys(
        arrayAttributes: "AXCHAA", maxArrayCount: "AXCHMAC", maxDepth: "AXCHMD",
        returnAttributeErrors: "AXCHRE", incomplete: "incmplt", count: "count", error: "error", value: "value"
    )

    private func axError(_ code: AXError) -> AXValue {
        var value = code
        return AXValueCreate(.axError, &value)!
    }

    /// An `NSDictionary` literal copies its keys and a CF element cannot be copied; the real
    /// result uses CF type callbacks, which retain. Build the fixture the same way.
    private func hierarchy(_ entries: [(AXUIElement, [String: Any])]) -> CFDictionary {
        var keyCallbacks = kCFTypeDictionaryKeyCallBacks
        var valueCallbacks = kCFTypeDictionaryValueCallBacks
        let dictionary = CFDictionaryCreateMutable(nil, 0, &keyCallbacks, &valueCallbacks)!
        for (element, attributes) in entries {
            let value = attributes as CFDictionary
            CFDictionarySetValue(dictionary, Unmanaged.passUnretained(element).toOpaque(), Unmanaged.passUnretained(value).toOpaque())
        }
        return dictionary
    }

    func testReadsValuesAndTreatsErrorsAsAbsent() throws {
        let root = AXUIElementCreateApplication(11)
        let child = AXUIElementCreateApplication(12)
        let dictionary = hierarchy([
            (root, [
                "AXRole": ["value": "AXWindow"],
                "AXTitle": ["error": axError(.attributeUnsupported)],
                "AXChildren": ["count": 1, "value": [child]],
            ]),
            (child, [
                "AXRole": ["value": "AXButton"],
                "AXChildren": ["error": axError(.noValue)],
            ]),
        ])
        let source = BulkHierarchySource(dictionary: dictionary, keys: keys)
        XCTAssertEqual(source.attribute(root, "AXRole") as? String, "AXWindow")
        XCTAssertNil(source.attribute(root, "AXTitle"))
        XCTAssertNil(source.attribute(root, "AXValue"), "an attribute the read did not return is absent")
        XCTAssertEqual(try source.children(of: root).count, 1)
        XCTAssertEqual(try source.children(of: child).count, 0, "unsupported/noValue children mean a leaf")
    }

    func testStructuralGapsThrowBulkErrorsSoTheWalkCanTakeOver() {
        let root = AXUIElementCreateApplication(21)
        let stranger = AXUIElementCreateApplication(22)
        let dictionary = hierarchy([
            (root, ["AXRole": ["value": "AXWindow"], "AXChildren": ["count": 1, "value": [stranger], "incmplt": true]]),
        ])
        let source = BulkHierarchySource(dictionary: dictionary, keys: keys)
        XCTAssertThrowsError(try source.children(of: root)) { error in
            guard case BulkHierarchyError.truncated = error else { return XCTFail("expected truncated, got \(error)") }
        }
        XCTAssertThrowsError(try source.children(of: stranger)) { error in
            guard case BulkHierarchyError.missingElement = error else { return XCTFail("expected missingElement, got \(error)") }
        }
    }

    func testARealChildrenFailureIsNotSwallowed() {
        let root = AXUIElementCreateApplication(31)
        let dictionary = hierarchy([(root, ["AXRole": ["value": "AXWindow"], "AXChildren": ["error": axError(.cannotComplete)]])])
        let source = BulkHierarchySource(dictionary: dictionary, keys: keys)
        XCTAssertThrowsError(try source.children(of: root)) { error in
            guard case BulkHierarchyError.failed(let code) = error, code == .cannotComplete else {
                return XCTFail("expected failed(cannotComplete), got \(error)")
            }
        }
    }

    func testTheReaderResolvesEveryKeyFromTheFrameworkOnThisMac() throws {
        // The reader wraps a private API. Where it is absent the workflow uses
        // LiveHierarchySource instead, so this is a capability check, not a contract: a machine
        // without the API skips it rather than failing a test about code it never runs.
        guard let reader = BulkHierarchyReader() else {
            throw XCTSkip("AXUIElementCopyHierarchy is unavailable here; the workflow falls back to LiveHierarchySource")
        }
        XCTAssertEqual(reader.keys.value, "value")
        XCTAssertEqual(reader.keys.incomplete, "incmplt")
        XCTAssertEqual(reader.keys.maxDepth, "AXCHMD")
    }
}

/// A page far over the 4000-row snapshot limit, with one button deep inside it.
final class QueryTreeTests: XCTestCase {
    private func bigPage(rows: Int = 5000) -> FakeSource {
        let fake = FakeSource()
        let listRows = (0..<rows).map { pid_t(100 + $0) }
        for pid in listRows {
            fake.nodes[pid] = FakeNode(role: "AXStaticText", attributes: ["AXValue": "file \(pid)"],
                                       frame: CGRect(x: 0, y: 0, width: 100, height: 10))
        }
        fake.nodes[1] = FakeNode(role: "AXWindow", attributes: ["AXTitle": "PR"], children: [2, 3],
                                 frame: CGRect(x: 0, y: 0, width: 1000, height: 800))
        fake.nodes[2] = FakeNode(role: "AXGroup", children: listRows, frame: CGRect(x: 0, y: 0, width: 1000, height: 700))
        fake.nodes[3] = FakeNode(role: "AXToolbar", children: [4, 5], frame: CGRect(x: 0, y: 700, width: 1000, height: 100))
        fake.nodes[4] = FakeNode(role: "AXButton", attributes: ["AXTitle": "Review with agent"], actions: ["AXPress"],
                                 frame: CGRect(x: 10, y: 710, width: 120, height: 30))
        fake.nodes[5] = FakeNode(role: "AXStaticText", attributes: ["AXValue": "Review with agent"],
                                 frame: CGRect(x: 140, y: 710, width: 120, height: 30))
        return fake
    }

    func testWholeWindowIsRefusedButTheQueryKeepsOnlyMatchesAndAncestors() throws {
        let fake = bigPage()
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 10, scope: "window"))
        let result = try buildQueryTree(root: fake.element(1), source: fake, depth: 10,
                                        query: TreeQuery(text: "review with AGENT", role: "AXButton"))
        XCTAssertEqual(result.tree.rows.map { $0["role"] as? String }, ["AXWindow", "AXToolbar", "AXButton"])
        XCTAssertEqual(result.report.matches, 1)
        XCTAssertEqual(result.report.walked, 5005)
        XCTAssertEqual(result.report.depthLimitedSubtrees, 0)
        XCTAssertEqual(result.tree.rows.last?["actions"] as? [String], ["AXPress"])
    }

    /// `act` re-walks the same query, so the rows, indexes and digest must be the same every time.
    func testTheSameQueryYieldsTheSameDigest() throws {
        let fake = bigPage()
        let query = TreeQuery(text: "Review with agent", role: nil)
        let first = try buildQueryTree(root: fake.element(1), source: fake, depth: 10, query: query)
        let second = try buildQueryTree(root: fake.element(1), source: fake, depth: 10, query: query)
        XCTAssertEqual(first.tree.digest, second.tree.digest)
        XCTAssertEqual(first.report.matches, 2)
        XCTAssertEqual(first.tree.rows.count, 4)
    }

    /// Never silently partial: what the depth limit hid is counted and reported.
    func testSubtreesBelowTheDepthLimitAreReportedNotHidden() throws {
        let fake = bigPage(rows: 3)
        let result = try buildQueryTree(root: fake.element(1), source: fake, depth: 1,
                                        query: TreeQuery(text: "Review", role: "AXButton"))
        XCTAssertEqual(result.report.matches, 0)
        XCTAssertEqual(result.report.depthLimitedSubtrees, 2)
        XCTAssertEqual(result.tree.rows.count, 1)
    }

    func testTooManyMatchesAreRefused() {
        let fake = bigPage(rows: 300)
        XCTAssertThrowsError(try buildQueryTree(root: fake.element(1), source: fake, depth: 10,
                                                query: TreeQuery(text: "file", role: nil))) { error in
            XCTAssertEqual((error as? ObservedTreeError)?.message,
                           "query matches more than \(queryMatchLimit) elements; narrow it with a role or a longer query")
        }
    }

    func testQueryTokensRoundTripAndValidate() throws {
        let token = SnapshotToken(pid: 7, launch: 1, window: 3, depth: 50, digest: "d", created: 100, scope: "query",
                                  query: TreeQuery(text: "Review with agent", role: "AXButton"))
        let decoded = try JSONDecoder().decode(SnapshotToken.self, from: JSONEncoder().encode(token))
        XCTAssertEqual(decoded.query, TreeQuery(text: "Review with agent", role: "AXButton"))
        XCTAssertEqual(try decoded.validate(pid: 7, launch: 1, window: 3, digest: "d", element: 0, count: 3, now: 101), 0)
        let bare = SnapshotToken(pid: 7, launch: 1, window: 3, depth: 50, digest: "d", created: 100, scope: "query")
        XCTAssertThrowsError(try bare.validate(pid: 7, launch: 1, window: 3, digest: "d", element: 0, count: 3, now: 101))
    }
}

extension QueryTreeTests {
    /// Without the sheet in the rows, the modal barrier could not see it, and a query result would
    /// let a click through to a button a file panel covers.
    func testAModalSheetElsewhereIsKeptSoTheBarrierStillRefuses() throws {
        let fake = FakeSource()
        fake.nodes[1] = FakeNode(role: "AXWindow", children: [2, 3], frame: CGRect(x: 0, y: 0, width: 1000, height: 800))
        fake.nodes[2] = FakeNode(role: "AXSheet", children: [4], frame: CGRect(x: 200, y: 50, width: 600, height: 400))
        fake.nodes[4] = FakeNode(role: "AXButton", attributes: ["AXTitle": "Open"], actions: ["AXPress"],
                                 frame: CGRect(x: 600, y: 400, width: 80, height: 30))
        fake.nodes[3] = FakeNode(role: "AXButton", attributes: ["AXTitle": "Load unpacked"], actions: ["AXPress"],
                                 frame: CGRect(x: 10, y: 10, width: 120, height: 30))
        let result = try buildQueryTree(root: fake.element(1), source: fake, depth: 10,
                                        query: TreeQuery(text: "Load unpacked", role: "AXButton"))
        XCTAssertEqual(result.tree.rows.map { $0["role"] as? String }, ["AXWindow", "AXSheet", "AXButton"])
        let target = try XCTUnwrap(result.tree.rows.firstIndex { $0["AXTitle"] as? String == "Load unpacked" })
        XCTAssertThrowsError(try validateModalTarget(rows: result.tree.rows, target: target))
    }
}

/// chrome://extensions: one card per extension, each with a heading and an identical "Reload"
/// button whose parent holds no text, so every key the builder computes is the same for all.
final class IdenticalTargetTests: XCTestCase {
    private func extensionsPage(cards: [String]) -> FakeSource {
        let fake = FakeSource()
        var cardPids: [pid_t] = []
        for (offset, name) in cards.enumerated() {
            let base = pid_t(10 + offset * 10)
            fake.nodes[base] = FakeNode(role: "AXGroup", children: [base + 1, base + 2],
                                        frame: CGRect(x: 0, y: Double(offset) * 200, width: 400, height: 190))
            fake.nodes[base + 1] = FakeNode(role: "AXHeading", attributes: ["AXTitle": name],
                                            frame: CGRect(x: 10, y: Double(offset) * 200 + 5, width: 200, height: 20))
            fake.nodes[base + 2] = FakeNode(role: "AXGroup", children: [base + 3],
                                            frame: CGRect(x: 0, y: Double(offset) * 200 + 150, width: 400, height: 40))
            fake.nodes[base + 3] = FakeNode(role: "AXButton", attributes: ["AXDescription": "Reload"],
                                            actions: ["AXScrollToVisible", "AXShowMenu"],
                                            frame: CGRect(x: 300, y: Double(offset) * 200 + 155, width: 30, height: 30))
            cardPids.append(base)
        }
        fake.nodes[1] = FakeNode(role: "AXWindow", children: [2], frame: CGRect(x: 0, y: 0, width: 400, height: 900))
        fake.nodes[2] = FakeNode(role: "AXWebArea", attributes: ["AXURL": URL(string: "chrome://extensions/")!],
                                 children: cardPids, frame: CGRect(x: 0, y: 0, width: 400, height: 900))
        return fake
    }

    private func reloads(_ tree: ObservedTreeData) -> [Int] {
        tree.rows.indices.filter { tree.rows[$0]["AXDescription"] as? String == "Reload" }
    }

    func testAnExactRefToOneOfSeveralIdenticalButtonsResolvesToThatButton() throws {
        let fake = extensionsPage(cards: ["GenesisTools", "7TV", "AdBlock"])
        let tree = try buildObservedTree(root: fake.element(1), source: fake, depth: 10, scope: "window")
        let buttons = reloads(tree)
        let key = try XCTUnwrap(tree.rows[buttons[1]]["stableKey"] as? String)
        XCTAssertEqual(Set(buttons.map { tree.rows[$0]["stableKey"] as? String }).count, 1, "the fixture must reproduce the shared key")
        XCTAssertThrowsError(try resolvedTargetIndex(key: key, rows: tree.rows))
        let ordinal = try XCTUnwrap(TargetOrdinal.of(buttons[1], rows: tree.rows, field: "stableKey"))
        XCTAssertEqual(ordinal, TargetOrdinal(position: 1, count: 3))
        let fresh = try buildObservedTree(root: fake.element(1), source: fake, depth: 10, scope: "window")
        XCTAssertEqual(try resolvedTargetIndex(key: key, rows: fresh.rows, ordinal: ordinal), buttons[1])
    }

    /// One card fewer shifts which button is "second"; that must refuse, not press a neighbour.
    func testAChangedNumberOfTwinsStillRefuses() throws {
        let observed = try buildObservedTree(root: extensionsPage(cards: ["GenesisTools", "7TV", "AdBlock"]).element(1),
                                             source: extensionsPage(cards: ["GenesisTools", "7TV", "AdBlock"]), depth: 10, scope: "window")
        let button = reloads(observed)[2]
        let key = try XCTUnwrap(observed.rows[button]["stableKey"] as? String)
        let ordinal = try XCTUnwrap(TargetOrdinal.of(button, rows: observed.rows, field: "stableKey"))
        let smaller = extensionsPage(cards: ["GenesisTools", "7TV"])
        let fresh = try buildObservedTree(root: smaller.element(1), source: smaller, depth: 10, scope: "window")
        XCTAssertThrowsError(try resolvedTargetIndex(key: key, rows: fresh.rows, ordinal: ordinal)) { error in
            XCTAssertTrue(error.localizedDescription.contains("3 identical elements were observed and 2 are present now"),
                          error.localizedDescription)
        }
    }

    /// Three observed, two gone: the one left is a sole match, but not necessarily the pinned one.
    /// Accepting the lone survivor before checking the ordinal pressed the wrong card's button.
    func testTwinsShrinkingToOneStillRefuse() throws {
        let three = extensionsPage(cards: ["GenesisTools", "7TV", "AdBlock"])
        let observed = try buildObservedTree(root: three.element(1), source: three, depth: 10, scope: "window")
        let button = reloads(observed)[1]
        let key = try XCTUnwrap(observed.rows[button]["stableKey"] as? String)
        let ordinal = try XCTUnwrap(TargetOrdinal.of(button, rows: observed.rows, field: "stableKey"))
        let one = extensionsPage(cards: ["GenesisTools"])
        let fresh = try buildObservedTree(root: one.element(1), source: one, depth: 10, scope: "window")
        XCTAssertEqual(reloads(fresh).count, 1)
        XCTAssertThrowsError(try resolvedTargetIndex(key: key, rows: fresh.rows, ordinal: ordinal)) { error in
            XCTAssertTrue(error.localizedDescription.contains("3 identical elements were observed and 1 are present now"),
                          error.localizedDescription)
        }
        XCTAssertEqual(try resolvedTargetIndex(key: key, rows: fresh.rows), reloads(fresh)[0],
                       "without an ordinal a unique key still resolves")
    }

    func testOrdinalArgumentsAreParsedStrictly() {
        XCTAssertEqual(TargetOrdinal("1/3"), TargetOrdinal(position: 1, count: 3))
        for invalid in ["3/3", "0/1", "-1/3", "a/3", "1/", "01/3", "1/3/4"] {
            XCTAssertNil(TargetOrdinal(invalid), invalid)
        }
    }
}

/// Brave's tab strip labels carry a live memory figure; the page beside them does not move.
final class DocumentScopeTests: XCTestCase {
    private func browser(tabs: [String], button: String = "Reload") -> FakeSource {
        let fake = FakeSource()
        let tabPids = tabs.indices.map { pid_t(100 + $0) }
        for (offset, label) in tabs.enumerated() {
            fake.nodes[tabPids[offset]] = FakeNode(role: "AXRadioButton", attributes: ["AXTitle": label],
                                                   frame: CGRect(x: Double(offset) * 100, y: 0, width: 100, height: 30))
        }
        fake.nodes[1] = FakeNode(role: "AXWindow", children: [2, 3], frame: CGRect(x: 0, y: 0, width: 800, height: 600))
        fake.nodes[2] = FakeNode(role: "AXTabGroup", children: tabPids, frame: CGRect(x: 0, y: 0, width: 800, height: 30))
        fake.nodes[3] = FakeNode(role: "AXWebArea", attributes: ["AXURL": URL(string: "chrome://extensions/")!],
                                 children: [4], frame: CGRect(x: 0, y: 40, width: 800, height: 560))
        fake.nodes[4] = FakeNode(role: "AXGroup", children: [5], frame: CGRect(x: 0, y: 40, width: 800, height: 200))
        fake.nodes[5] = FakeNode(role: "AXButton", attributes: ["AXDescription": button], actions: ["AXShowMenu"],
                                 frame: CGRect(x: 10, y: 50, width: 60, height: 30))
        return fake
    }

    private func tree(_ fake: FakeSource) throws -> ObservedTreeData {
        try buildObservedTree(root: fake.element(1), source: fake, depth: 10, scope: "window")
    }

    private func button(_ tree: ObservedTreeData) -> Int {
        tree.rows.firstIndex { $0["role"] as? String == "AXButton" }!
    }

    func testOnlyATabLabelChangedSoThePageTargetIsStillActionable() throws {
        let observed = try tree(browser(tabs: ["Extensions - Memory usage - 166 MB"]))
        let current = try tree(browser(tabs: ["Extensions - Memory usage - 171 MB"]))
        XCTAssertNotEqual(observed.digest, current.digest, "the whole-window digest refused this before")
        XCTAssertEqual(remapDocumentTarget(observedIndex: button(observed), observed: try documentScope(observed.rows),
                                           current: try documentScope(current.rows)), button(current))
    }

    func testANewTabShiftsTheIndexAndTheTargetFollows() throws {
        let observed = try tree(browser(tabs: ["Extensions"]))
        let current = try tree(browser(tabs: ["Extensions", "New Tab"]))
        XCTAssertEqual(remapDocumentTarget(observedIndex: button(observed), observed: try documentScope(observed.rows),
                                           current: try documentScope(current.rows)), button(observed) + 1)
    }

    func testAChangedPageOrAChromeTargetStillRefuses() throws {
        let observed = try tree(browser(tabs: ["Extensions"]))
        let relabelled = try tree(browser(tabs: ["Extensions"], button: "Remove"))
        XCTAssertNil(remapDocumentTarget(observedIndex: button(observed), observed: try documentScope(observed.rows),
                                         current: try documentScope(relabelled.rows)))
        let tab = observed.rows.firstIndex { $0["role"] as? String == "AXRadioButton" }!
        let churned = try tree(browser(tabs: ["Extensions - 170 MB"]))
        XCTAssertNil(remapDocumentTarget(observedIndex: tab, observed: try documentScope(observed.rows),
                                         current: try documentScope(churned.rows)))
    }
}

extension ObservedTreeBuilderTests {
    func testUnreadableBranchIsDisclosedAndReadableSiblingSurvives() throws {
        let fake = source()
        fake.nodes[3]?.childrenError = .failure
        let partial = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertEqual(partial.rows.map { $0["role"] as? String }, ["AXWindow", "AXButton", "AXGroup"])
        XCTAssertEqual(partial.rows[2]["childrenUnreadable"] as? String, UnreadableChildren(-25200).localizedDescription)
        XCTAssertEqual(partial.rows[1]["actions"] as? [String], ["AXPress", "AXShowMenu"])
        fake.nodes[3]?.childrenError = nil
        let complete = try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window")
        XCTAssertNotEqual(partial.digest, complete.digest, "A repaired subtree invalidates the partial snapshot")
        fake.nodes[1]?.childrenError = .failure
        XCTAssertThrowsError(try buildObservedTree(root: fake.element(1), source: fake, depth: 5, scope: "window"))
    }

    func testQueryDisclosesUnreadableSiblingWithoutHidingItsMatch() throws {
        let fake = source()
        fake.nodes[3]?.childrenError = .failure
        let result = try buildQueryTree(root: fake.element(1), source: fake, depth: 5,
                                       query: TreeQuery(text: "Save", role: "AXButton"))
        XCTAssertEqual(result.report.matches, 1)
        XCTAssertEqual(result.report.unreadableSubtrees, 1)
        XCTAssertEqual(result.tree.unreadableSubtrees, 1)
        XCTAssertEqual(result.tree.rows.map { $0["role"] as? String }, ["AXWindow", "AXButton", "AXGroup"])
        XCTAssertNotNil(result.tree.rows[2]["childrenUnreadable"])
    }
}
