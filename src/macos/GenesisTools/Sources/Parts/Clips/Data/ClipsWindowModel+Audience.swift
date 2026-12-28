import Foundation

// The rude words of the open clip: the level that says what is hidden, and the hand that is stronger than it.
extension ClipsWindowModel {
    var audience: ClipsAudience? { clip.value?.audience }

    /// The step under the hand while it moves the dial, else the one that the clip has.
    var audienceShown: String? { audienceTried ?? audience?.level }

    /// What the lane shows: the words as they are, and while the dial moves, as they would be.
    var rudeWords: [TimelineContent.Rude] {
        guard let audience else { return [] }
        let step = audienceTried.flatMap(audience.step), chosen = element?.kind == ClipsKind.rude ? element?.id : nil
        return audience.words.map { word in
            let turns = step.map { $0.hides.contains(word.id) || $0.shows.contains(word.id) } ?? false, isHidden = word.hidden != turns
            return .init(id: word.id, text: isHidden ? word.hidden ? word.reads : Self.dots(word.text) : word.text, from: word.fromSec, to: word.toSec,
                         isHidden: isHidden, isByHand: word.by == .hand, turns: turns, isChosen: word.id == chosen)
        }
    }

    /// How a hidden word is written before the service says it.
    private static func dots(_ word: String) -> String { word.isEmpty ? "" : String(word.prefix(1)) + String(repeating: "•", count: min(4, max(1, word.count - 1))) }

    func rudeWord(_ id: String) -> ClipsRudeWord? { audience?.words.first { $0.id == id } }

    /// One click on its bar turns a word over, in both directions.
    func turn(rude id: String) {
        guard let word = rudeWord(id) else { return }
        choose(ItemRef(kind: ClipsKind.rude, id: id))
        turn([word], hidden: !word.hidden)
    }

    func turn(_ words: [ClipsRudeWord], hidden: Bool) {
        guard let first = words.first, var shown = clip.value else { return }
        let ids = Set(words.map(\.id))
        // The bar answers in the same frame; the sound and the captions follow as soon as the service has them.
        if var audience = shown.audience {
            for index in audience.words.indices where ids.contains(audience.words[index].id) { audience.words[index].turn(hidden) }
            shown.audience = audience
            clip = .loaded(shown)
        }
        let name = words.count == 1 ? first.name : Plural.count(words.count, "Word")
        change("\(hidden ? "Hide" : "Hear") \(name)") { [backend] id in
            try await backend.call(ClipsAPI.TurnWords.self, .init(clipId: id, at: words.map { ($0.fromSec + $0.toSec) / 2 }, hidden: hidden))
        }
    }

    /// Any word can be hidden, also a harmless one: that is a joke too.
    func hide(said words: [ClipsSpoken]) {
        guard !words.isEmpty else { return }
        change("Hide \(words.count == 1 ? "“\(words[0].text)”" : Plural.count(words.count, "Word"))") { [backend] id in
            try await backend.call(ClipsAPI.TurnWords.self, .init(clipId: id, at: words.map { ($0.fromSec + $0.toSec) / 2 }, hidden: true))
        }
    }

    /// Everything that he turned over goes back to the level.
    func giveBackWords() {
        change("Back to the Level") { [backend] id in try await backend.call(ClipsAPI.TurnWords.self, .init(clipId: id, at: nil, hidden: nil)) }
    }

    /// The hand let the dial go. The same level again puts the words right that a clip from before does not follow yet.
    func setAudience(_ id: String) {
        audienceTried = nil
        guard let audience, let step = audience.step(id), id != audience.level || !audience.open.isEmpty, var shown = clip.value else { return }
        shown.audience?.level = id
        for index in audience.words.indices {
            let word = audience.words[index]
            if step.hides.contains(word.id) { shown.audience?.words[index].hidden = true } else if step.shows.contains(word.id) { shown.audience?.words[index].hidden = false }
        }
        clip = .loaded(shown)
        change("For: \(step.title)") { [backend] clip in
            try await backend.call(ClipsAPI.SetLook.self, .init(clipId: clip, look: ["audience": .text(id)]))
        }
    }
}
