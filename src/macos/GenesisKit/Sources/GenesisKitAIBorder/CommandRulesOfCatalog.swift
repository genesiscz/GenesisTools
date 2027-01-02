// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/CommandRulesOfCatalog.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// What the rules of the person mean for the commands of one app. The app gives its commands as a `CommandCatalog`.

extension CommandCatalog {
    /// One press can allow something of it. A preset of commands that always show a card has no button.
    public func canAllow(_ preset: CommandPreset) -> Bool { abouts(of: preset).contains { $0.ceiling == .always } }
}

extension CommandRules {
    /// The preset that an entry came from.
    public func origin(of about: CommandAbout, in catalog: CommandCatalog) -> CommandPreset? {
        entries[about.id]?.preset.flatMap { id in catalog.presets.first { $0.id == id } }
    }

    /// What the person alone switched off. No preset turns it on again.
    private func isKeptOff(_ about: CommandAbout) -> Bool {
        entries[about.id].map { $0.level == .off && $0.preset == nil } ?? false
    }

    /// Allows everything of the preset, each as far as it can be allowed.
    public mutating func add(_ preset: CommandPreset, in catalog: CommandCatalog, now: Date = Date()) {
        for about in catalog.abouts(of: preset) where !isKeptOff(about) {
            entries[about.id] = Entry(level: about.ceiling, preset: preset.id, since: now)
        }
    }

    /// Takes back what the button of the preset set. What the person set alone stays.
    public mutating func remove(_ preset: CommandPreset, in catalog: CommandCatalog) {
        for about in catalog.abouts(of: preset) where entries[about.id]?.preset == preset.id { entries[about.id] = nil }
    }

    /// A press on a preset: everything of it, or nothing of it when everything is allowed already.
    public mutating func toggle(_ preset: CommandPreset, in catalog: CommandCatalog, now: Date = Date()) {
        guard coverage(of: preset, in: catalog) == .all else { return add(preset, in: catalog, now: now) }
        remove(preset, in: catalog)
        // What runs from the start has no entry to take back, so the person's press says it.
        for about in catalog.abouts(of: preset) where about.ceiling == .always && level(of: about) == .always {
            set(.ask, of: about, now: now)
        }
    }

    /// The part of a preset that runs without a question, of the part that can.
    public func coverage(of preset: CommandPreset, in catalog: CommandCatalog) -> Coverage {
        let can = catalog.abouts(of: preset).filter { $0.ceiling == .always && !isKeptOff($0) }
        let runs = can.count { level(of: $0) == .always }
        return runs == 0 ? .none : runs == can.count ? .all : .some
    }

    /// What runs without a question.
    public func allowed(in catalog: CommandCatalog) -> [CommandAbout] {
        catalog.abouts.filter { level(of: $0) == .always }
    }
}
