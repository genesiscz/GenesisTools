import Foundation

// The rude words of the open clip: the level that says what is hidden, and the hand that is stronger than it.
extension ClipsWindowModel {
    var audience: ClipsAudience? { clip.value?.audience }

    /// The step under the hand while it moves the dial, else the one that the clip has.
    var audienceShown: String? { audienceTried ?? audience?.level }

    /// What the lane shows: the words as they are, and while the dial moves, as they would be.
    var rudeWords: [TimelineContent.Rude] {
        guard let audience else { return [] }
        let step = audienceTried.flatMap(audience.step), chosen = chosenRude?.id
        return audience.words.filter { audience.shows($0, trying: step) }.map { word in
            let turns = step.map { $0.hides.contains(word.id) || $0.shows.contains(word.id) } ?? false, isHidden = word.hidden != turns
            let text = word.isScream ? ClipsRudeWord.scream(isSoft: isHidden) : isHidden ? word.hidden ? word.reads : Self.dots(word.text) : word.text
            return .init(id: word.id, text: text, from: word.fromSec, to: word.toSec, isHidden: isHidden, isScream: word.isScream, isByHand: word.by == .hand, turns: turns, isChosen: word.id == chosen)
        }
    }

    /// The word or the scream that a person chose last.
    var chosenRude: ClipsRudeWord? { element?.kind == ClipsKind.rude ? element.flatMap { rudeWord($0.id) } : nil }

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
        let does = words.allSatisfy(\.isScream) ? hidden ? "Soften" : "Loud Again:" : hidden ? "Hide" : "Hear"
        change("\(does) \(name)") { [backend] id in
            try await backend.call(ClipsAPI.TurnWords.self, .init(clipId: id, ids: words.map(\.id), hidden: hidden))
        }
    }

    // MARK: How they are hidden

    /// The word that the values are for; nil: all of them.
    var mixedWord: ClipsRudeWord? { mixes.isForOne ? chosenRude.flatMap { $0.isScream ? nil : $0 } : nil }

    /// What the controls stand at: under the hand, for the chosen word, or for all.
    var mixShown: ClipsMix { (mixedWord?.mix ?? audience?.mix ?? ClipsMix()).with(mixes.hand.mapValues { $0 }) }

    /// The ready mix that the word or the clip has now.
    var mixChosen: String? {
        let usual = { (id: String) in self.mixes.answer?.ways.params.first { $0.id == id }?.default }, now = mixShown
        return mixes.sets.first { set in set.values.allSatisfy { id, value in (now[id] ?? usual(id)) == (value ?? usual(id)) } }?.id
    }

    /// A mix, or single values of it, for one word or for all of the clip.
    func hide(with set: ClipsMixSet? = nil, values: [String: ClipsValue?] = [:], named name: String) {
        let word = mixedWord, more = (set?.values ?? [:]).merging(values) { _, new in new }
        if var shown = clip.value, var audience = shown.audience {
            for index in audience.words.indices where !audience.words[index].isScream {
                if word == nil, audience.words[index].hidden { audience.words[index].mix = audience.words[index].mix?.with(more) }
                if word?.id == audience.words[index].id {
                    audience.words[index].mix = (audience.words[index].mix ?? audience.mix ?? ClipsMix()).with(more)
                    audience.words[index].ownMix = true
                }
            }
            if word == nil { audience.mix = (audience.mix ?? ClipsMix()).with(more) }
            shown.audience = audience
            clip = .loaded(shown)
        }
        change(word == nil ? "\(name) for All Words" : "\(name) for \(word?.name ?? "")", then: { [weak self] in self?.mixes.release() }) { [backend] id in
            try await backend.call(ClipsAPI.HideHow.self, .init(clipId: id, ids: word.map { [$0.id] }, set: set?.id, values: values.isEmpty ? nil : values))
        }
    }

    /// The chosen word is hidden like all others again.
    func hideAsOthers(_ word: ClipsRudeWord) {
        let own = word.mix?.values.mapValues { _ in ClipsValue?.none } ?? [:]
        change("\(word.name) as All Others") { [backend] id in try await backend.call(ClipsAPI.HideHow.self, .init(clipId: id, ids: [word.id], values: own)) }
    }

    func handle(mix param: ClipsParam) -> ParamHandle {
        ParamHandle(param: param, value: mixShown[param.id] ?? param.default, options: param.options ?? [],
                    move: { [weak self] in self?.mixes.hold(param.id, $0) },
                    settle: { [weak self] value in
                        guard let self else { return }
                        if param.id == "sound", value.text == "own" { return self.chooseSound() }
                        guard self.mixShown[param.id] != value || self.mixes.hand[param.id] != nil else { return }
                        self.mixes.hold(param.id, value)
                        self.hide(values: [param.id: value], named: param.options?.first { $0.id == value.text }?.title ?? param.label)
                    })
    }

    /// A sound of his own over the words. The service copies it, so the clip keeps it when the file goes.
    func chooseSound() {
        ClipsFilePanel.choose(["wav", "mp3", "m4a", "aiff", "caf"], "The sound that plays over a hidden word. You need the right to use it.") { [weak self] path in
            self?.hide(values: ["sound": .text("own"), "file": .text(path)], named: "Your Sound")
        }
    }

    func saveMix(as title: String) {
        // What nobody chose follows the usual value, so it is not part of the mix.
        let values = mixShown.values.filter { $0.value != nil }
        Task {
            do {
                mixes.took(try await backend.call(ClipsAPI.SaveMix.self, .init(title: title, values: values)).set)
                notice = Notice(text: "“\(title)” stands with the ready ones, in every clip.")
            } catch { fail(error, "audience.save") }
        }
    }

    func forget(mix set: ClipsMixSet) {
        Task {
            do {
                _ = try await backend.call(ClipsAPI.ForgetMix.self, .init(set: set.id))
                mixes.forgot(set)
                notice = Notice(text: "“\(set.title)” is gone. Words that are hidden with it stay as they are.")
            } catch { fail(error, "audience.forget") }
        }
    }

    /// This mix in every new clip, or in every new clip of this streamer. The clips that are made stay.
    func keepMix(for scope: ClipsAPI.Scope) {
        let streamer = clip.value?.clip.streamer, values = mixShown.values.compactMapValues { $0 }
        Task {
            do {
                _ = try await backend.call(ClipsAPI.EffectDefaults.self, .init(effect: "bleep", scope: scope, streamer: scope == .streamer ? streamer : nil, values: values))
                notice = Notice(text: "Every new clip\(scope == .all ? "" : " of \(streamer.map(streamerName) ?? "")") hides its words like this.")
            } catch { fail(error, "effect.defaults") }
        }
    }

    // MARK: What is rude

    /// Remembers what a word is. This clip follows at once; what he turned over himself stays.
    func learn(_ text: String, rude: Bool?, for scope: ClipsAPI.LearnWord.Scope) {
        let who = scope == .all ? "for Everybody" : "for \(clip.value?.clip.streamer.map(streamerName) ?? "Him")"
        change(rude == nil ? "Do Not Ask Again" : rude == true ? "Always Hide “\(text)” \(who)" : "“\(text)” Is Not Rude \(who)") { [backend] id in
            try await backend.call(ClipsAPI.LearnWord.self, .init(clipId: id, text: text, rude: rude, scope: scope))
        }
    }

    /// Any word can be hidden, also a harmless one: that is a joke too.
    func hide(said words: [ClipsSpoken]) {
        guard !words.isEmpty else { return }
        change("Hide \(words.count == 1 ? "“\(words[0].text)”" : Plural.count(words.count, "Word"))") { [backend] id in
            try await backend.call(ClipsAPI.TurnWords.self, .init(clipId: id, at: words.map { ($0.fromSec + $0.toSec) / 2 }, hidden: true))
        }
    }

    /// A way out of a dangerous word: the word is hidden with its sound, or the music of the clip goes.
    func takeWayOut(_ way: DangerWay, at second: Double) {
        guard let detail = clip.value else { return }
        switch way {
        case .hideWord:
            change("Hide the Word") { [backend] id in try await backend.call(ClipsAPI.TurnWords.self, .init(clipId: id, at: [second], hidden: true)) }
        case .musicOut:
            if let there = detail.proposals.first(where: { $0.effect == "music-out" }) { set(there, on: true) } else { add("music-out", at: second) }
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
        change("Who May Watch: \(step.title)") { [backend] clip in
            try await backend.call(ClipsAPI.SetLook.self, .init(clipId: clip, look: ["audience": .text(id)]))
        }
    }
}
