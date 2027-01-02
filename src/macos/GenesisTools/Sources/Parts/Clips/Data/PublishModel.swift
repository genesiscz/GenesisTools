import AppKit
import Observation

/// The Publish sheet: where the clip goes, with which words, and what speaks against it. Only `post()` sends anything,
/// and only the Post button calls it.
@MainActor
@Observable
final class PublishModel: Identifiable {
    /// One site of the channel, with its own look at the post.
    struct Site: Identifiable {
        let platform: String
        var isOn: Bool
        /// The way that was chosen; nil: the connected one, else by hand.
        var publisher: String?
        var settings: [String: String] = [:]
        var preview: ClipsLoad<ClipsPostPreview> = .idle
        /// The look is older than the last change, so it is not what a post would send.
        var isStale = false
        var job: ClipsJob?
        var record: ClipsPostRecord?
        var id: String { platform }
    }

    enum Movie: Equatable { case checking, exporting(Double?), ready, failed(String) }

    /// The sign-in form of one site.
    struct SignIn: Identifiable {
        let publisher: ClipsPublisher
        let platform: String
        var method: String
        var values: [String: String] = [:]
        var job: ClipsJob?
        var failure: String?
        var id: String { publisher.id }
        var fields: [ClipsPublisher.Method.Field] { publisher.connectMethods.first { $0.id == method }?.fields ?? [] }
        func isSaved(_ field: ClipsPublisher.Method.Field) -> Bool { field.ofApp && publisher.savedAppFields.contains(field.id) }
        var isComplete: Bool { fields.allSatisfy { $0.optional || isSaved($0) || values[$0.id]?.isEmpty == false } }
    }

    static let labels = [("none", "No label"), ("own-brand", "Your own brand"), ("paid", "Paid partnership")]

    let clip: String
    let title: String
    let poster: String?
    private(set) var channels: [ClipsChannel]
    var channel: String? { didSet { if channel != oldValue { channelChanged() } } }
    var sites: [Site] = []
    private(set) var publishers: ClipsLoad<[ClipsPublisher]> = .idle
    private(set) var movie = Movie.checking
    /// The words as the person changed them; nil while the prepared ones stand.
    private(set) var typed: String?
    /// The title of the post: the saved one, then what a person types here.
    private(set) var postTitle = ""
    /// How a paid clip is labelled; nil until a person chose.
    private(set) var label: String?
    /// When it goes out; nil is now.
    private(set) var time: Date?
    /// Whether AI made what is seen or heard, with the reason; nil while the service's own answer stands.
    private(set) var ai: ClipsPostRequest.MadeByAi?
    /// Titles to choose from: what a model wrote for this clip, and its own name.
    private(set) var suggestions: [String] = []
    /// A model wrote titles for this clip before.
    private(set) var wasSuggested = false
    var signIn: SignIn?
    /// Post was clicked: the sheet follows the posts from now on.
    private(set) var isSent = false
    private(set) var failure: ClipsFailure?

    /// The job that writes new titles, while it runs.
    private(set) var suggesting: ClipsJob?

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private let streamer: String?
    @ObservationIgnored private var turns: [String: Int] = [:]
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var saving: Task<Void, Never>?
    /// What the service does not have yet, and the call that brings it there.
    private enum Words { case title, text }
    @ObservationIgnored private var unsaved: Set<Words> = []
    @ObservationIgnored private var sending: Task<Void, Never>?
    /// Connect was pressed on this site while there is no account: its name comes first.
    var wantsAccount: String?
    @ObservationIgnored private var exportJob: String?
    /// The versions for stricter accounts that are being made, by their level.
    private(set) var versions: [String: ClipsJob] = [:]
    /// A version that could not be made is not tried again by itself.
    @ObservationIgnored private var triedVersions: Set<String> = []
    /// Jobs that ended before the call that started them was answered, by their id.
    @ObservationIgnored private var ended: [String: ClipsJob] = [:]

    init(backend: ClipsBackend, clip: String, title: String, poster: String?, streamer: String?, channels: [ClipsChannel]) {
        self.backend = backend
        self.clip = clip
        self.title = title
        self.poster = poster
        self.streamer = streamer
        self.channels = channels
        channel = Self.own(channels, streamer)
    }

    /// The streamer's own channel comes before the mixed ones: a programme may ask for it.
    private static func own(_ channels: [ClipsChannel], _ streamer: String?) -> String? {
        (channels.first { $0.scope.slug != nil && $0.scope.slug == streamer } ?? channels.first { $0.scope.slug == nil } ?? channels.first)?.id
    }

    var channelName: String { channels.first { $0.id == channel }?.name ?? "" }

    // MARK: Reading

    func load() {
        publishers = .loading
        Task {
            await readPublishers()
            fillSites()
            look()
            await readRecords()
        }
        Task { await readMovie() }
    }

    /// The page was opened again: what was typed stays, and the sites are asked once more.
    func refresh() {
        Task { await readRecords() }
        Task { await readMovie() }
    }

    func readPublishers() async {
        do {
            publishers = .loaded(try await backend.call(ClipsAPI.Publishers.self, .init()).publishers)
        } catch {
            if publishers.value == nil { publishers = .failed(ClipsService.failure(error, of: "publisher.list")) }
        }
    }

    /// A post needs the finished movie. One that is missing is made now, without a question: it is only a file.
    private func readMovie() async {
        do {
            let detail = try await backend.call(ClipsAPI.GetClip.self, .init(clipId: clip))
            // What he types at this moment is newer than any answer.
            if sending == nil {
                if !unsaved.contains(.title) { postTitle = detail.post?.title ?? detail.titles?.title?.text ?? "" }
                if !unsaved.contains(.text), let text = detail.post?.text { typed = Self.joined(text, detail.post?.tags ?? []) }
            }
            wasSuggested = detail.titles != nil
            suggestions = ([detail.titles?.title?.text] + (detail.titles?.hooks.map(\.text) ?? []) + [title]).compactMap { $0 }
                .reduce(into: [String]()) { if !$1.isEmpty, !$0.contains($1) { $0.append($1) } }
            if detail.exports.isEmpty { await export() } else {
                movie = .ready
                look()
            }
        } catch {
            movie = .failed(ClipsService.failure(error, of: "clip.get").sentence)
        }
    }

    /// Renders the edit as it is now; also for a movie that is older than the edit.
    func export() async {
        movie = .exporting(nil)
        do {
            hear(try await backend.call(ClipsAPI.Export.self, .init(clipId: clip)).job, isExport: true)
        } catch {
            movie = .failed(ClipsService.failure(error, of: "clip.export").sentence)
        }
    }

    /// The version of the clip for a stricter account. It is only a file, so a missing one is made without a question.
    func make(version level: String) async {
        guard versions[level] == nil else { return }
        triedVersions.insert(level)
        do {
            let job = try await backend.call(ClipsAPI.Export.self, .init(clipId: clip, audience: level)).job
            versions[level] = job
            hear(job)
        } catch {
            failure = ClipsService.failure(error, of: "clip.export")
        }
    }

    private func readRecords() async {
        guard let posts = try? await backend.call(ClipsAPI.PostStatus.self, .init(clipId: clip)).posts else { return }
        for post in posts where post.channelId == channel { change(post.platform) { $0.record = post } }
    }

    /// Another account has other sites and another programme. The words that he typed stay his.
    private func channelChanged() {
        fillSites()
        label = nil
        signIn = nil
        look()
    }

    /// The sites that this channel has, else the ones that take a clip without a hand. Without a channel each of them is off.
    private func fillSites() {
        guard let all = publishers.value else { return }
        let own = channels.first { $0.id == channel }?.accounts.map(\.platform) ?? [], known = all.filter { !$0.isByHand }.flatMap(\.platforms)
        let shown = (own.isEmpty ? known : own).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
        // A site is on when it was named for this account or somebody signed in there. The others wait for a click.
        sites = shown.map { platform in Site(platform: platform, isOn: own.contains(platform) || connection(platform) != nil) }
    }

    private func change(_ platform: String, _ change: (inout Site) -> Void) {
        if let index = sites.firstIndex(where: { $0.platform == platform }) { change(&sites[index]) }
    }

    func connection(_ platform: String) -> ClipsPublisher.Connection? {
        publishers.value?.lazy.flatMap(\.connections).first { $0.channelId == channel && $0.platform == platform }
    }

    /// The ways that can post now: the connected one, and by hand.
    func ways(_ platform: String) -> [ClipsPublisher] {
        (publishers.value ?? []).filter { way in
            way.platforms.contains(platform) && (way.isByHand || way.connections.contains { $0.channelId == channel && $0.platform == platform })
        }
    }

    /// The site ended the login. The service says so in the look at the post, before anything is sent.
    func isSignedOut(_ site: Site) -> Bool { site.preview.value?.findings.contains { $0.rule == "account" && $0.message.contains("Sign in again") } == true }

    func signInWay(_ platform: String) -> ClipsPublisher? { publishers.value?.first { !$0.isByHand && $0.platforms.contains(platform) } }

    // MARK: Choices

    func set(_ platform: String, on: Bool) {
        HubMainBusy.measure("clips.post.site")
        change(platform) { $0.isOn = on }
        look([platform])
    }

    func set(_ platform: String, way: String) {
        change(platform) {
            $0.publisher = way
            $0.settings = [:]
        }
        look([platform])
    }

    func set(_ platform: String, field: String, to value: String) {
        change(platform) { $0.settings[field] = value }
        look([platform])
    }

    func set(time next: Date?) {
        HubMainBusy.measure("clips.post.time")
        time = next
        look()
    }

    func set(madeByAi made: Bool, reason: String?) {
        ai = .init(made: made, reason: reason)
        look(after: reason == nil ? 0 : 0.6)
    }

    /// Three hooks and a title once more. Its words come with the clip when the job is done.
    func suggestAgain() async {
        do { suggesting = try await backend.call(ClipsAPI.Titles.self, .init(clipId: clip, again: true)).job } catch {
            failure = ClipsService.failure(error, of: "clip.titles")
        }
    }

    func set(label next: String) {
        label = next
        look()
    }

    var active: [Site] { sites.filter(\.isOn) }
    var caption: String { typed ?? active.lazy.compactMap(\.preview.value).first?.caption ?? "" }
    /// A programme that pays wants a label, and nobody but the person can say which.
    var asksForLabel: Bool { label != nil || active.contains { $0.preview.value?.findings.contains { $0.rule == "disclosure" } == true } }

    func type(caption: String) {
        guard caption != self.caption else { return }
        typed = caption
        save(.text)
        look(after: 0.6)
    }

    /// The title is saved with the clip, and the prepared caption is made from it.
    func type(title: String) {
        guard title != postTitle else { return }
        postTitle = title
        save(.title)
    }

    /// The made words again, in the place of the typed ones.
    func resetCaption() {
        typed = nil
        save(.text)
        look()
    }

    var hasUnsaved: Bool { !unsaved.isEmpty || sending != nil }

    /// Half a second after the last key, so a word is one write.
    private func save(_ words: Words) {
        unsaved.insert(words)
        saving?.cancel()
        saving = Task {
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled { await saveWords() }
        }
    }

    /// Also called when the page closes and when the app quits, so the last letters are never lost.
    func saveWords() async {
        await sending?.value
        guard !unsaved.isEmpty else { return }
        let now = unsaved, own = typed.map(Self.parts)
        var change = ClipsAPI.SetPost.Params(clipId: clip)
        if now.contains(.title) { change.title = postTitle }
        if now.contains(.text) { change.words = .init(text: own?.text, tags: own?.tags) }
        unsaved = []
        let call = Task {
            do {
                _ = try await backend.call(ClipsAPI.SetPost.self, change)
                // The title is in the prepared words of a site.
                if now.contains(.title) { look() }
            } catch {
                unsaved.formUnion(now)
                failure = ClipsService.failure(error, of: "clip.post.set")
            }
            sending = nil
        }
        sending = call
        await call.value
    }

    private func request(_ site: Site) -> ClipsPostRequest? {
        channel.map {
            .init(clipId: clip, channelId: $0, platform: site.platform, publisher: site.publisher, caption: typed, tags: typed == nil ? nil : tags, madeByAi: ai,
                  at: time.map { $0.ISO8601Format() }, disclosure: label, settings: site.settings)
        }
    }

    /// Asks what would go out. Nothing leaves the Mac for it.
    private func look(_ platforms: [String]? = nil, after delay: Double = 0) {
        failure = nil
        guard movie == .ready, !isSent else { return }
        let asked = active.filter { platforms?.contains($0.platform) != false }.map(\.platform)
        for platform in asked {
            turns[platform, default: 0] += 1
            change(platform) {
                $0.isStale = true
                if $0.preview.value == nil { $0.preview = .loading }
            }
        }
        if delay > 0 { work?.cancel() }
        let next = Task {
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            if Task.isCancelled { return }
            for platform in asked { await look(at: platform) }
        }
        if delay > 0 { work = next }
    }

    private func look(at platform: String) async {
        guard let site = sites.first(where: { $0.platform == platform }), let request = request(site) else { return }
        let turn = turns[platform]
        do {
            let preview = try await backend.call(ClipsAPI.PreviewPost.self, request).preview
            guard turn == turns[platform] else { return }
            change(platform) {
                $0.preview = .loaded(preview)
                $0.isStale = false
            }
            if let version = preview.version, !version.isMade, !triedVersions.contains(version.level) { await make(version: version.level) }
        } catch {
            guard turn == turns[platform] else { return }
            change(platform) { $0.preview = .failed(ClipsService.failure(error, of: "post.preview")) }
        }
    }

    // MARK: Sending

    var canPost: Bool {
        !isSent && movie == .ready && !active.isEmpty && active.allSatisfy { !$0.isStale && $0.preview.value?.ready == true }
    }

    /// Sends exactly the posts on screen. The service refuses one that is not the shown one.
    func post() {
        guard canPost else { return }
        HubMainBusy.measure("clips.post.send")
        isSent = true
        for site in active {
            guard var request = request(site), let shown = site.preview.value else { continue }
            request.fingerprint = shown.fingerprint
            request.confirmed = true
            Task {
                do {
                    hear(try await backend.call(ClipsAPI.StartPost.self, request).job)
                } catch {
                    let failure = ClipsService.failure(error, of: "post.start")
                    change(site.platform) {
                        $0.record = .init(clipId: clip, channelId: request.channelId, platform: site.platform, state: "failed", message: failure.sentence, url: nil, afterwards: [])
                    }
                }
            }
        }
    }

    /// Back to the choices, for the sites that did not take it.
    func tryAgain() {
        isSent = false
        for site in sites { change(site.platform) { $0.isOn = $0.isOn && $0.record?.canGoAgain == true } }
        look()
    }

    @discardableResult
    func finish(_ platform: String, url: String?) -> Task<Bool, Never> {
        Task {
            do {
                let post = try await backend.call(ClipsAPI.FinishPost.self, .init(clipId: clip, platform: platform, url: url)).post
                change(platform) { $0.record = post }
                return true
            } catch {
                failure = ClipsService.failure(error, of: "post.finish")
                return false
            }
        }
    }

    /// Ends a post that waits or that is on its way. The service says so when it is too late.
    func cancel(_ platform: String) {
        Task {
            do { _ = try await backend.call(ClipsAPI.CancelPost.self, .init(clipId: clip, platform: platform)) } catch { failure = ClipsService.failure(error, of: ClipsAPI.CancelPost.name) }
            await readRecords()
        }
    }

    /// Asks the sites what became of the posts of this clip. It sends nothing.
    func askSites() {
        Task {
            do { _ = try await backend.call(ClipsAPI.PostStatus.self, .init(clipId: clip, ask: true)) } catch { failure = ClipsService.failure(error, of: ClipsAPI.PostStatus.name) }
            await readRecords()
        }
    }

    func forget(_ platform: String) {
        Task {
            do {
                _ = try await backend.call(ClipsAPI.ForgetPost.self, .init(clipId: clip, platform: platform))
                change(platform) { $0.record = nil }
                look([platform])
            } catch {
                failure = ClipsService.failure(error, of: "post.forget")
            }
        }
    }

    // MARK: Signing in

    func connect(_ platform: String) {
        if channel == nil { wantsAccount = platform } else { startSignIn(platform) }
    }

    /// The first account is there: its sites take the place of the ones that were only named, what he typed stays, and a sign-in
    /// that waited for it goes on.
    func join(_ all: [ClipsChannel], as id: String? = nil) {
        let platform = wantsAccount
        wantsAccount = nil
        channels = all
        channel = id ?? Self.own(all, streamer)
        if let platform { startSignIn(platform) }
    }

    func startSignIn(_ platform: String) {
        guard let way = signInWay(platform), let method = way.connectMethods.first else { return }
        signIn = SignIn(publisher: way, platform: platform, method: method.id)
    }

    func confirmSignIn() {
        guard let form = signIn, form.isComplete, form.job == nil, let channel else { return }
        signIn?.failure = nil
        let values = form.values.filter { !$0.value.isEmpty }
        Task {
            do {
                hear(try await backend.call(ClipsAPI.Connect.self, .init(publisher: form.publisher.id, channelId: channel, platform: form.platform,
                                                                         method: form.method, values: values)).job)
            } catch {
                signIn?.failure = ClipsService.failure(error, of: "publisher.connect").sentence
            }
        }
    }

    func cancelSignIn() {
        if let job = signIn?.job { Task { _ = try? await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job.id)) } }
        signIn = nil
    }

    // MARK: Jobs

    /// True when the job belongs to this sheet, so the window says nothing about it.
    @discardableResult
    func hear(_ told: ClipsJob, isExport: Bool = false) -> Bool {
        if isExport { exportJob = told.id }
        let job = ended[told.id] ?? told
        if !job.isOpen { ended[job.id] = job }
        switch job.kind {
        case "clip.titles" where job.id == suggesting?.id:
            suggesting = job.isOpen ? job : nil
            if job.state == .done { Task { await readMovie() } }
            if job.state == .failed { failure = ClipsFailure(sentence: job.message ?? "The titles were not written.") }
        case "clip.export" where job.id == exportJob:
            switch job.state {
            case .queued, .running: movie = .exporting(job.progress)
            case .done:
                movie = .ready
                look()
            case .failed, .cancelled: movie = .failed(job.message ?? "The movie was not made.")
            }
        case "clip.export" where versions.values.contains { $0.id == job.id }:
            guard let level = versions.first(where: { $0.value.id == job.id })?.key else { return false }
            versions[level] = job.isOpen ? job : nil
            if job.state == .failed { failure = ClipsFailure(sentence: job.message ?? "The version for this account was not made.") }
            if !job.isOpen { look() }
        case "publisher.connect" where signIn != nil:
            guard !job.isOpen else {
                signIn?.job = job
                return true
            }
            signIn?.job = nil
            guard job.state == .done else {
                signIn?.failure = job.message ?? "The sign-in ended."
                return true
            }
            signIn = nil
            Task {
                await readPublishers()
                look()
            }
        case "post.start" where job.target.clipId == clip, "post.due" where job.target.clipId == clip:
            guard let platform = job.target.url else { return false }
            change(platform) { $0.job = job.isOpen ? job : nil }
            if !job.isOpen { Task { await readRecords() } }
        default: return false
        }
        return true
    }
}
