import Foundation

// The captions of the clip as a style, a place and small changes. A choice is a change of the clip like any other.
extension ClipsWindowModel {
    var canChooseStyles: Bool { clip.value?.captions?.params?.contains { $0.id == "style" } == true && gallery.answer?.styles.isEmpty == false }

    /// The name of the style that the look has. The gallery knows the own styles by name, and its choice comes one answer later.
    var captionStyleTitle: String? {
        guard let captions = look?.captions else { return nil }
        return captions.value.flatMap { gallery.style($0)?.title } ?? (captions.value == "off" ? gallery.chosen?.title : nil) ?? captions.title
    }

    /// The four captions of the short row, for a service that has styles.
    func captionChoice(_ choice: ClipsLook.Choice, of captions: ClipsProposal) -> ClipsLook.Choice? {
        guard gallery.answer != nil, captions.params?.contains(where: { $0.id == "style" }) == true else { return nil }
        let now = (captions.values?["style"] ?? nil)?.text, blocked = choice.options.first { $0.id == "on" }?.blocked
        return .init(value: choice.value == "off" ? "off" : now,
                     options: [.init(id: "off", title: "Off")] + gallery.short(now).map { .init(id: $0.id, title: $0.title, blocked: blocked) })
    }

    func openStyles() {
        guard canChooseStyles, let id = clip.value?.clip.id else { return }
        leaveSource()
        tool = .captions
        gallery.open()
        gallery.read(id)
    }

    /// Two of his own words, so that a look shows what he gets.
    var sampleWords: String {
        let words = clip.value?.words ?? []
        func said(_ count: Int, _ letters: ClosedRange<Int>) -> String? {
            TimelineWords.phrases(words).lazy.map { words[$0.words.prefix(count)].map { $0.text.trimmingCharacters(in: .punctuationCharacters) } }
                .filter { $0.count == count }.map { $0.joined(separator: " ") }.first { letters.contains($0.count) }
        }
        // The first two words of a phrase, short enough for the smallest tile.
        return said(2, 6...10) ?? said(1, 4...10) ?? said(2, 2...16) ?? "Your words"
    }

    /// The line of the captions in the finished picture, 0...1 from the top.
    var captionHeight: Double {
        let boxes = clip.value?.captions?.handles?.map(\.box) ?? []
        return boxes.isEmpty ? 0.62 : boxes.reduce(0) { $0 + $1.y + $1.height / 2 } / Double(boxes.count)
    }

    func turnCaptions(on: Bool) {
        guard on else { return setCaptions("Captions off") { .init(clipId: $0, replace: $1, off: true) } }
        // They come back with the style and every value that they had.
        setCaptions("Captions on") { .init(clipId: $0, replace: $1) }
    }

    func choose(style: ClipsCaptions.Style) {
        guard clip.value?.look?.captions.value != style.id || gallery.answer?.chosen?.changes.isEmpty == false else { return }
        setCaptions("Captions: \(style.title)") { .init(clipId: $0, styleId: style.id, replace: $1) }
    }

    func choose(follow: ClipsCaptions.Follow) {
        guard follow.blocked == nil, follow.id != gallery.answer?.chosen?.follow else { return }
        setCaptions("Captions: \(follow.title)") { .init(clipId: $0, follow: follow.id, replace: $1) }
    }

    func setCaptions(_ name: String, _ asked: @escaping (_ clip: String, _ replace: Bool?) -> ClipsAPI.SetCaptions.Params) {
        player.pause()
        change(name, then: { [weak self] in
            guard let self else { return }
            self.gallery.forgetMovies()
            self.gallery.read(self.clip.value?.clip.id)
            await self.gallery.reading?.value
            self.gallery.release()
            self.captionShelf.release()
        }, over: { [backend] id in try await backend.call(ClipsAPI.SetCaptions.self, asked(id, true)) }) { [backend] id in try await backend.call(ClipsAPI.SetCaptions.self, asked(id, nil)) }
    }

    func handle(style param: ClipsParam) -> ParamHandle {
        ParamHandle(param: param, value: gallery.value(param.id), options: param.options ?? [],
                    move: { [weak self] in self?.gallery.hold(param.id, $0) },
                    settle: { [weak self] value in
                        self?.gallery.hold(param.id, value)
                        self?.setCaptions("\(param.label)\(value.number.map { " \(param.words($0))" } ?? "")") { .init(clipId: $0, changes: [param.id: value], replace: $1) }
                    })
    }

    /// These captions in every new clip, or in every new clip of this streamer. The clip on screen stays as it is.
    func keepCaptions(for scope: ClipsAPI.SetCaptions.Scope) {
        guard let detail = clip.value, let chosen = gallery.answer?.chosen else { return }
        let changes = chosen.changes.compactMapValues { $0 }
        Task {
            do {
                _ = try await backend.call(ClipsAPI.SetCaptions.self, .init(clipId: detail.clip.id, styleId: chosen.styleId, follow: chosen.follow, changes: changes, remember: scope))
                await refreshClip(detail.clip.id)
                notice = Notice(text: "Every new clip\(scope == .creator ? " of \(detail.clip.streamer.map(streamerName) ?? "")" : "") gets these captions.")
            } catch {
                fail(error, "captions.set")
            }
        }
    }

    /// The changed style under a name of its own, for every clip.
    func saveStyle(as title: String) {
        guard let chosen = gallery.answer?.chosen else { return }
        let edited = clip.value?.clip.id
        Task {
            do {
                let style = try await backend.call(ClipsAPI.SaveStyle.self, .init(title: title, styleId: chosen.styleId, changes: chosen.changes.compactMapValues { $0 })).style
                gallery.read(clip.value?.clip.id)
                await gallery.reading?.value
                // The style is saved for every clip. Only the clip that it was made from takes it at once.
                guard clip.value?.clip.id == edited else { return }
                choose(style: style)
            } catch {
                fail(error, "captions.save")
            }
        }
    }

    func forget(style: ClipsCaptions.Style) {
        Task {
            do {
                _ = try await backend.call(ClipsAPI.ForgetStyle.self, .init(styleId: style.id))
                gallery.read(clip.value?.clip.id)
                notice = Notice(text: "“\(style.title)” is out of your styles. A clip that has it keeps it.")
            } catch {
                fail(error, "captions.forget")
            }
        }
    }
}
