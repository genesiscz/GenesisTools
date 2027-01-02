import AppKit
import Observation

/// The week of posts and what a person does with one of them.
@MainActor
@Observable
final class PostingModel {
    enum Face: String, CaseIterable { case week = "Week", month = "Month", accounts = "Accounts" }

    private let backend: ClipsBackend
    private(set) var plan: ClipsLoad<ClipsPlan> = .idle
    private(set) var publishers: ClipsLoad<[ClipsPublisher]> = .idle
    var face = Face.week {
        didSet {
            guard face != oldValue else { return }
            HubMainBusy.measure("clips.posting.face")
            Task { await readWalked() }
        }
    }
    /// The first day that the week shows: today, until a person walks on. And the month that is in front.
    private(set) var start = Calendar.current.startOfDay(for: .now)
    private(set) var month = PostingModel.first(ofMonth: .now)
    /// The posts of another week, or of the month. The plan of this week stays, because its numbers stand in the head.
    private(set) var walked: ClipsLoad<ClipsPlan> = .idle
    @ObservationIgnored private var walkedTurn = 0
    /// Clips that a site made public while the window watched. Each throws its paper once.
    private(set) var justOut: Set<String> = []
    @ObservationIgnored var onOut: () -> Void = {}
    /// The post whose clip is on the stage.
    var chosen: String?
    /// The kept clip that the arrows marked in the week.
    var picked: String?
    /// Posts that a person just called out and that have no link, so nobody can count their views. Asked about one by one.
    private(set) var linkless: [ClipsPlanRow] = []
    /// Hours that were given a moment ago and that no plan has yet.
    @ObservationIgnored var given: [Date] = []
    @ObservationIgnored private var turn = 0
    @ObservationIgnored var tell: (ClipsFailure) -> Void = { _ in }
    /// Opens the page of the text, with a time when a card was carried to one.
    @ObservationIgnored var openText: (String, Date?) -> Void = { _, _ in }

    init(backend: ClipsBackend) { self.backend = backend }

    var card: ClipsPlan.Card? { plan.value?.cards.first { $0.id == chosen } ?? walked.value?.cards.first { $0.id == chosen } }

    var isThisWeek: Bool { Calendar.current.isDateInToday(start) }
    var week: ClipsLoad<ClipsPlan> { isThisWeek ? plan : walked }

    static func first(ofMonth day: Date, _ calendar: Calendar = .current) -> Date { calendar.date(from: calendar.dateComponents([.year, .month], from: day)) ?? day }

    /// Whole weeks from Monday that hold the month.
    static func days(ofMonth first: Date, _ calendar: Calendar = .current, now: Date = .now) -> [Date] {
        let before = (calendar.component(.weekday, from: first) + 5) % 7, long = calendar.range(of: .day, in: .month, for: first)?.count ?? 30
        // On the 28th the month is over, and the days that can still be planned are the ones of the next: this week and two more.
        let today = calendar.dateComponents([.day], from: first, to: now).day ?? 0, isNow = calendar.isDate(first, equalTo: now, toGranularity: .month)
        let weeks = max(Int((Double(before + long) / 7).rounded(.up)), isNow ? (before + today) / 7 + 3 : 0)
        return (0..<weeks * 7).compactMap { calendar.date(byAdding: .day, value: $0 - before, to: first) }
    }

    func walk(_ by: Int) {
        HubMainBusy.measure("clips.posting.walk")
        if face == .month { month = Calendar.current.date(byAdding: .month, value: by, to: month) ?? month } else { start = Calendar.current.date(byAdding: .day, value: by * 7, to: start) ?? start }
        Task { await readWalked() }
    }

    func goToday() {
        start = Calendar.current.startOfDay(for: .now)
        month = Self.first(ofMonth: .now)
        Task { await readWalked() }
    }

    /// From a day of the month into the week that begins with it.
    func open(day: Date, card: ClipsPlan.Card?) {
        start = Calendar.current.startOfDay(for: day)
        if let card { chosen = card.id }
        face = .week
    }

    func readWalked() async {
        let span = HubPerf.begin("clips.posting.walked", awaits: true)
        defer { span.end() }
        let days: (from: Date, to: Date)
        switch face {
        case .accounts: return
        case .month:
            let all = Self.days(ofMonth: month)
            guard let first = all.first, let last = all.last else { return }
            days = (first, last)
        case .week:
            if isThisWeek { return }
            days = (start, Calendar.current.date(byAdding: .day, value: 6, to: start) ?? start)
        }
        guard backend.methods.contains(ClipsAPI.Plan.name) else { return walked = .failed(.newerService("The month of your posts")) }
        walkedTurn += 1
        let own = walkedTurn
        // Another month never shows the posts of the one before while it is read.
        walked = .loading
        do {
            let read = try await backend.call(ClipsAPI.Plan.self, .init(from: Self.name(days.from), to: Self.name(days.to)))
            if own == walkedTurn { walked = .loaded(read) }
        } catch {
            if own == walkedTurn { walked = .failed(ClipsService.failure(error, of: ClipsAPI.Plan.name)) }
        }
    }

    /// "2026-12-28", the day as the service takes it.
    static func name(_ day: Date, _ calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: day)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    func read() async {
        let span = HubPerf.begin("clips.posting.read", awaits: true)
        defer { span.end() }
        turn += 1
        let own = turn
        if plan.value == nil { plan = .loading }
        // An empty week would be a lie: posts can wait although this service cannot list them.
        guard backend.methods.contains(ClipsAPI.Plan.name) else { return plan = .failed(.newerService("The week of your posts")) }
        do {
            let read = try await backend.call(ClipsAPI.Plan.self, .init())
            guard own == turn else { return }
            let new = Self.out(from: plan.value, to: read)
            if !new.isEmpty {
                justOut.formUnion(new)
                onOut()
            }
            plan = .loaded(read)
            if card == nil { chosen = (read.urgent.first ?? read.cards.first { $0.group == .waits } ?? read.cards.last)?.id }
        } catch {
            if own == turn, plan.value == nil { plan = .failed(ClipsService.failure(error, of: ClipsAPI.Plan.name)) }
        }
    }

    /// The posts that were not public in the plan before and are now. "Planned" and "the site has it" are not out.
    static func out(from old: ClipsPlan?, to new: ClipsPlan) -> Set<String> {
        guard let old else { return [] }
        func isPublic(_ card: ClipsPlan.Card) -> Bool { card.group == .out && card.rows.contains { $0.state == "published" } }
        let before = Set(old.cards.filter(isPublic).map(\.id)), known = Set(old.cards.map(\.clipId))
        return Set(new.cards.filter { isPublic($0) && !before.contains($0.id) && known.contains($0.clipId) }.map(\.id))
    }

    /// Our accounts at the sites, as the window has them.
    @ObservationIgnored var accounts: () -> [ClipsChannel] = { [] }
    /// The page of the post that asked for a sign-in. It comes back when he is signed in.
    @ObservationIgnored private var cameFrom: Face?

    /// The sign-in that is open on the page of the accounts.
    private(set) var door: PublishModel?

    func connect(_ platform: String, of account: ClipsChannel) {
        HubMainBusy.measure("clips.posting.connect")
        let next = PublishModel(backend: backend, clip: "", title: "", poster: nil, streamer: account.scope.slug, channels: [account])
        door = next
        Task {
            await next.readPublishers()
            next.startSignIn(platform)
            if next.signIn == nil { tell(ClipsFailure(sentence: "This app knows no way to sign in to \(SiteSign.name(platform)).")) }
        }
    }

    func hears(_ job: ClipsJob) -> Bool {
        guard let door, door.hear(job) else { return false }
        guard !job.isOpen else { return true }
        if door.signIn == nil, let before = cameFrom {
            cameFrom = nil
            face = before
        }
        Task {
            await readAccounts()
            await read()
        }
        return true
    }

    func disconnect(_ platform: String, of account: ClipsChannel) {
        HubMainBusy.measure("clips.posting.disconnect")
        Task {
            do {
                let span = HubPerf.begin("clips.posting.disconnect", account.id, awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.Disconnect.self, .init(channelId: account.id, platform: platform))
            } catch { tell(ClipsService.failure(error, of: ClipsAPI.Disconnect.name)) }
            await readAccounts()
        }
    }

    /// Who watches there. The channels come with the signal of the service.
    func setWatched(_ platform: String, of account: ClipsChannel, by level: String?) {
        HubMainBusy.measure("clips.posting.watchedBy")
        Task {
            do {
                let span = HubPerf.begin("clips.posting.watchedBy", account.id, awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.WatchedBy.self, .init(channelId: account.id, platform: platform, level: level))
            } catch { tell(ClipsService.failure(error, of: ClipsAPI.WatchedBy.name)) }
        }
    }

    func readAccounts() async {
        let span = HubPerf.begin("clips.posting.accounts", awaits: true)
        defer { span.end() }
        do { publishers = .loaded(try await backend.call(ClipsAPI.Publishers.self, .init()).publishers) } catch {
            if publishers.value == nil { publishers = .failed(ClipsService.failure(error, of: ClipsAPI.Publishers.name)) }
        }
    }

    /// The keys that all rows of a card have, in the order of the first one.
    static func acts(of card: ClipsPlan.Card) -> [ClipsPostAct] {
        guard let first = card.rows.first else { return [] }
        return first.acts.compactMap(ClipsPostAct.init).filter { act in card.rows.allSatisfy { $0.acts.contains(act.rawValue) } }
    }

    /// The link of a post that is out; nil is "not now".
    @discardableResult
    func give(link: String?, to row: ClipsPlanRow) -> Task<Bool, Never> {
        guard let link else {
            linkless.removeAll { $0.id == row.id }
            return Task { true }
        }
        return Task {
            var isSaved = false
            do {
                _ = try await backend.call(ClipsAPI.FinishPost.self, .init(clipId: row.clipId, platform: row.platform, url: link))
                linkless.removeAll { $0.id == row.id }
                isSaved = true
            } catch {
                tell(ClipsService.failure(error, of: ClipsAPI.FinishPost.name))
            }
            await read()
            await readWalked()
            return isSaved
        }
    }

    func act(_ act: ClipsPostAct, on card: ClipsPlan.Card) {
        HubMainBusy.measure("clips.posting.act")
        if act == .signin, let row = card.rows.first(where: { $0.acts.contains(act.rawValue) }), let account = accounts().first(where: { $0.id == row.channelId }) {
            cameFrom = face
            face = .accounts
            return connect(row.platform, of: account)
        }
        if act.needsLook { return openText(card.clipId, act == .now || act == .retry ? nil : card.date) }
        if act == .open {
            for address in card.rows.compactMap({ $0.url ?? $0.look }).compactMap(URL.init) { ClipsPage.open(address) }
            return
        }
        Task {
            do {
                let span = HubPerf.begin("clips.posting.act", "\(card.rows.count)", awaits: true)
                defer { span.end() }
                for row in card.rows {
                    switch act {
                    case .cancel, .letgo: _ = try await backend.call(ClipsAPI.CancelPost.self, .init(clipId: row.clipId, platform: row.platform))
                    case .stop: if let job = row.jobId { _ = try await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job)) }
                    case .done:
                        let post = try await backend.call(ClipsAPI.FinishPost.self, .init(clipId: row.clipId, platform: row.platform, url: nil)).post
                        if post.url == nil, !linkless.contains(where: { $0.id == row.id }) { linkless.append(row) }
                    case .gone: _ = try await backend.call(ClipsAPI.ForgetPost.self, .init(clipId: row.clipId, platform: row.platform))
                    case .ask: _ = try await backend.call(ClipsAPI.PostStatus.self, .init(clipId: row.clipId, ask: true))
                    default: break
                    }
                }
            } catch {
                tell(ClipsService.failure(error, of: "post"))
            }
            await read()
            await readWalked()
        }
    }
}
