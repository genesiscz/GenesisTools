import CoreGraphics
import XCTest

@testable import ax_tool

/// A tree of plain nodes in place of an app's elements.
private final class FakeElement {
    let label: String
    let children: [FakeElement]
    let answer: ((CallElementRead<FakeElement>) -> CallElementAnswer<FakeElement>)?

    init(_ label: String, _ children: [FakeElement] = [],
         answer: ((CallElementRead<FakeElement>) -> CallElementAnswer<FakeElement>)? = nil) {
        self.label = label
        self.children = children
        self.answer = answer
    }

    func read() -> CallElementAnswer<FakeElement> {
        var read = CallElementRead<FakeElement>(role: "AXGroup")
        read.label = label
        read.children = children
        return answer?(read) ?? .read(read)
    }
}

final class CallTreeTests: XCTestCase {
    private func walk(_ root: FakeElement, nodes: Int = 100, depth: Int = 10, expireAfter: Int = .max,
                      enters: @escaping (FakeElement) -> Bool = { _ in true }) -> (labels: [String], cut: CallTreeCut?) {
        var reads = 0
        var walk = CallTreeWalk<FakeElement>(maxNodes: nodes, maxDepth: depth, expired: { reads >= expireAfter },
                                             read: { reads += 1; return $0.read() },
                                             enters: { element, _, _ in enters(element) ? .enter : .skip })
        func labels(_ row: [String: Any]?) -> [String] {
            guard let row else { return [] }
            return [row["label"] as? String ?? ""] + (row["children"] as? [[String: Any]] ?? []).flatMap(labels)
        }
        let tree = walk.node(root)
        return (labels(tree), walk.cut)
    }

    private let family = FakeElement("root", [FakeElement("a", [FakeElement("b")]), FakeElement("c")])

    func testAWholeTreeIsReadInOrderAndNotCut() {
        let read = walk(family)
        XCTAssertEqual(read.labels, ["root", "a", "b", "c"])
        XCTAssertNil(read.cut)
    }

    func testEachLimitCutsTheTreeAndSaysWhich() {
        XCTAssertEqual(walk(family, nodes: 2).cut, .nodes)
        XCTAssertEqual(walk(family, nodes: 2).labels, ["root", "a"])
        XCTAssertEqual(walk(family, expireAfter: 3).cut, .time)
        let shallow = walk(family, depth: 1)
        XCTAssertEqual(shallow.labels, ["root", "a", "c"])
        XCTAssertEqual(shallow.cut, .depth)
    }

    func testAnElementThatIsGoneOrFailsMakesTheTreeIncompleteAndKeepsTheRest() {
        for (answer, cut) in [(CallElementAnswer<FakeElement>.gone, CallTreeCut.gone), (.failed, .failed)] {
            let read = walk(FakeElement("root", [FakeElement("a", answer: { _ in answer }), FakeElement("c")]))
            XCTAssertEqual(read.labels, ["root", "c"])
            XCTAssertEqual(read.cut, cut)
        }
    }

    func testAPageThatIsNotTheCallIsLeftOutAndIsNoCut() {
        let read = walk(family, enters: { $0.label != "a" })
        XCTAssertEqual(read.labels, ["root", "c"])
        XCTAssertNil(read.cut)
    }

    /// A page is `web:<address>`, a toolbar is `bar`. Only the page of the call and what it holds is read.
    func testOnlyTheMatchedPageIsReadAlsoWhenAnotherPageFollowsIt() {
        let inside = FakeElement("web:https://ads.example.com", [FakeElement("inside frame")])
        let window = FakeElement("window", [
            FakeElement("web:https://call.example.com/x", [inside]),
            FakeElement("web:https://mail.example.com", [FakeElement("private")]),
            FakeElement("bar", [FakeElement("address field")]),
        ])
        var walk = CallTreeWalk<FakeElement>(maxNodes: 100, maxDepth: 10, expired: { false }, read: { $0.read() },
                                             enters: { element, _, inPage in
            let role = element.label.hasPrefix("web:") ? "AXWebArea" : element.label == "bar" ? "AXToolbar" : "AXGroup"
            return callPageEntry(role: role, inPage: inPage, wanted: "call\\.example") { .url(String(element.label.dropFirst(4))) }
        })
        func labels(_ row: [String: Any]?) -> [String] {
            guard let row else { return [] }
            return [row["label"] as? String ?? ""] + (row["children"] as? [[String: Any]] ?? []).flatMap(labels)
        }
        XCTAssertEqual(labels(walk.node(window)),
                       ["window", "web:https://call.example.com/x", "web:https://ads.example.com", "inside frame"])
    }

    /// A page whose address could not be read may be the call's page: leaving it out is a cut.
    func testAPageWithAnUnreadableAddressCutsTheTreeAndOneWithoutAnAddressDoesNot() {
        for (status, cut) in [(AXError.cannotComplete, CallTreeCut.failed), (.failure, .failed), (.noValue, nil),
                              (.attributeUnsupported, nil)] {
            var walk = CallTreeWalk<FakeElement>(maxNodes: 100, maxDepth: 10, expired: { false }, read: { $0.read() },
                                                 enters: { element, _, inPage in
                callPageEntry(role: element.label == "page" ? "AXWebArea" : "AXGroup", inPage: inPage,
                              wanted: "call") { callPageAddress(status: status, value: nil) }
            })
            XCTAssertNotNil(walk.node(FakeElement("window", [FakeElement("page")])))
            XCTAssertEqual(walk.cut, cut, "\(status.rawValue)")
        }
    }

    func testAWindowWithoutThePageOfTheCallIsNotItsWindow() {
        XCTAssertFalse(callWindowBelongs(webURL: "call", page: nil))
        XCTAssertTrue(callWindowBelongs(webURL: "call", page: "https://call.example.com"))
        XCTAssertTrue(callWindowBelongs(webURL: nil, page: nil))
    }

    func testTheAnswerLimitIsSetForTheWholeProcessAndPutBack() {
        var set: [(systemWide: Bool, seconds: Float)] = []
        for seconds in [0.8, 0] {
            limitCallAnswers(seconds) { element, value in
                set.append((CFEqual(element, AXUIElementCreateSystemWide()), value))
                return .success
            }
        }
        XCTAssertEqual(set.map(\.systemWide), [true, true])
        XCTAssertEqual(set.map(\.seconds), [0.8, 0])
    }

    func testARowKeepsOnlyWhatTheElementHas() {
        var read = CallElementRead<FakeElement>(role: "AXGroup")
        read.frame = CGRect(x: 1.4, y: 2.6, width: 10, height: 20)
        read.classes = ["one"]
        read.label = String(repeating: "x", count: 400)
        let row = callNodeRow(read)
        XCTAssertEqual(Set(row.keys), ["role", "label", "classes", "frame"])
        XCTAssertEqual(row["frame"] as? [Int], [1, 3, 10, 20])
        XCTAssertEqual((row["label"] as? String)?.count, callTextLimit)
    }

    func testAWindowIsCoveredOnlyWhenSolidWindowsHideAllOfIt() {
        func window(_ id: CGWindowID, _ x: CGFloat, _ width: CGFloat, opaque: Bool = true) -> CallScreenWindow {
            CallScreenWindow(id: id, frame: CGRect(x: x, y: 0, width: width, height: 100), opaque: opaque)
        }
        let call = window(9, 0, 100)
        XCTAssertEqual(callWindowState(9, in: [call, window(1, 0, 100)]), .visible)
        XCTAssertEqual(callWindowState(9, in: [window(1, 0, 60), window(2, 50, 60), call]), .covered)
        XCTAssertEqual(callWindowState(9, in: [window(1, 0, 90), call]), .visible)
        XCTAssertEqual(callWindowState(9, in: [window(1, 0, 100, opaque: false), call]), .visible)
        XCTAssertEqual(callWindowState(9, in: [window(1, 0, 100)]), .hidden)
    }
}
