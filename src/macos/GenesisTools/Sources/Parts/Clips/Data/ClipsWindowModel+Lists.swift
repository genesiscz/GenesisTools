import Foundation

// The effects of the clip, which one is selected, and the picture that follows the selection.
extension ClipsWindowModel {
    /// Open ones first, then what was decided; inside each in the order of the clip.
    var proposals: [ClipsProposal] {
        (clip.value?.proposals ?? []).filter { $0.effect != Self.hookEffect }.sorted { ($0.state == .dropped ? 1 : 0, $0.atSec) < ($1.state == .dropped ? 1 : 0, $1.atSec) }
    }

    var proposal: ClipsProposal? { clip.value?.proposals.first { $0.id == selectedProposal } }

    /// The effects that lay the clip out: where the face and the game stand.
    static let layoutEffects: Set<String> = ["face-over-game", "breathing-layout", "head-center", "whole-picture", "wide-layout", "square-layout"]
    /// They protect the clip and draw nothing, so there is nothing to switch on.
    static let warnings: Set<String> = ["own-captions", "cut-warning", "do-not-clip", "music-warning", "sponsor-warning", "casino-warning", "mail-warning", "other-faces"]
    /// The effects that a question at the top of the editor asks for.
    static let asked = layoutEffects.union([CaptionStyle.effect, hiddenWord])
    static let hookEffect = "hook-text"
    /// A hidden word stands in the lane of the rude words, and the tool Words has its values.
    static let hiddenWord = "bleep"
    /// The hooks as an effect: one proposal with a version for each hook. It has a tab of its own.
    var hook: ClipsProposal? { clip.value?.proposals.first { $0.effect == Self.hookEffect } }

    /// The version a person looks at, else the one the proposal holds.
    func variant(of proposal: ClipsProposal) -> String? {
        guard let versions = proposal.variants, !versions.isEmpty else { return nil }
        return chosenVariants[proposal.id] ?? proposal.variant ?? versions[0].id
    }

    /// The name the service takes: `<id>`, or `<id>:<version>`.
    func reference(_ proposal: ClipsProposal) -> String {
        variant(of: proposal).map { "\(proposal.id):\($0)" } ?? proposal.id
    }

    func pick(variant id: String, of proposal: ClipsProposal) {
        chosenVariants[proposal.id] = id
        if proposal.effect == Self.hookEffect, let words = proposal.variants?.first(where: { $0.id == id })?.title { save(hook: words) }
        selectedProposal = proposal.id
        preview.showsWhole = false
        askPreview(plays: ClipsPreferences.playOnSelect.value(defaults))
    }

    var isClip: Bool { clipID != nil }

    var content: TimelineContent? {
        guard isClip else { return nil }
        return clip.value.map { TimelineContent(clip: $0, titles: effects.titles, tints: effects.tints, moments: marked, scene: tool == .layout ? scene?.id : nil, items: items, notes: noteLooks, tool: tool, rude: rudeWords) }
    }

    func pick(proposal id: String) {
        guard let next = clip.value?.proposals.first(where: { $0.id == id }) else { return }
        HubMainBusy.measure("clips.proposal.pick")
        edit.word = nil
        selectedProposal = id
        tool = tool(of: next)
        // A movie that plays starts a second before the effect. One that stands shows it at its best.
        let plays = ClipsPreferences.playOnSelect.value(defaults)
        player.seek(plays ? max(0, next.atSec - 1) : next.seenAtSec ?? max(0, next.atSec - 1))
        preview.showsWhole = false
        askPreview(plays: plays)
    }

    /// ↑ and ↓: the effect before or after the chosen one, or the next idea for the hook.
    func step(_ by: Int) {
        if tool != .text {
            let rows = proposals
            guard !rows.isEmpty else { return }
            let now = rows.firstIndex { $0.id == selectedProposal }
            pick(proposal: rows[now.map { min(rows.count - 1, max(0, $0 + by)) } ?? 0].id)
        } else if !hookIdeas.isEmpty {
            // Each one shows on the picture, and Return takes it.
            let ideas = hookIdeas, now = ideas.firstIndex(of: hookWords)
            type(hook: ideas[now.map { min(ideas.count - 1, max(0, $0 + by)) } ?? 0])
        }
    }
}

extension ClipsProposal {
    @MainActor var isLayoutInClip: Bool { state == .accepted && ClipsWindowModel.layoutEffects.contains(effect) }
}

extension ClipsDetail {
    /// The scenes have a layout that is only proposed: until somebody takes one, the clip shows the whole stream.
    var isLayoutIdea: Bool {
        let layouts = proposals.filter { ClipsWindowModel.layoutEffects.contains($0.effect) }
        return !layouts.isEmpty && !layouts.contains { $0.state == .accepted }
    }
}
