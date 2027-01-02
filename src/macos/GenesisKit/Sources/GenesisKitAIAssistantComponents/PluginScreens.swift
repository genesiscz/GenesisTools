// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/PluginScreens.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
//
//  PluginScreens.swift
//
//  What a plug-in shows of its sources. A view asks here and never looks for a plug-in by its name.
//

import AppKit
import GenesisKitAIBorder
import SwiftUI

/// One row of a menu that a plug-in adds.
public struct ScreenAction: Identifiable {
    public let id: String
    public let title: String
    public let symbol: String
    public let run: @MainActor () -> Void

    public init(id: String, title: String, symbol: String, run: @escaping @MainActor () -> Void) {
        self.id = id
        self.title = title
        self.symbol = symbol
        self.run = run
    }
}

/// The half of a plug-in that is on the screen. Each call has a default: then the chat draws the thing by itself.
public protocol PluginScreen {
    var plugin: PluginID { get }
    /// The kinds of sources that it draws and opens.
    var kinds: Set<SourceKind> { get }
    /// A picture of the source. A large one fills a card. Nil: none.
    func picture(of source: ChatSource, isLarge: Bool) -> AnyView?
    /// A small mark behind the title of the source.
    func badge(of source: ChatSource) -> AnyView?
    func actions(for source: ChatSource) -> [ScreenAction]
    /// What the menu has to read before it is shown. The card calls it when the pointer or VoiceOver reaches it.
    func load(_ source: ChatSource) async -> (any Sendable)?
    /// The whole menu of a source, with what `load` gave. Nil: the rows of `actions`.
    func menu(of source: ChatSource, loaded: (any Sendable)?) -> AnyView?
    /// A press on the source, or on its number in the text.
    func open(_ source: ChatSource)
    /// What a card and VoiceOver say of an action `own` of this plug-in. Nil: it is not one of them.
    func words(for action: CommandAction) -> ChatOrderWords.Own?
    /// A card of its own for an order of this plug-in, with what a press on it asks for. Nil: the card of the chat.
    /// A key never runs it unless the app gave the ticks and they say so.
    func card(for order: ChatOrder, ticks: ChatTicks, actions: ChatOrderActions) -> AnyView?
    /// The picture in the row of a card. Nil: the symbol of the command.
    func picture(of target: CommandTarget) -> AnyView?
    /// Something under a finished answer.
    func footer(of answer: UUID, sources: [ChatSource]) -> AnyView?
    /// Rows that stand in the menu "More" under a finished answer.
    func moreActions(of answer: UUID, sources: [ChatSource]) -> [ScreenAction]
    /// Presses in the row of an answer that failed, such as the one that asks another account. They stand before "Try
    /// Again", because they are the ones that can work.
    func failedActions(of answer: UUID) -> [ScreenAction]
}

public extension PluginScreen {
    var kinds: Set<SourceKind> { [] }
    func picture(of source: ChatSource, isLarge: Bool) -> AnyView? { nil }
    func badge(of source: ChatSource) -> AnyView? { nil }
    func actions(for source: ChatSource) -> [ScreenAction] { [] }
    func load(_ source: ChatSource) async -> (any Sendable)? { nil }
    func menu(of source: ChatSource, loaded: (any Sendable)?) -> AnyView? { nil }
    func open(_ source: ChatSource) { openPage(source.item.address) }
    func footer(of answer: UUID, sources: [ChatSource]) -> AnyView? { nil }
    func moreActions(of answer: UUID, sources: [ChatSource]) -> [ScreenAction] { [] }
    func failedActions(of answer: UUID) -> [ScreenAction] { [] }
    func words(for action: CommandAction) -> ChatOrderWords.Own? { nil }
    func card(for order: ChatOrder, ticks: ChatTicks, actions: ChatOrderActions) -> AnyView? { nil }
    func picture(of target: CommandTarget) -> AnyView? { nil }
}

/// The screens of all plug-ins.
public struct PluginScreens {
    private let all: [any PluginScreen]
    public init(_ all: [any PluginScreen] = []) { self.all = all }
    private func screen(of source: ChatSource) -> (any PluginScreen)? { all.first { $0.kinds.contains(source.item.ref.kind) } }
    public func picture(of source: ChatSource, isLarge: Bool = false) -> AnyView? { screen(of: source)?.picture(of: source, isLarge: isLarge) }
    public func badge(of source: ChatSource) -> AnyView? { screen(of: source)?.badge(of: source) }
    public func actions(for source: ChatSource) -> [ScreenAction] { screen(of: source)?.actions(for: source) ?? [] }
    public func load(_ source: ChatSource) async -> (any Sendable)? { await screen(of: source)?.load(source) }
    public func menu(of source: ChatSource, loaded: (any Sendable)?) -> AnyView {
        screen(of: source)?.menu(of: source, loaded: loaded) ?? AnyView(ForEach(actions(for: source)) { one in
            Button(one.title, systemImage: one.symbol, action: one.run)
        })
    }
    public func open(_ source: ChatSource) {
        if let screen = screen(of: source) { screen.open(source) } else { openPage(source.item.address) }
    }
    public func words(for action: CommandAction) -> ChatOrderWords.Own? { all.lazy.compactMap { $0.words(for: action) }.first }
    public func card(for order: ChatOrder, ticks: ChatTicks, actions: ChatOrderActions) -> AnyView? {
        all.lazy.compactMap { $0.card(for: order, ticks: ticks, actions: actions) }.first
    }
    public func picture(of target: CommandTarget) -> AnyView? { all.lazy.compactMap { $0.picture(of: target) }.first }
    public func footers(of answer: UUID, sources: [ChatSource]) -> [AnyView] { all.compactMap { $0.footer(of: answer, sources: sources) } }
    public func moreActions(of answer: UUID, sources: [ChatSource]) -> [ScreenAction] {
        all.flatMap { $0.moreActions(of: answer, sources: sources) }
    }
    public func failedActions(of answer: UUID) -> [ScreenAction] { all.flatMap { $0.failedActions(of: answer) } }
}

/// An address of a source was read from somewhere, so only a web page is opened.
private func openPage(_ page: URL?) {
    guard let page, ["http", "https"].contains(page.scheme?.lowercased()) else { return }
    NSWorkspace.shared.open(page)
}
