import AppKit
import Observation
import SwiftUI

/// The place "Videos": the videos that are made of clips, the first step of a new one, and the board of the open one. The
/// service owns the plan. A change shows here at once, goes to the service in its order, and its answer takes its place.
@MainActor
@Observable
final class CompilationModel {
    /// The one place for the name of the place (decision D1).
    static let place = "Videos"

    enum Face: Equatable { case list, new, board }

    /// The new movie has no place for something that a person did in the editor.
    struct Question: Equatable {
        let order: Order
        let words: String
        let lost: [String]
        let touched: [String]
    }

    /// draft: what plays here. finished: the file that goes out.
    /// `.editor` is a draft that the recording editor opens when it is drawn.
    enum Order: Equatable { case draft, finished, editor }

    let backend: ClipsBackend
    let player: ClipsPlayer
    let hand = TrainHand()
    /// The pictures of the chosen clip, for its start and its end.
    let strip = FilmstripOfClip()
    let cardPictures = CardPictures()
    @ObservationIgnored var tell: (ClipsWindowModel.Notice) -> Void = { _ in }
    /// Takes a message back that names this file: it is made again now.
    @ObservationIgnored var untell: (String) -> Void = { _ in }
    /// Opens a clip in the editor. The way back leads to the board.
    @ObservationIgnored var showClip: (String) -> Void = { _ in }
    /// A clip in the shape of this video.
    @ObservationIgnored var showInVideo: (String, ClipShape) -> Void = { _, _ in }
    @ObservationIgnored var postClip: (String) -> Void = { _ in }
    /// The name of a streamer, by his short one.
    @ObservationIgnored var nameOf: (String) -> String = { $0 }
    /// False while another page has the player: an editor that was opened from the board, or another place.
    @ObservationIgnored var isInFront: () -> Bool = { true }
    /// Every clip that the window knows.
    @ObservationIgnored var cards: () -> [ClipCard] = { [] }

    var list: ClipsLoad<ClipsCompilations> = .idle
    private(set) var video: ClipsLoad<ClipsCompilation> = .idle
    /// The service is an older one that knows no videos of clips.
    private(set) var isMissing = false
    private(set) var openId: String?
    var isNew = false
    /// The entry whose page stands at the right; nil: the whole video.
    private(set) var chosen: String?
    /// The video of the list that stands at the right.
    var chosenVideo: String?
    /// The plan of a video of the list, for its chapters and its train.
    private(set) var looks: [String: ClipsCompilation] = [:]

    private(set) var noteStyles: [ClipsStyle] = []
    private(set) var joinStyles: [ClipsStyle] = []
    private(set) var captionStyles: ClipsCaptions?

    var question: Question?
    /// The page "Title, text and thumbnail", while it is open.
    var post: VideoPostModel?
    /// The builds that this window started or that the service named, by their id.
    private(set) var jobs: [String: ClipsJob] = [:]
    @ObservationIgnored private var orders: [String: Order] = [:]
    /// The video whose editor a job was ordered for, by the job. Another video can be open when it ends.
    @ObservationIgnored private var editorVideos: [String: String] = [:]
    private(set) var isAsking = false
    /// The finished file of the open video, while the window knows it.
    private(set) var finished: String?
    /// The file that the message on the screen offers. A change of the board takes it from the room and not from there.
    @ObservationIgnored private var told: String?

    // The first step of a new one (CompilationModel+New).
    var shape = "16x9"
    var picks: [String] = []
    /// Only the clips of this streamer.
    var person: String?
    var isStarting = false

    /// Changes that the service has not answered.
    private(set) var waiting = 0
    @ObservationIgnored private var line: Task<Void, Never>?
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private var mustRead = false
    /// What the player has now, so that nothing loads twice.
    @ObservationIgnored var onStage: String?
    /// That movie is from before the last change.
    @ObservationIgnored var stageIsOld = false
    /// The small movie of the whole video is drawn again when it is older than the video.
    @ObservationIgnored var drawWhole: (ClipCard) -> Void = { _ in }
    /// The movie of a clip in the shape of its video, by entry. It is drawn when the clip is chosen the first time.
    var shapes: [String: String] = [:]
    /// The entry and the reading of the video for which the shape movie was asked last.
    @ObservationIgnored var askedShape: String?
    @ObservationIgnored private(set) var reading = 0
    /// How many wagons stand in the rows, for ↑ and ↓. The board says it.
    @ObservationIgnored var beside: (Int, Bool) -> Int? = { _, _ in nil }

    /// For a picture: this clip hangs there, as if a hand held it.
    struct Held: Equatable { let entry: String; let x: Double; let y: Double }
    var held: Held?
    @ObservationIgnored var wished: Double?

    init(backend: ClipsBackend, player: ClipsPlayer) {
        (self.backend, self.player) = (backend, player)
    }

    func can(_ method: String) -> Bool { backend.methods.contains(method) }

    var open: ClipsCompilation? { video.value }
    /// The file that goes out is the open video as it is. An older service says nothing, so the window's own word counts.
    /// The file is there some seconds before its job ends, and until then the room says what the job does.
    var isFinished: Bool { !isWorking && (open?.made.map { $0.kind == .finished } ?? (finished != nil)) }
    /// The finished file of a video of the list is that video.
    func isFinished(_ row: ClipsCompilations.Row) -> Bool { (looks[row.id]?.made ?? row.made).map { $0.kind == .finished } ?? (row.state == .ready) }

    /// The next step of a video of the list that has no finished file.
    func finish(_ id: String) {
        open(id)
        order(.finished)
    }
    var entry: ClipsCompilation.Entry? { open?.entries.first { $0.id == chosen } }
    /// The intro or the end, while its page stands at the right.
    var chosenCard: VideoCard? { chosen.flatMap(VideoCard.Kind.init(entry:)).flatMap { open?.card($0) } }
    var face: Face { openId != nil ? .board : isNew || list.value?.compilations.isEmpty == true ? .new : .list }
    var formats: [ClipsCompilations.Format] { list.value?.formats ?? [] }
    var fields: [ClipsCompilations.Field] { list.value?.fields ?? [] }
    func format(_ id: String) -> ClipsCompilations.Format? { formats.first { $0.id == id } }

    /// Opens the movie in the recording editor, which is a window of its own.
    @ObservationIgnored var editMovie: (String) -> Void = { _ in }
    /// The editor of the whole video was opened from here, so the board is read again on the way back.
    @ObservationIgnored private var wentToWhole = false

    /// Every note, join and sound of the whole video is an element of the edit over the joined movie, and the recording
    /// editor changes it in the shape of the video. The editor of a clip shows an upright picture and offers Keep and Drop.
    func editWhole() {
        guard let movie = card(open?.clipId)?.movie else { return tell(.init(text: "Draw the video first, then it can be changed there.")) }
        // The editor shows the movie that is drawn, and an older one has other clips.
        guard open?.state == .ready else {
            guard !isWorking else { return tell(.init(text: "It is being drawn. It can be changed there when that is done.")) }
            tell(.init(text: "The new parts are drawn first, then it opens there."))
            return order(.editor)
        }
        openEditor(movie)
    }

    private func openEditor(_ movie: String) {
        player.pause()
        wentToWhole = true
        editMovie(movie)
    }

    /// The window has the keyboard again. What was changed in the editor shows on the board.
    func returned() {
        guard wentToWhole else { return }
        wentToWhole = false
        Task { await readVideo() }
    }

    /// The video that a clip is the joined movie of (the service calls it "compilation-<video>"), else nil.
    nonisolated static func video(of clipId: String) -> String? { clipId.hasPrefix("compilation-") ? String(clipId.dropFirst("compilation-".count)) : nil }

    /// The wide movie of a clip, as the overview knows it. The list of the clips leaves it out where it has a poster.
    @ObservationIgnored var movieOf: (String) -> String? = { _ in nil }

    func face(of entry: ClipsCompilation.Entry) -> ClipFace {
        ClipFace(card(entry.clipId), entry: entry.clip, id: entry.id, drawn: entry.part.draft == .have || entry.part.full == .have)
    }

    func card(_ id: String?) -> ClipCard? {
        guard let id, var card = cards().first(where: { $0.id == id }) else { return nil }
        if card.movie == nil { card.movie = movieOf(id) }
        return card
    }

    /// The right part of the window belongs to a video, and there is none while a new one is chosen.
    var hasRoom: Bool {
        switch face {
        case .new: false
        case .board: open != nil && post == nil
        case .list: shownVideo != nil
        }
    }

    // MARK: Reading

    func read() async {
        let span = HubPerf.begin("clips.videos.read", awaits: true)
        defer { span.end() }
        async let all: Void = readList()
        async let one: Void = readVideo()
        async let styles: Void = readStyles()
        _ = await (all, one, styles)
    }

    func readList() async {
        let span = HubPerf.begin("clips.videos.list", awaits: true)
        defer { span.end() }
        // Before the service is there it has named no method at all, and that says nothing about this one.
        isMissing = !backend.methods.isEmpty && !can(ClipsAPI.CompilationList.name)
        guard can(ClipsAPI.CompilationList.name) else { return }
        if list.value == nil { list = .loading }
        do { list = .loaded(try await backend.call(ClipsAPI.CompilationList.self, .init())) } catch {
            if list.value == nil { list = .failed(ClipsService.failure(error, of: ClipsAPI.CompilationList.name)) }
        }
        let rows = list.value?.compilations ?? []
        if !rows.contains(where: { $0.id == chosenVideo }) { chosenVideo = (rows.first { $0.state == .ready } ?? rows.first)?.id }
        // A plan that says another thing than its row is old, and In work goes by the plan.
        looks = looks.filter { id, look in rows.contains { $0.id == id && ($0.made == nil || $0.made == look.made) } }
        for id in Set([inWork?.id, chosenVideo].compactMap { $0 }) { await look(at: id) }
    }

    /// The plan of a video that only the list shows.
    func look(at id: String) async {
        let span = HubPerf.begin("clips.videos.look", id, awaits: true)
        defer { span.end() }
        guard can(ClipsAPI.CompilationGet.name), let read = try? await backend.call(ClipsAPI.CompilationGet.self, .init(id: id)) else { return }
        looks[id] = read
    }

    func readVideo() async {
        let span = HubPerf.begin("clips.videos.video", openId ?? "", awaits: true)
        defer { span.end() }
        guard let id = openId else { return }
        turn += 1
        let own = turn
        do {
            let read = try await backend.call(ClipsAPI.CompilationGet.self, .init(id: id))
            // An answer from before a change would put the old order back.
            if own == turn, id == openId, waiting == 0 { take(read) }
        } catch {
            if own == turn, id == openId, video.value == nil { video = .failed(ClipsService.failure(error, of: ClipsAPI.CompilationGet.name)) }
        }
    }

    private func readStyles() async {
        let span = HubPerf.begin("clips.videos.styles", awaits: true)
        defer { span.end() }
        guard noteStyles.isEmpty, can(ClipsAPI.StylesList.name) else { return }
        async let notes = try? backend.call(ClipsAPI.StylesList.self, .init(use: "note")).styles
        async let joins = try? backend.call(ClipsAPI.StylesList.self, .init(kind: "transition")).styles
        if captionStyles == nil, can(ClipsAPI.CaptionStyles.name) { captionStyles = try? await backend.call(ClipsAPI.CaptionStyles.self, .init(clipId: nil)) }
        (noteStyles, joinStyles) = ((await notes ?? []).filter { $0.kind == "text" }, (await joins ?? []).filter { $0.kind == "transition" })
    }

    func take(_ next: ClipsCompilation) {
        if next != video.value {
            video = .loaded(next)
            reading += 1
        }
        looks[next.id] = next
        if let chosen, !next.has(chosen) { self.chosen = nil }
        cardPictures.follow(next, by: backend)
        if let job = next.jobId, orders[job] == nil { orders[job] = .draft }
        followStage()
    }

    // MARK: Going

    func open(_ id: String, entry: String? = nil) {
        HubMainBusy.measure("clips.videos.open")
        close()
        openId = id
        chosenVideo = id
        chosen = entry
        if let known = looks[id] { video = .loaded(known) } else { video = .loading }
        Task {
            await readVideo()
            followStage()
        }
    }

    /// A plan that was just made is on the board at once.
    func open(made: ClipsCompilation) {
        close()
        openId = made.id
        chosenVideo = made.id
        take(made)
    }

    func close() {
        hand.land(nil)
        player.pause()
        turn += 1
        openId = nil
        video = .idle
        (chosen, question, finished, onStage, post) = (nil, nil, nil, nil, nil)
        jobs = [:]
        orders = [:]
        editorVideos = [:]
        strip.forget()
        cardPictures.forget()
        player.clear()
    }

    /// Another place has the player now, so the movie is loaded again when this one comes back.
    func left() {
        hand.land(nil)
        player.pause()
        onStage = nil
    }

    /// The service is gone. What was read stays on the page, and without anything the page says why it is empty.
    func lost() {
        left()
        if list.value == nil { list = .failed(ClipsFailure(sentence: "Clips does not answer.", detail: "The window tries again by itself. By hand: tools clips serve")) }
    }

    /// Esc: first the card in the hand, then a question, the clip, the video.
    func goBack() -> Bool {
        if hand.isCarrying {
            hand.cancel()
            return true
        }
        if post != nil { closePost() } else if question != nil { question = nil } else if chosen != nil { choose(nil) } else if openId != nil { leave() } else if isNew { isNew = false } else { return false }
        return true
    }

    /// Back to all videos.
    func leave() {
        close()
        isNew = false
        Task {
            await readList()
            followStage()
        }
    }

    func choose(_ id: String?, byHand: Bool = true) {
        guard chosen != id else { return }
        if byHand, id != nil { HubMainBusy.measure("clips.videos.choose") }
        player.pause()
        chosen = id
        followStage()
    }

    func choose(video id: String) {
        guard chosenVideo != id else { return }
        HubMainBusy.measure("clips.videos.chooseVideo")
        player.pause()
        chosenVideo = id
        Task {
            await look(at: id)
            followStage()
        }
    }

    // MARK: Changing

    var lengths: [String: Int] { Dictionary(joinStyles.compactMap { row in row.transition.map { (row.id, $0.ms) } }, uniquingKeysWith: { own, _ in own }) }

    func change(_ change: CompilationChange) {
        guard can(ClipsAPI.CompilationSet.name) else { return tell(.init(text: "Changing a video needs the next update of GenesisTools.", isError: true)) }
        guard let id = openId, let now = open else { return }
        let next = now.after(change, lengths: lengths)
        if case .add = change {} else if next == now { return }
        video = .loaded(next)
        // The file on the disk shows the plan of before.
        finished = nil
        if let chosen, !next.has(chosen) { choose(nil) }
        HubMainBusy.measure("clips.videos.change")
        order(id, ClipsAPI.CompilationSet.name) { [backend] in try await backend.call(ClipsAPI.CompilationSet.self, .init(id: id, change: change.fields)) }
    }

    /// The title, the text and the picture lie beside the movie: the board and the finished file stay as they are.
    func keepPost(_ change: CompilationChange) {
        guard let id = openId, can(ClipsAPI.CompilationSet.name) else { return }
        order(id, ClipsAPI.CompilationSet.name) { [backend] in try await backend.call(ClipsAPI.CompilationSet.self, .init(id: id, change: change.fields)) }
    }

    /// One after the other, so that the service gets the changes as they were made. Only the last answer is shown: one from the
    /// middle would put the board back for a moment.
    private func order(_ id: String, _ method: String, _ call: @escaping () async throws -> ClipsCompilation) {
        waiting += 1
        let last = line
        line = Task {
            await last?.value
            var answer: ClipsCompilation?
            do {
                let span = HubPerf.begin("clips.videos.order", method, awaits: true)
                defer { span.end() }
                answer = try await call()
            } catch {
                tell(.init(ClipsService.failure(error, of: method)))
                mustRead = true
            }
            waiting -= 1
            guard waiting == 0, openId == id else { return }
            if mustRead {
                mustRead = false
                await readVideo()
            } else if let answer { take(answer) }
        }
    }

    /// Everything that was changed is saved.
    func settled() async { await line?.value }

    func move(_ id: String, to place: Int) {
        guard let open, let now = open.entries.firstIndex(where: { $0.id == id }) else { return }
        let next = min(max(0, place), open.entries.count - 1)
        guard next != now else { return }
        change(.move(id, to: next))
        say("\(open.entries[now].clip.title), now number \(next + 1) of \(open.entries.count)")
    }

    func remove(_ id: String) {
        guard let open, let index = open.entries.firstIndex(where: { $0.id == id }) else { return }
        let next = chosen == id ? open.entries.indices.contains(index + 1) ? open.entries[index + 1].id : open.entries.dropLast().last?.id : chosen
        change(.remove(id))
        choose(next, byHand: false)
        say("\(open.entries[index].clip.title) is out")
    }

    /// Cuts to a tenth of a second and leaves at least one second.
    func trim(_ id: String, from: Double, to: Double) {
        guard let entry = open?.entries.first(where: { $0.id == id }) else { return }
        let whole = entry.clip.durationSec, start = (max(0, min(from, whole - 1)) * 10).rounded() / 10, end = (min(whole, max(to, start + 1)) * 10).rounded() / 10
        change(.trim(id, start <= 0 && end >= whole - 0.05 ? nil : .init(fromSec: start, toSec: min(whole, end))))
    }

    /// A new card has words at once, and its page opens.
    func add(_ kind: VideoCard.Kind) {
        guard let open else { return }
        // "New video" in large letters is no intro: until it has a title, the first clip gives the words.
        let title = open.named == false ? open.entries.first?.clip.title ?? open.compilation.title : open.compilation.title
        change(.card(kind, .first(kind, title: title)))
        choose(kind.entry, byHand: false)
    }

    func reset(_ items: [String]) {
        guard let id = openId, !items.isEmpty else { return }
        order(id, ClipsAPI.CompilationReset.name) { [backend] in try await backend.call(ClipsAPI.CompilationReset.self, .init(id: id, items: items)) }
    }

    var undoTitle: String? { open?.undo.map { "Undo \($0)" } }
    var redoTitle: String? { open?.redo.map { "Redo \($0)" } }

    func undo() {
        guard let id = openId, open?.undo != nil || waiting > 0 else { return }
        HubMainBusy.measure("clips.videos.undo")
        order(id, ClipsAPI.CompilationUndo.name) { [backend] in try await backend.call(ClipsAPI.CompilationUndo.self, .init(id: id)) }
    }

    func redo() {
        guard let id = openId, open?.redo != nil else { return }
        HubMainBusy.measure("clips.videos.redo")
        order(id, ClipsAPI.CompilationRedo.name) { [backend] in try await backend.call(ClipsAPI.CompilationRedo.self, .init(id: id)) }
    }

    /// VoiceOver hears where a clip went; the eye sees it.
    func say(_ words: String) { AccessibilityNotification.Announcement(words).post() }
}

extension CompilationModel {
    // MARK: Drawing

    var job: ClipsJob? { jobs.values.first(where: \.isOpen) }
    var isWorking: Bool { isAsking || job != nil || open?.state == .working }

    func order(_ order: Order, confirmed: Bool = false) {
        guard let id = openId, !isWorking else { return }
        HubMainBusy.measure("clips.videos.order")
        // The yes goes with what was on the screen: more than that is asked about again.
        let seen = confirmed ? question.map { ClipsAPI.CompilationSeen(lost: $0.lost, touched: $0.touched) } : nil
        let front = chosen
        (question, isAsking) = (nil, true)
        if let told { untell(told) }
        told = nil
        Task {
            await settled()
            let method = order != .finished ? ClipsAPI.CompilationBuild.name : ClipsAPI.CompilationExport.name
            do {
                let span = HubPerf.begin("clips.videos.build", id, awaits: true)
                defer { span.end() }
                let answer = order != .finished ? try await backend.call(ClipsAPI.CompilationBuild.self, .init(id: id, quality: "draft", confirmed: confirmed ? true : nil, seen: seen, front: front))
                    : try await backend.call(ClipsAPI.CompilationExport.self, .init(id: id, confirmed: confirmed ? true : nil, seen: seen, front: front))
                if let job = answer.jobId {
                    orders[job] = order
                    if order == .editor { editorVideos[job] = id }
                } else {
                    question = Question(order: order, words: answer.question ?? "Something that you changed in the editor would go.", lost: answer.lost ?? [], touched: answer.touched ?? [])
                }
            } catch { tell(.init(ClipsService.failure(error, of: method))) }
            isAsking = false
            await readVideo()
        }
    }

    func hear(_ job: ClipsJob) {
        guard job.kind.hasPrefix("compilation."), orders[job.id] != nil || open?.jobId == job.id || isAsking else { return }
        let wasOpen = jobs[job.id]?.isOpen ?? true
        jobs[job.id] = job
        guard wasOpen, !job.isOpen else { return }
        if job.state == .done, job.kind == ClipsAPI.CompilationExport.name, let path = job.result?.path {
            (finished, told) = (path, path)
            tell(.init(text: "The video is finished.", link: .reveal(path), stays: true))
        }
        onStage = nil
        let opens = job.state == .done ? editorVideos[job.id] : nil
        Task {
            await read()
            if let opens, opens == openId, let movie = card(open?.clipId)?.movie { openEditor(movie) }
        }
    }

    func stop() {
        guard let job else { return }
        HubMainBusy.measure("clips.videos.stop")
        Task {
            let span = HubPerf.begin("clips.videos.stop", job.id, awaits: true)
            defer { span.end() }
            _ = try? await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job.id))
        }
    }
}
