import Observation

/// The page "Title, text and thumbnail" of the open video. What a person changes is saved at once as part of the video,
/// so Undo of the board takes it back too.
@MainActor
@Observable
final class VideoPostModel {
    let id: String
    @ObservationIgnored private let board: CompilationModel
    private(set) var post: ClipsLoad<VideoPost> = .idle
    var title = ""
    var text = ""
    /// The picture that he took; nil: none yet.
    private(set) var choice: VideoPost.Choice?
    private(set) var path: String?
    private(set) var failure: String?
    @ObservationIgnored private var kept: VideoPost.Words?
    @ObservationIgnored private var drawn: VideoPost.Choice?
    @ObservationIgnored private var drawing: Task<Void, Never>?

    init(id: String, board: CompilationModel) {
        (self.id, self.board) = (id, board)
    }

    var isDrawing: Bool { choice != nil && choice != drawn }

    func read() async {
        let span = HubPerf.begin("clips.videos.postRead", id, awaits: true)
        defer { span.end() }
        post = .loading
        await board.settled()
        do {
            let answer = try await board.backend.call(ClipsAPI.CompilationPost.self, .init(id: id))
            (title, text) = (answer.title, answer.text)
            kept = .init(title: answer.title, text: answer.text)
            (choice, drawn, path) = (answer.thumbnail.chosen?.choice, answer.thumbnail.chosen?.choice, answer.thumbnail.chosen?.path)
            failure = answer.thumbnail.why
            post = .loaded(answer)
        } catch { post = .failed(ClipsService.failure(error, of: ClipsAPI.CompilationPost.name)) }
    }

    func keepWords() {
        let now = VideoPost.Words(title: title, text: text)
        guard post.value != nil, now != kept else { return }
        kept = now
        board.keepPost(.post(now))
    }

    /// The words go back to what the video says by itself, and follow it again.
    func asMade() {
        guard let made = post.value?.made else { return }
        (title, text, kept) = (made.title, made.text, made)
        board.keepPost(.post(nil))
    }

    func take(_ one: VideoPost.Drawn) {
        (choice, drawn, path, failure) = (one.choice, one.choice, one.path, nil)
        board.keepPost(.thumbnail(one.choice))
    }

    /// `keeps` is false while a slider is held: it draws and saves nothing.
    func change(keeps: Bool = true, _ edit: (inout VideoPost.Choice) -> Void) {
        guard var next = choice ?? post.value?.thumbnail.proposals.first?.choice else { return }
        edit(&next)
        choice = next
        if keeps { board.keepPost(.thumbnail(next)) }
        draw()
    }

    func noPicture() {
        (choice, drawn, path, failure) = (nil, nil, nil, nil)
        board.keepPost(.thumbnail(nil))
    }

    /// Everything that was asked for is drawn.
    func settled() async { await drawing?.value }

    /// One picture at a time, and always the newest choice.
    private func draw() {
        guard drawing == nil else { return }
        drawing = Task {
            while let wanted = choice, wanted != drawn {
                do {
                    let span = HubPerf.begin("clips.videos.thumbnail", id, awaits: true)
                    defer { span.end() }
                    let answer = try await board.backend.call(ClipsAPI.CompilationThumbnail.self, .init(id: id, choice: wanted))
                    if choice != nil { (path, failure) = (answer.path, nil) }
                } catch { failure = ClipsService.failure(error, of: ClipsAPI.CompilationThumbnail.name).sentence }
                drawn = wanted
            }
            drawing = nil
        }
    }
}

extension CompilationModel {
    func openPost() {
        guard let id = openId, can(ClipsAPI.CompilationPost.name) else { return }
        HubMainBusy.measure("clips.videos.openPost")
        player.pause()
        let page = VideoPostModel(id: id, board: self)
        post = page
        Task { await page.read() }
    }

    func closePost() {
        post?.keepWords()
        post = nil
    }
}
