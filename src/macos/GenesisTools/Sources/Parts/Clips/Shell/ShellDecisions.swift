import Foundation

/// Keep and Drop with their way back, and the answers to the questions of Today.
extension ShellModel {
    func decide(_ id: String, _ next: ClipCard.Stage, isUndo: Bool = false) {
        guard let card = card(id), card.isShown else { return }
        guard card.gone == nil || next != .kept else { return work.notice = .init(text: "Its movie is gone, so there is nothing to keep.", isError: true) }
        let before = stage(of: card)
        // A clip that is planned or out has posts, and only its posts can change that.
        guard next != before, before != .out, before != .planned else { return }
        if !isUndo { HubMainBusy.measure("clips.clip.decide") }
        decided[id] = next
        if !isUndo, next != .new { sound(next == .kept ? .stamp : .snip) }
        if !isUndo {
            steps.append(Step(id: id, before: before, after: next))
            undone = []
        }
        Task {
            do {
                try await save(next, of: id)
            } catch {
                if decided[id] == next { decided[id] = before }
                work.notice = .init(ClipsService.failure(error, of: "clip.decide"))
            }
        }
        if !isUndo, id == chosen, next != .new, ClipsPreferences.nextAfterDecision.value(work.defaults) { goOn(after: id) }
    }

    /// Only when he wants sounds, and never into a clip that he hears.
    func sound(_ sound: ClipsSounds.Sound) {
        guard choices.sounds == .on, !player.isPlaying || player.muted else { return }
        sounds.play(sound)
    }

    func save(_ next: ClipCard.Stage, of id: String) async throws {
        let span = HubPerf.begin("clips.clip.save", id, awaits: true)
        defer { span.end() }
        guard can(ClipsAPI.Decide.name) else {
            _ = try await backend.call(ClipsAPI.SetDraft.self, .init(clipId: id, state: next == .kept ? .picked : next == .dropped ? .dropped : .draft))
            return
        }
        take(try await backend.call(ClipsAPI.Decide.self, .init(clipId: id, is: next == .new ? nil : next.rawValue)).clip)
    }

    /// A card as the service has it now, in every page that shows it.
    func take(_ card: ClipCard) {
        // A second press may have come while the first one was saved, and it wins.
        if decided[card.id] == card.stage { decided[card.id] = nil }
        if var shown = clips.value, let index = shown.firstIndex(where: { $0.id == card.id }) {
            shown[index] = card
            clips = .loaded(shown)
        }
        guard var shown = today.value else { return }
        for stream in shown.streams.indices {
            if let index = shown.streams[stream].clips.firstIndex(where: { $0.id == card.id }) { shown.streams[stream].clips[index] = card }
        }
        today = .loaded(shown)
    }

    func decideChosen(_ next: ClipCard.Stage) {
        guard let card = onStage else { return }
        // A second A never takes a keep away: that is what Undo is for. The key of a dropped clip is called "Back".
        if stage(of: card) == next, next == .kept { return }
        if next == .kept, !card.isShown { return refuse(card, "kept") }
        decide(card.id, stage(of: card) == next ? .new : next)
    }

    func goOn(after id: String) {
        let rows = order.filter(\.isShown)
        guard let now = rows.firstIndex(where: { $0.id == id }),
              let next = (rows[(now + 1)...] + rows[..<now]).first(where: { stage(of: $0) == .new }) else { return }
        following?.cancel()
        // He looked at this one without playing it, so the next one is quiet too.
        let hasPlayed = player.isPlaying || player.second > 0.1
        following = Task { [weak self] in
            try? await Task.sleep(for: ClipsMotion.nextDelay)
            guard !Task.isCancelled, let self else { return }
            self.choose(next.id, plays: hasPlayed && self.playsChosen)
        }
    }

    var isInsideClip: Bool { if case .clip = inner { true } else if case .text = inner { true } else { false } }
    /// In the editor of a clip its own steps count.
    private var isEditing: Bool { if case .clip = inner { true } else { false } }
    /// The sentences of an open video have steps of their own.
    private var isInStudio: Bool { place == .studio && inner == nil }
    /// So has the plan of a video of clips.
    private var isInVideos: Bool { place == .compilations && inner == nil }
    var undoTitle: String? { isInStudio ? studio.undoTitle : isInVideos ? compilations.undoTitle : isEditing ? work.undoTitle : steps.last.map { "Undo \(Self.word($0))" } }
    var redoTitle: String? { isInStudio ? studio.redoTitle : isInVideos ? compilations.redoTitle : isEditing ? work.redoTitle : undone.last.map { "Redo \(Self.word($0))" } }
    static func word(_ step: Step) -> String { step.answer != nil ? "the Answer" : step.rating.map { $0.isSkip ? "Skip" : "Rating" } ?? (step.isMoment ? step.after == .dropped ? "Skip" : "Bring Back" : step.after == .kept ? "Keep" : step.after == .dropped ? "Drop" : "Take Back") }

    func undo() {
        if isInStudio { return studio.undo() }
        if isInVideos { return compilations.undo() }
        guard !isEditing else { return work.undo() }
        guard let step = steps.popLast() else { return }
        HubMainBusy.measure("clips.shell.undo")
        undone.append(step)
        back(to: step.before, step, isUndo: true)
    }

    func redo() {
        if isInStudio { return studio.redo() }
        if isInVideos { return compilations.redo() }
        guard !isEditing else { return work.redo() }
        guard let step = undone.popLast() else { return }
        HubMainBusy.measure("clips.shell.redo")
        steps.append(step)
        back(to: step.after, step, isUndo: false)
    }

    func back(to stage: ClipCard.Stage, _ step: Step, isUndo: Bool) {
        following?.cancel()
        if let answer = step.answer {
            // Undo puts the step into `undone` first, so it is there when this one goes back.
            let isBack = undone.last?.id == step.id, call = isBack ? answer.undo : .init(method: answer.method, params: answer.params)
            guard let call else { return }
            return run(call.method, call.params) { [weak work] in work?.notice = isBack ? .init(text: "Taken back.") : answer.done.map { .init(text: $0, link: .undo) } }
        }
        if let rating = step.rating {
            guard let recording else { return }
            recording.rate(step.id, isUndo ? rating.before : rating.after)
            // Choosing the moment that is in front would play it.
            if recording.moment != step.id, let item = items.first(where: { $0.id == step.id }) { choose(item: item, plays: false) }
            return
        }
        if step.isMoment {
            recording?.set(step.id, stage == .dropped ? .dropped : .new)
            if stage != .dropped, let item = items.first(where: { $0.id == step.id }) { choose(item: item, plays: false) }
            return
        }
        decide(step.id, stage, isUndo: true)
        choose(step.id, plays: false)
    }

    // MARK: Questions

    /// The answer names the method of the thing that owns the question. The question goes at once and comes back when it failed.
    func answer(_ ask: ClipsAsk, _ answer: ClipsAsk.Answer) {
        HubMainBusy.measure("clips.today.answer")
        // A post goes out only from the page where he sees it, so its keys open that page and the question stays.
        if answer.method == ClipsAPI.StartPost.name, let clip = ask.about?.clipId { return open(text: clip) }
        guard var shown = today.value, let index = shown.asks.firstIndex(of: ask) else { return }
        shown.asks.remove(at: index)
        today = .loaded(shown)
        Task {
            do {
                let span = HubPerf.begin("clips.today.answer", answer.method, awaits: true)
                defer { span.end() }
                try await backend.run(answer.method, answer.params)
                if answer.undo != nil {
                    steps.append(Step(id: ask.key, answer: answer))
                    undone = []
                }
                if let done = answer.done { work.notice = .init(text: done, link: answer.undo == nil ? nil : .undo) }
                await readAll()
            } catch {
                if var now = today.value, !now.asks.contains(where: { $0.key == ask.key }) {
                    now.asks.insert(ask, at: min(index, now.asks.count))
                    today = .loaded(now)
                }
                work.notice = .init(ClipsService.failure(error, of: answer.method))
            }
        }
    }

    func can(_ method: String) -> Bool { backend.methods.contains(method) }

    /// A call without an answer that a page needs, and then everything is read again.
    func run(_ method: String, _ params: [String: ClipsJSON], then told: @escaping () -> Void = {}) {
        Task {
            do {
                let span = HubPerf.begin("clips.service.run", method, awaits: true)
                defer { span.end() }
                try await backend.run(method, params)
                told()
                await readAll()
            } catch {
                work.notice = .init(ClipsService.failure(error, of: method))
            }
        }
    }

    /// "Not this face", and "Use his cut-out anyway" for one that the check held back.
    func cutOut(_ id: String, _ shows: Bool) {
        HubMainBusy.measure("clips.clip.cover")
        Task {
            do {
                let span = HubPerf.begin("clips.clip.cover", id, awaits: true)
                defer { span.end() }
                take(try await backend.call(ClipsAPI.Cover.self, .init(clipId: id, poster: !shows)).clip)
            } catch {
                work.notice = .init(ClipsService.failure(error, of: "clip.cover"))
            }
        }
    }
}
