//
//  ChatScrollTests.swift
//
//  Where the list stands in a real scroll view, in a window that is never shown. Invented data.
//

import AppKit
import GenesisKitAIBorder
import SwiftUI
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
private final class Scene: ObservableObject {
    @Published var entries: [ChatEntry] = []
    @Published var isBusy = false
    @Published var waits = false
    /// The answer that grows.
    @Published var live: [ChatOrder]?
    /// The height of what stands above the text of the answer.
    var above: CGFloat = 0
    var under: CGFloat = 0
}

/// Like the rows of the window: a row that is equal is not built again, so it keeps the closure that it was made with.
private struct Answer: View, Equatable {
    let above, under: CGFloat
    let textTop: (CGFloat) -> Void

    static func == (a: Self, b: Self) -> Bool { a.above == b.above && a.under == b.under }

    var body: some View {
        VStack(spacing: 0) {
            Color.gray.frame(height: above)
            Color.blue.frame(height: under)
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ChatList.space)).minY } action: { textTop($0) }
        }
    }
}

private struct Stage: View {
    @ObservedObject var scene: Scene
    let chat: ChatID

    var body: some View {
        ChatMessages(entries: scene.entries, chat: chat, isBusy: scene.isBusy, waits: scene.waits) { entry, _, textTop in
            if entry.message.role == .person {
                Color.green.frame(height: 40)
            } else if entry.orders.isEmpty {
                Answer(above: scene.above, under: scene.under, textTop: textTop).equatable()
            } else {
                ChatAnswerView(id: entry.id, text: "", orders: entry.orders)
            }
        } live: { questionTop, textTop in
            if let orders = scene.live {
                VStack(spacing: 12) {
                    Color.green.frame(height: 40)
                        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ChatList.space)).minY } action: { questionTop($0) }
                    if orders.isEmpty {
                        Answer(above: 60, under: 40, textTop: textTop)
                    } else {
                        ChatAnswerView(id: UUID(), text: "", activity: "Waiting for you", state: .working, orders: orders)
                    }
                }
            }
        }
    }
}

@MainActor
final class ChatScrollTests: XCTestCase {
    private func settle(_ host: NSView) async throws {
        for _ in 0..<20 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    private func scrollView(in view: NSView) -> NSScrollView? {
        (view as? NSScrollView) ?? view.subviews.lazy.compactMap { self.scrollView(in: $0) }.first
    }

    private func host(_ scene: Scene, height: CGFloat) async throws -> (NSWindow, NSScrollView, NSView) {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: Stage(scene: scene, chat: ChatID()).frame(width: 500, height: height))
        host.frame = NSRect(x: 0, y: 0, width: 500, height: height)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        try await settle(host)
        return (window, try XCTUnwrap(scrollView(in: host)), host)
    }

    private func offset(_ scroll: NSScrollView) -> CGFloat { scroll.documentVisibleRect.minY }
    private func end(_ scroll: NSScrollView) -> CGFloat { (scroll.documentView?.frame.height ?? 0) - scroll.documentVisibleRect.height }

    /// The steps of a stored answer stand otherwise than while it grew. The list reads where the stored text is.
    func testAnAnswerThatIsDoneIsReadFromTheFirstLineOfItsStoredText() async throws {
        let scene = Scene()
        let (window, scroll, host) = try await host(scene, height: 400)
        defer { window.close() }
        scene.isBusy = true
        scene.live = []
        try await settle(host)
        // The stored row comes while the chat is still busy, as the session sends it.
        scene.above = 300
        scene.under = 900
        scene.entries = [ChatEntry(message: ChatMessage(role: .person, text: "Why?", created: Date())),
                         ChatEntry(message: ChatMessage(role: .model, text: "Because.", created: Date()))]
        scene.live = nil
        try await settle(host)
        scene.isBusy = false
        try await settle(host)
        // Padding, the question of 40 and the space under it, then 300 above the text.
        let text = offset(scroll)
        let textTop: CGFloat = 12 + 40 + 16 + 300
        XCTAssertEqual(text, textTop - 12, accuracy: 30, "the first line of the text is at the top")
    }

    func testWhereTheListGoesAtEachSize() {
        func offset(_ follow: ChatFollow, content: CGFloat, question: CGFloat? = nil, answer: CGFloat? = nil,
                    waits: Bool = false, card: CGFloat? = nil) -> CGFloat? {
            follow.offset(content: content, container: 400, question: question, answer: answer, waits: waits, card: card)
        }
        // A short chat does not move.
        XCTAssertEqual(offset(.answer, content: 300, question: 12, answer: 70), 0)
        // The question stands high over the text, and the text with all under it fits: the end, so nothing is cut off.
        XCTAssertEqual(offset(.answer, content: 900, question: 450, answer: 560), 500)
        // A long answer with few steps is read from its question, and with many steps from its first line.
        XCTAssertEqual(offset(.answer, content: 2_000, question: 500, answer: 560), 488)
        XCTAssertEqual(offset(.answer, content: 2_000, question: 500, answer: 900), 888)
        // A card that is all in view with the end, and one higher than the window.
        XCTAssertEqual(offset(.answer, content: 900, question: 12, answer: 70, waits: true, card: 700), 500)
        XCTAssertEqual(offset(.answer, content: 900, question: 12, answer: 70, waits: true, card: 200), 188)
        // A card with no text before it, also when the list was at the end.
        XCTAssertEqual(offset(.end, content: 900, waits: true, card: 100), 88)
        // Its place is not known yet.
        XCTAssertEqual(offset(.end, content: 900, waits: true), 500)
        // The person scrolled away.
        XCTAssertNil(offset(.nothing, content: 900, question: 12, answer: 70, waits: true, card: 200))
    }

    func testTheStoredTextCountsOnceTheChatIsNotBusy() {
        let answer = ChatEntry(message: ChatMessage(role: .model, text: "Because.", created: Date()))
        let stored = [answer.id: CGFloat(500)]
        XCTAssertEqual(ChatFollow.answerTop(live: 100, stored: stored, last: answer, isBusy: false), 500)
        XCTAssertEqual(ChatFollow.answerTop(live: 100, stored: stored, last: answer, isBusy: true), 100)
        XCTAssertEqual(ChatFollow.answerTop(live: 100, stored: [:], last: answer, isBusy: false), 100)
    }

    func testACardThatWaitsAndIsHigherThanTheWindowShowsItsHead() async throws {
        let scene = Scene()
        let (window, scroll, host) = try await host(scene, height: 220)
        defer { window.close() }
        let rows = (1...3).map { CommandTarget(title: "Lantern line \($0)", detail: "An invented line number \($0).", action: .own("row")) }
        let order = ChatOrder(command: HandoverCard.command, app: "Claude", targets: rows, title: "Continue with Claude?")
        let card = NSHostingView(rootView: ChatOrderCard(order: order, about: nil).frame(width: 476)).fittingSize.height
        XCTAssertGreaterThan(card, 220, "higher than the window")
        scene.isBusy = true
        scene.waits = true
        scene.live = [order]
        try await settle(host)
        let cardTop = (scroll.documentView?.frame.height ?? 0) - 12 - card
        XCTAssertEqual(offset(scroll), cardTop - 12, accuracy: 30, "the head of the card is at the top")
        XCTAssertLessThan(offset(scroll), end(scroll) - 30, "its buttons are further down")
    }
}
