// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Bar/BarModel.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  BarModel.swift
//
//  What the small bar does. It shows the chat of the desk: the same one as the window.
//

import Combine
import Foundation
import GenesisKitAIAssistantComponents
import GenesisKitAIBorder

@MainActor
public final class BarModel: ObservableObject {
    public let desk: AssistantDesk
    var session: AssistantChat { desk.open }
    /// The window that was in front when the bar opened. Nothing of it is read before the press.
    @Published private(set) var front: PartWindow?
    /// Why the front window did not come along.
    @Published private(set) var note: String?
    @Published private(set) var isReadingFront = false
    private(set) var isOpen = false
    private var closedAt: Date?

    private let findFront: () -> PartWindow?
    private let readWindow: (PartWindow) async throws -> ChatAttachment?
    private let now: () -> Date
    /// The panel goes.
    var hide: () -> Void = {}
    public var showWindow: () -> Void = {}
    public var showSource: (ChatSource) -> Void = { _ in }
    public var showAnswersSettings: () -> Void = {}
    /// The window of the chat is on screen: what it shows is not taken away.
    public var isWindowShown: () -> Bool = { false }

    /// `readWindow` gives the text of the window for a question. Nil: the app does not keep the window.
    public init(desk: AssistantDesk, findFront: @escaping () -> PartWindow?,
         readWindow: @escaping (PartWindow) async throws -> ChatAttachment?, now: @escaping () -> Date = Date.init) {
        self.desk = desk
        self.findFront = findFront
        self.readWindow = readWindow
        self.now = now
    }

    func open() {
        front = findFront()
        note = nil
        // An answer that is still written is never stopped.
        if !session.isBusy, !isWindowShown(), !BarRules.keepsLast(closedAt: closedAt, now: now()) { desk.newChat() }
        isOpen = true
        session.focus()
    }

    /// A running answer goes on.
    func close() {
        guard isOpen else { return }
        isOpen = false
        closedAt = now()
        front = nil
        note = nil
        hide()
        // The window can show the same chat with its card. Then it stays.
        if !isWindowShown() { desk.endHandovers() }
    }

    func escape() {
        if !session.escape() { close() }
    }

    /// Command-Return. What is typed is asked first, unless an answer still runs: then it stays in the field.
    func openInWindow() {
        if !session.isBusy { session.send() }
        close()
        showWindow()
    }

    func open(_ source: ChatSource) {
        close()
        showSource(source)
    }

    func openAnswersSettings() {
        close()
        showAnswersSettings()
    }

    /// A click somewhere else closes it only when nothing would be lost.
    var closesOnOutsideClick: Bool {
        session.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && session.chips.isEmpty
            && !session.isBusy && session.waiting.isEmpty && session.readingFiles == 0 && !session.dictation.isActive
            && session.factDraft == nil && !isReadingFront
    }

    /// The chip "Ask about …". The window is read only now, and one that the app does not keep is not read at all.
    @discardableResult
    func askAboutFront() -> Task<Void, Never>? {
        guard let window = front, !isReadingFront else { return nil }
        isReadingFront = true
        note = nil
        return Task { [weak self, readWindow] in
            var found: ChatAttachment??
            var problem: String?
            do { found = .some(try await readWindow(window)) } catch { problem = error.localizedDescription }
            guard let self else { return }
            isReadingFront = false
            // The bar was closed meanwhile.
            guard front == window else { return }
            guard let found else { return note = problem }
            guard let attachment = found else { return note = desk.setup.words.windowNotRecorded }
            session.attach(attachment, label: String(localized: "Part of the screen"))
            front = nil
            session.focus()
        }
    }
}

