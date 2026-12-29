import Foundation

/// The first step of a video: its shape and its clips. Nothing is drawn until somebody asks for it.
extension CompilationModel {
    func startNew() {
        HubMainBusy.measure("clips.videos.new")
        isNew = true
        player.pause()
    }

    func pick(_ id: String) {
        HubMainBusy.measure("clips.videos.pick")
        if let at = picks.firstIndex(of: id) { picks.remove(at: at) } else { picks.append(id) }
    }

    func movePick(_ id: String, to place: Int) {
        guard let now = picks.firstIndex(of: id) else { return }
        picks.remove(at: now)
        picks.insert(id, at: min(max(0, place), picks.count))
    }

    /// The clips that can go into a video: finished, on this Mac, not dropped, and no video of clips itself. The best first.
    func offered(_ stage: (ClipCard) -> ClipCard.Stage) -> [ClipCard] {        func worth(_ card: ClipCard) -> Double { card.why.map { $0.score * $0.weight }.reduce(0, +) }
        return cards().filter { $0.isShown && $0.gone == nil && Self.video(of: $0.id) == nil && stage($0) != .dropped }
            .enumerated().sorted { (worth($0.element), -$0.offset) > (worth($1.element), -$1.offset) }.map(\.element)
    }

    func takeBest(_ count: Int, of cards: [ClipCard]) { picks = cards.prefix(count).map(\.id) }

    /// The plan is made, nothing is drawn yet, and the board opens.
    func layOut(now: Date = .now) {
        guard !picks.isEmpty, !isStarting, can(ClipsAPI.CompilationNew.name) else { return }
        isStarting = true
        HubMainBusy.measure("clips.videos.layOut")
        let title = Self.title(of: picks.compactMap(card).compactMap(\.streamer).map(nameOf), now)
        Task {
            defer { isStarting = false }
            do {
                let span = HubPerf.begin("clips.videos.layOut", "\(picks.count)", awaits: true)
                defer { span.end() }
                let made = try await backend.call(ClipsAPI.CompilationNew.self, .init(title: title, format: shape, clipIds: picks))
                (picks, isNew) = ([], false)
                open(made: made)
                await readList()
            } catch { tell(.init(ClipsService.failure(error, of: ClipsAPI.CompilationNew.name))) }
        }
    }

    /// "Alice and Bob, December": who plays, and the month. Many of them are only counted.
    static func title(of names: [String], _ now: Date) -> String {
        let month = now.formatted(.dateTime.month(.wide).locale(Locale(identifier: "en_GB"))), who = names.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
        switch who.count {
        case 0: return "Video of \(month)"
        case 1, 2: return "\(who.joined(separator: " and ")), \(month)"
        default: return "\(NumberWords.of(who.count).capitalized) streamers, \(month)"
        }
    }

    func forget(_ id: String) {
        HubMainBusy.measure("clips.videos.forget")
        Task {
            do {
                let span = HubPerf.begin("clips.videos.forget", id, awaits: true)
                defer { span.end() }
                let left = try await backend.call(ClipsAPI.CompilationForget.self, .init(id: id)).compilations
                if openId == id { close() }
                if let now = list.value { list = .loaded(.init(compilations: left, formats: now.formats, fields: now.fields)) }
                await readList()
            } catch { tell(.init(ClipsService.failure(error, of: ClipsAPI.CompilationForget.name))) }
        }
    }
}
