import Foundation

/// What a person does with one sentence: choose it, write it, put the right number in, say yes to it, give it a page.
extension StudioModel {
    /// The state that a launch names, for a picture of it.
    func show(face name: String) {
        switch name {
        case "source": showsSource = true
        case "edit": edit(chosen)
        case "new": edit(nil)
        case "out": if let chosen { takeOut(chosen) }
        case "fixed": if let row, let first = row.fixes.first { fix(row.id, first) }
        case "bill": readBill()
        case "make": make()
        case "rewrite": askWrite()
        case "kind": editKind(new: true)
        case "takes": if let chosen { showTakes(chosen) }
        case "order": if let chosen { orderPicture(chosen) }
        case "priced":
            if let chosen { orderPicture(chosen) }
            if case .make(let order) = sheet {
                order.words = "A thick cloud over a hot planet, seen from above"
                Task {
                    // Ten seconds for the services, and none after the sheet was closed.
                    for _ in 0..<100 {
                        guard case .make(let open) = sheet, open === order else { return }
                        if order.pictures != nil || order.servicesFailure != nil { break }
                        try? await Task.sleep(for: .milliseconds(100))
                    }
                    askPrice(of: order)
                }
            }
        case "find": if let chosen { findPicture(chosen) }
        case "found": if let chosen { findPicture(chosen); if case .find(let finder) = sheet { finder.words = "venus"; finder.search() } }
        case "own": if let chosen { findPicture(chosen); if case .find(let finder) = sheet { finder.place = .own } }
        case "writing": if let studio { writing = Writing(kind: .write, jobId: "job-write", words: "Reading en.wikipedia.org", before: studio.video.scenes) }
        default: break
        }
    }

    func choose(_ id: String, source: Bool? = nil) {
        if draft != nil, draft?.scene != id { save() }
        if chosen != id {
            HubMainBusy.measure("clips.studio.choose")
            chosen = id
            (showsSource, sourceFailure) = (false, nil)
            seek()
            drawPictures()
        }
        if let source { showsSource = source }
    }

    /// Up and down go over the sentences of the open video. In the list they go over the rows of posters.
    func step(_ by: Int) {
        guard isOpen else { return walk(down: by) }
        guard !rows.isEmpty else { return }
        let now = rows.firstIndex { $0.id == chosen }
        choose(rows[now.map { min(rows.count - 1, max(0, $0 + by)) } ?? 0].id)
    }

    /// The arrows over the posters, group by group as they stand on the page.
    func walk(across: Int = 0, down: Int = 0) {
        guard let list = list.value else { return }
        chosenVideo = TileRows(list.groups.map { $0.videos.map(\.id) }, columns: columns).step(from: chosenVideo, across: across, down: down) ?? chosenVideo
    }

    func edit(_ id: String?) {
        guard can(ClipsAPI.StudioSet.name) else { return tell(.init(.newerService("Changing a sentence"))) }
        readCues()
        guard let id else {
            HubMainBusy.measure("clips.studio.newSentence")
            return draft = Draft(scene: nil, say: "")
        }
        guard let scene = studio?.video.scenes.first(where: { $0.id == id }) else { return }
        choose(id)
        if let cued = Self.cued(scene, language) { return draft = Draft(scene: id, say: cued) }
        draft = Draft(scene: id, say: scene.say, spoken: scene.sayAs ?? StudioNumbers.spoken(scene.say, language), isSpokenOwn: scene.sayAs != nil)
    }

    /// The sentence with its cues, when the voice reads the same words as the captions show. It is typed in one field then, and
    /// the service keeps the cues out of the captions. Only digits need a second field.
    private static func cued(_ scene: StudioScene, _ language: String) -> String? {
        guard let own = scene.sayAs, own != scene.say, StudioNumbers.spoken(scene.say, language) == nil, SpeechCue.plain(own) == SpeechCue.plain(scene.say) else { return nil }
        return own
    }

    func readCues() {
        guard let voice = studio?.video.series.voice, voice != cuesVoice else { return }
        (voiceCues, cuesVoice, cuesFailure) = ([], voice, nil)
        Task {
            do {
                let cues = try await voices.cues(voice)
                if cuesVoice == voice { voiceCues = cues }
            } catch {
                // It can be asked for again, with the key beside the reason or with the next sentence.
                if cuesVoice == voice { (cuesVoice, cuesFailure) = (nil, ClipsService.failure(error, of: "voices.cues")) }
                HubPerf.log("clips.studio.cues: \(error.localizedDescription)")
            }
        }
    }

    func type(_ say: String) {
        guard var now = draft, now.say != say else { return }
        now.say = say
        let idea = StudioNumbers.spoken(say, language, opening: Self.ownOpening(draft)), isRead = StudioNumbers.spoken(say, language) == nil
        // Older spoken words under a new sentence would let the voice say something else than the captions.
        if isRead || !now.isSpokenOwn || now.scene.flatMap({ id in studio?.video.scenes.first { $0.id == id } })?.sayAs == now.spoken { (now.spoken, now.isSpokenOwn) = (idea, false) }
        draft = now
    }

    /// The cues before the words of the voice that do not stand in the caption too. Those of the caption come with its words.
    private static func ownOpening(_ draft: Draft?) -> String {
        let all = SpeechCue.opening(of: draft?.spoken ?? ""), typed = SpeechCue.opening(of: draft?.say ?? "")
        if all.hasSuffix(typed) { return String(all.dropLast(typed.count)) }
        return all.hasPrefix(typed) ? String(all.dropFirst(typed.count)) : all
    }

    func type(spoken: String) {
        draft?.spoken = spoken
        draft?.isSpokenOwn = true
    }

    func save() {
        guard let done = draft else { return }
        // What is typed stays in its field until Claude is done or stopped.
        guard writing?.kind != .write else { return tell(.init(text: "Claude is writing this video. Stop it to save your sentence.")) }
        draft = nil
        let say = done.say.split(whereSeparator: \.isWhitespace).joined(separator: " "), spoken = done.spoken.flatMap { $0.isEmpty || $0 == say ? nil : $0 }
        guard !say.isEmpty else { return }
        if let id = done.scene {
            let language = language
            change("Change a Sentence") { scenes in
                scenes.map { scene in
                    guard scene.id == id, scene.say != say || scene.sayAs != spoken, spoken != nil || Self.cued(scene, language) != say else { return scene }
                    return scene.says(say, as: spoken).claiming(scene.claimFields.map { claim in
                        claim.setting("part", .text(StudioNumbers.follow(claim["part"]?.string ?? "", from: scene.say, to: SpeechCue.plain(say), language)))
                    })
                }
            }
        } else {
            let name = Self.free(in: studio?.video.scenes ?? []), picture = firstPicture(for: say)
            change("Add a Sentence") { $0 + [StudioScene(id: name, say: say, sayAs: spoken, shot: picture)] }
            choose(name)
        }
    }

    private static func free(in scenes: [StudioScene]) -> String {
        (1...).lazy.map { "s\($0)" }.first { name in !scenes.contains { $0.id == name } } ?? "s"
    }

    /// A new sentence goes on with the picture before it. The first one asks the question itself.
    private func firstPicture(for say: String) -> ClipsJSON {
        studio?.video.scenes.last?.shots.last
            ?? .fields(["from": .text("drawing"), "drawing": .text("source-line"),
                        "values": .fields(["title": .text("?"), "label": .text(studio?.video.series.title ?? ""), "lines": .list([.text(studio?.video.question ?? say)])])])
    }

    func takeOut(_ id: String) {
        guard let row = rows.first(where: { $0.id == id }) else { return }
        draft = nil
        let next = rows.indices.contains(row.number) ? rows[row.number].id : rows.dropLast().last?.id
        change("Take Out") { scenes in scenes.filter { $0.id != id } }
        if !rows.contains(where: { $0.id == id }) { (takenOut, chosen) = (row.say, next) }
    }

    func move(_ id: String, by: Int) {
        change("Move") { scenes in
            guard let now = scenes.firstIndex(where: { $0.id == id }), scenes.indices.contains(now + by) else { return nil }
            var next = scenes
            next.swapAt(now, now + by)
            return next
        }
    }

    func fix(_ id: String, _ fix: StudioRow.Fix) {
        let language = language
        change("Fix a Number") { scenes in scenes.map { $0.id == id ? StudioRow.fixed($0, fix, language) : $0 } }
        showsSource = true
    }

    /// A photo that the video has already: it costs nothing and moves slowly.
    func show(photo: String, in id: String) {
        change("Change the Picture") { scenes in
            scenes.map { $0.id == id ? $0.showing(.fields(["from": .text("found"), "picture": .text(photo), "move": .text("in")])) : $0 }
        }
    }

    var photos: [ClipsStudio.Found] { studio?.video.found.filter { $0.kind == "picture" } ?? [] }

    /// The yes of the person who pressed the key beside the words of the page, or the yes taken back.
    func answer(_ id: String, _ holds: Bool) {
        guard let shown = studio?.video.scenes.first(where: { $0.id == id }) else { return }
        // The key of what he reads now. When an agent changes it before the yes arrives, the service refuses the yes.
        let read = studio?.check.scenes.first { $0.scene == id && $0.say == shown.say }?.key
        call(ClipsAPI.StudioVerdict.self) { [weak self] video in
            // His own new words get their key when they are saved.
            let saved = self?.studio?.video.scenes.first { $0.id == id }, isSame = saved?.say == shown.say && saved?.sayAs == shown.sayAs
            let now = isSame ? self?.studio?.check.scenes.first { $0.scene == id && $0.say == shown.say }?.key : nil
            return .init(videoId: video, scene: id, key: read ?? now ?? "changed", holds: holds)
        }
    }

    /// He watched the movie, and all that is in it beside the sentences is right.
    func accept(_ extras: ClipsStudio.Extras) {
        call(ClipsAPI.StudioAccept.self) { .init(videoId: $0, key: extras.key) }
    }

    func speak(with voice: ClipsStudio.Voice) {
        guard let now = saved else { return }
        call(ClipsAPI.StudioSet.self) { .init(videoId: $0, revision: now.video.revision, change: .init(voice: voice)) }
    }

    /// The chosen sentence as its voice spoke it for the movie.
    private var spokenFile: String? { studio?.needs.first { $0.scene == chosen && $0.part == "voice" && $0.isThere }?.path }
    var canListen: Bool { studio?.video.scenes.isEmpty == false && (studio?.video.series.voice.isOfThisMac == true || spokenFile != nil) }

    func listen() {
        HubMainBusy.measure("clips.studio.listen")
        guard let studio else { return }
        player.pause()
        let scene = studio.video.scenes.first { $0.id == chosen } ?? studio.video.scenes.first
        let words = scene.map { $0.sayAs ?? $0.say } ?? studio.video.question, plain = SpeechCue.plain(words)
        // A voice of this Mac that speaks at once does not follow the cues; the one that was made for the movie does.
        if !studio.video.series.voice.isOfThisMac || plain != words, let spokenFile { return voices.play(spokenFile) }
        voices.speak(plain, studio.video.series.voice)
    }

    private func call<M: ClipsMethod>(_ method: M.Type, _ params: @escaping (String) -> M.Params) where M.Result == ClipsStudio {
        guard let id = openId else { return }
        guard can(M.name) else { return tell(.init(.newerService("This"))) }
        Task {
            // The words that are on screen are the ones that the answer is about.
            await settled()
            do {
                let span = HubPerf.begin("clips.studio.call", M.name, awaits: true)
                defer { span.end() }
                take(try await backend.call(method, params(id)))
            } catch { say(error, of: M.name) }
        }
    }

    /// The page, the words on it that say the sentence, and the sentence that they carry from now on.
    func prove(_ id: String, url: String, quote: String) {
        guard let video = openId, !isReadingSource, let say = rows.first(where: { $0.id == id })?.say else { return }
        let address = url.trimmingCharacters(in: .whitespacesAndNewlines)
        HubMainBusy.measure("clips.studio.prove")
        (isReadingSource, sourceFailure) = (true, nil)
        Task {
            defer { isReadingSource = false }
            do {
                await settled()
                let span = HubPerf.begin("clips.studio.source", video, awaits: true)
                defer { span.end() }
                var now = try await backend.call(ClipsAPI.StudioSource.self, .init(videoId: video, url: address))
                guard let source = now.video.sources.last(where: { $0.url == address }) ?? now.video.sources.last else { return }
                let known = Set(now.video.facts.map(\.id))
                now = try await backend.call(ClipsAPI.StudioFact.self, .init(videoId: video, source: source.id, says: say, quote: quote.trimmingCharacters(in: .whitespacesAndNewlines)))
                take(now)
                guard let fact = now.video.facts.last(where: { !known.contains($0.id) }) ?? now.video.facts.last else { return }
                let claim = ClipsJSON.fields(["part": .text(say), "kind": .text("fact"), "facts": .list([.text(fact.id)]), "sum": .null])
                // A part that the check does not believe gives way to the whole sentence with its page.
                let bad = Set(now.check.scenes.first { $0.scene == id }?.faults.compactMap(\.claim) ?? [])
                change("Add a Source") { scenes in
                    scenes.map { $0.id == id ? $0.claiming($0.claimFields.filter { !bad.contains($0["part"]?.string ?? "") } + [claim]) : $0 }
                }
            } catch {
                sourceFailure = ClipsService.failure(error, of: "studio.source").sentence
            }
        }
    }
}
