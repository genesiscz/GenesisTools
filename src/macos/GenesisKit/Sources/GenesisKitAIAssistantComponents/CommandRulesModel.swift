// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/CommandRulesModel.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  CommandRulesModel.swift
//
//  What the person allows the chat to do, as the chat and the settings show and change it. Only a press writes it.
//

import Combine
import Foundation
import GenesisKitAIBorder

@MainActor
public final class CommandRulesModel: ObservableObject {
    @Published public private(set) var rules: CommandRules
    /// Every command that the app has.
    public let catalog: CommandCatalog
    /// The commands that can be allowed, in their groups.
    public var presets: [CommandPreset] { catalog.presets }

    private let save: (CommandRules) -> Void
    private let latest: (() -> CommandRules)?
    private var missing: [String: String] = [:]
    private var listening: AnyCancellable?

    /// `save` keeps what a press changed. `latest` reads the kept rules again, so that a press in one window does not
    /// overwrite a press in another, and `changes` says when to show them. Without these the rules live as long as the model.
    public init(_ rules: CommandRules, catalog: CommandCatalog = CommandCatalog([]), save: @escaping (CommandRules) -> Void = { _ in },
         latest: (() -> CommandRules)? = nil, changes: AnyPublisher<Void, Never>? = nil) {
        self.rules = rules
        self.catalog = catalog
        self.save = save
        self.latest = latest
        listening = changes?.sink { [weak self] _ in
            Task { @MainActor in self?.reload() }
        }
    }

    /// What a command needs and this Mac does not have, by the id of the command.
    public func note(missing found: [String: String]) {
        missing = found
        var next = rules
        next.missing = missing
        if next != rules { rules = next }
    }

    /// For a picture.
    public func show(_ shown: CommandRules) {
        missing = shown.missing
        rules = shown
    }

    public func reload() {
        guard let latest else { return }
        var found = latest()
        found.missing = missing
        if found != rules { rules = found }
    }

    public func set(_ level: CommandLevel, of about: CommandAbout) {
        change { $0.set(level, of: about) }
    }

    public func toggle(_ preset: CommandPreset) {
        change { $0.toggle(preset, in: catalog) }
    }

    public func add(_ preset: CommandPreset) {
        change { $0.add(preset, in: catalog) }
    }

    public func reset() {
        change { $0.takeAllBack() }
    }

    private func change(_ edit: (inout CommandRules) -> Void) {
        var next = latest?() ?? rules
        next.missing = missing
        edit(&next)
        rules = next
        save(next)
    }
}

/// How the rules are shown.
nonisolated enum CommandShown {
    static func word(_ level: CommandLevel) -> String {
        switch level {
        case .off: String(localized: "Off")
        case .ask: String(localized: "Ask")
        case .always: String(localized: "Always")
        }
    }

    static func meaning(_ level: CommandLevel) -> String {
        switch level {
        case .off: String(localized: "The chat does not offer it.")
        case .ask: String(localized: "A card shows it first.")
        case .always: String(localized: "It runs when you ask for it.")
        }
    }

    /// Where a level came from. Nil for one that nobody has changed, and for one of the preset that it stands under.
    static func origin(of about: CommandAbout, in rules: CommandRules, catalog: CommandCatalog) -> String? {
        guard rules.entries[about.id] != nil else { return nil }
        guard let preset = rules.origin(of: about, in: catalog) else { return String(localized: "Set by you") }
        // The heading above the command says its preset already.
        guard preset.id != about.preset else { return nil }
        return String(localized: "Allowed by \(preset.title)")
    }
}
