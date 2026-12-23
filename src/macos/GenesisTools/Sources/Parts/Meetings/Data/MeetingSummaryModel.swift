import Foundation
import GenesisToolsHost
import Observation

/// The summary of one meeting in the window: what is saved, and the steps to a new one (preview, a yes, the model
/// call). The service makes and keeps it; a service of an older version has no summary, and then nothing of this shows.
@Observable
@MainActor
final class MeetingSummaryModel {
    /// Where a new summary stands. Only `asking` leads to a model call.
    enum Stage: Equatable {
        case idle
        case previewing
        case asking(SummaryPreview)
        case making(SummaryPreview)
        case failed(Trouble)

        var isBusy: Bool {
            switch self {
            case .previewing, .making: true
            case .idle, .asking, .failed: false
            }
        }
    }

    /// Why there is no new summary. It stays until the next try.
    struct Trouble: Equatable {
        let text: String
        var detail: String?
        /// The settings refuse the call, so the way out is the setting.
        var isSetting = false
        /// What failed, for "Details". Nil for a refusal: its text is the whole reason.
        var failure: MeetingsCLI.Failure?

        /// The refusals that a setting of the language model can change (`MODEL_REFUSALS`, src/meetings/lib/models/types.ts).
        static let settingCodes: Set<String> = ["off", "not-subscription", "no-account", "no-server"]

        init(text: String, isSetting: Bool = false) {
            self.text = text
            self.isSetting = isSetting
        }

        init(_ failure: MeetingsCLI.Failure) {
            text = failure.sentence
            detail = failure.detail
            self.failure = failure
        }

        init(_ refusal: SummaryPreview.Refusal) {
            self.init(text: refusal.text, isSetting: Self.settingCodes.contains(refusal.code))
        }
    }

    let meeting: String
    @ObservationIgnored weak var detail: MeetingDetailModel?
    @ObservationIgnored private weak var window: MeetingsWindowModel?
    private(set) var read: Loadable<SummaryRead> = .idle
    var stage: Stage = .idle
    /// False without a service, and when the connected one does not know summaries.
    private(set) var isSupported: Bool
    /// The pane is open in the meeting's trailing slot. It shares the slot with the Voices pane.
    var open = false {
        didSet {
            guard open, !oldValue else { return }
            detail?.voices.open = false
            // Without live updates no event told of a summary made elsewhere, so opening the pane looks once.
            refresh()
        }
    }
    /// The points whose cited lines are not as the setting has them (`meetings.summary.showLines`).
    var toggled: Set<String> = []
    /// The point the reader left for the transcript: the pane shows it again when it covered the transcript.
    var leftAt: String?

    @ObservationIgnored private var hasLoaded = false
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var working: Task<Void, Never>?

    /// The model gets three minutes (src/meetings/lib/models/account-ask.ts); the service answers its timeout itself.
    static let makeTimeout: TimeInterval = 240

    init(meeting: String, detail: MeetingDetailModel?) {
        self.meeting = meeting
        self.detail = detail
        window = detail?.window
        isSupported = detail?.service?.offers(MeetingsAPI.Summary.name) ?? false
    }

    private var service: MeetingsService? { detail?.service }

    var saved: MeetingSummary? { read.value?.summary }

    /// What the header's button says about the summary before it opens.
    var tooltip: String {
        if case .making = stage { return "The model reads the transcript now" }
        guard let saved else { return "The decisions, asks and open questions of this meeting. None are made yet" }
        let made = "The decisions, asks and open questions, made \(MeetingsFormat.dayTime(saved.madeAt))"
        return read.value?.state == .older ? "\(made) from an older version of the transcript" : made
    }

    // MARK: Reading

    /// Reads the saved summary. The one on screen stays until the answer lands.
    func load() {
        guard let service, detail?.isDropped != true else { return }
        hasLoaded = true
        reading?.cancel()
        if read.value == nil { read = .loading(previous: nil) }
        reading = Task { [weak self, meeting] in
            guard await service.answers(MeetingsAPI.Summary.name) else {
                if !Task.isCancelled { self?.unsupported() }
                return
            }
            do {
                let answer = try await MeetingsRead.service(MeetingsAPI.Summary.self, .init(meeting: meeting),
                                                            orRun: ["summary", meeting, "--json"]).run(service: service)
                guard !Task.isCancelled else { return }
                self?.show(answer)
            } catch {
                guard !Task.isCancelled, let self else { return }
                read = .failed(asFailure(error), previous: read.value)
            }
        }
    }

    func show(_ answer: SummaryRead) {
        if !isSupported { isSupported = true }
        // The open lines are kept by place, and another summary has other points there.
        if saved?.madeAt != answer.summary?.madeAt {
            toggled = []
            leftAt = nil
        }
        if read != .loaded(answer) { read = .loaded(answer) }
        // A question on screen stays, and says what a yes would replace now.
        if case .asking(var preview) = stage {
            preview.replaces = answer.summary.map { .init(madeAt: $0.madeAt, state: answer.state.rawValue) }
            if stage != .asking(preview) { stage = .asking(preview) }
        }
    }

    private func unsupported() {
        isSupported = false
        open = false
        read = .idle
    }

    /// The transcript changed, so a saved summary may be of an older version now. Without one there is nothing to compare.
    func transcriptChanged() {
        if saved != nil { load() }
    }

    /// The window came back, or events were missed.
    func refresh() {
        if hasLoaded { load() }
    }

    /// The window opened another meeting. A model call goes on, because it is paid for: the window keeps this model
    /// until the answer lands, so the meeting shows the running call when it opens again.
    func stop() {
        reading?.cancel()
        if stage == .previewing { working?.cancel() }
    }

    // MARK: A new summary

    /// Asks the service what a new summary would send. The answer is a question to the reader, or why it cannot be sent.
    func prepare() {
        guard !stage.isBusy, let service else { return }
        stage = .previewing
        working = Task { [weak self, meeting] in
            do {
                let preview = try await service.call(MeetingsAPI.SummaryPreviewed.self, .init(meeting: meeting))
                guard !Task.isCancelled else { return }
                self?.receive(preview)
            } catch {
                guard !Task.isCancelled else { return }
                self?.stage = .failed(Self.trouble(error, calling: false))
            }
        }
    }

    func receive(_ preview: SummaryPreview) {
        stage = preview.refusal.map { .failed(Trouble($0)) } ?? .asking(preview)
    }

    /// Takes the question or the error away. Nothing was sent.
    func dismiss() {
        if stage == .previewing { working?.cancel() }
        if case .making = stage { return }
        stage = .idle
    }

    /// The yes to the question on screen: the one place that starts a model call. It never runs again by itself or
    /// through the command, because a call whose answer was lost may have been paid for.
    func make() {
        guard case .asking(let preview) = stage, preview.refusal == nil, let service else { return }
        stage = .making(preview)
        window?.summariesInTheMaking[meeting] = self
        let replace = preview.replaces != nil || saved != nil
        working = Task { [weak self, meeting] in
            defer { self?.window?.summariesInTheMaking[meeting] = nil }
            do {
                let answer = try await service.call(MeetingsAPI.SummaryMake.self, .init(meeting: meeting, replace: replace ? true : nil),
                                                    timeout: Self.makeTimeout)
                self?.finish(answer)
            } catch where Task.isCancelled || error is CancellationError {
                self?.cancelled()
            } catch {
                self?.stage = .failed(Self.trouble(error, calling: true))
                // The answer can be lost after the service saved the summary.
                self?.load()
            }
        }
    }

    /// Stops the call. The service hears `$/cancel` and saves nothing; what the model read until then can still count.
    func cancelMake() {
        guard case .making = stage else { return }
        working?.cancel()
    }

    private func cancelled() {
        stage = .idle
        load()
    }

    private func finish(_ answer: SummaryMade) {
        switch answer {
        case .made(let summary):
            stage = .idle
            show(SummaryRead(title: read.value?.title ?? "", state: .current, summary: summary))
            let title = window?.meeting(meeting)?.displayTitle
            let ready = title.map { "The summary of “\($0)” is ready" } ?? "The summary is ready"
            if open, window?.detail === detail {
                GenAnnounce.post(ready)
            } else {
                window?.notices.push(StackedNotice(text: ready, actions: [
                    StackedNotice.Action("Show", symbol: "checklist") { [weak window, meeting] _ in window?.showSummary(of: meeting) },
                ]))
            }
            // The transcript can have changed while the model read it.
            load()
        case .refused(let refusal):
            stage = .failed(Trouble(refusal))
            load()
        }
    }

    private static func trouble(_ error: Error, calling: Bool) -> Trouble {
        if let lost = error as? MeetingsService.Unavailable {
            return Trouble(MeetingsCLI.Failure(
                sentence: calling ? "The Meetings service did not answer. The model may have read the transcript already, so look for a summary before you try again."
                    : "The Meetings service did not answer. Nothing was sent.",
                detail: lost.reason))
        }
        let failure = asFailure(error)
        // The service's own words for this one name a terminal command.
        if failure.code == EngineJobRefusal.code { return Trouble(text: EngineJobsModel.gateText) }
        return Trouble(failure)
    }
}

extension MeetingSummary {
    /// The summary as Markdown: every section with a point, each point with its owner and the times of its lines. A
    /// guessed name keeps the mark the command line gives it, and the last line says what the mark means.
    func markdown(title: String, note: String? = nil) -> String {
        let made = "Summary made \(Self.stamp(madeAt))" + (model.map { " by \($0)" } ?? "") + "."
        var blocks = ["# \(Self.oneLine(title))", [made, note].compactMap { $0 }.joined(separator: " ")]
        for section in sections {
            blocks.append("## \(section.title)")
            blocks.append(points(section).map { "- \($0.markdownText)" }.joined(separator: "\n"))
        }
        if hasGuess { blocks.append("[Name] is a guess: nobody confirmed that voice, or no cited line shows the name.") }
        return blocks.joined(separator: "\n\n") + "\n"
    }

    fileprivate static func oneLine(_ text: String) -> String {
        text.split(whereSeparator: \.isNewline).joined(separator: " ")
    }

    /// "2026-01-12 14:02": a copied text is read on another day, so it says the date and never "Today".
    private static func stamp(_ text: String) -> String {
        guard let date = MeetingsFormat.date(text) else { return text }
        let out = DateFormatter()
        out.locale = Locale(identifier: "en_US_POSIX")
        out.dateFormat = "yyyy-MM-dd HH:mm"
        return out.string(from: date)
    }
}

private extension MeetingSummary.Point {
    var markdownText: String {
        let name = owner.map(\.who.markedText)
        let body = MeetingSummary.oneLine(text)
        let owned = name.map { body.hasPrefix($0) ? body : "**\($0)**: \(body)" } ?? body
        var times: [String] = []
        for time in lines.compactMap(\.time) where !times.contains(time) { times.append(time) }
        return times.isEmpty ? owned : "\(owned) (\(times.joined(separator: ", ")))"
    }
}
