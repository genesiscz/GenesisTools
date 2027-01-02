import SwiftUI
import UniformTypeIdentifiers

extension EditorSkin {
    /// The blocks of a timeline in the colours of the system, because this window follows light and dark.
    static let readout: EditorSkin = {
        var skin = EditorSkin.classic
        skin.colors.text = .primary
        skin.colors.dim = .secondary
        skin.colors.playhead = .accentColor
        skin.colors.accent = .accentColor
        return skin
    }()
}

/// The Readout window: the videos at the left, the picture with its curves in the middle, and at the right one moment, the
/// clues, or the report.
struct ReadoutWindowView: View {
    @Bindable var model: ReadoutModel

    var body: some View {
        let _ = RenderProbe.hit("readout.root")
        NavigationSplitView {
            ReadoutSidebar(model: model).navigationSplitViewColumnWidth(min: 180, ideal: 220, max: 320)
        } detail: {
            detail
                .frame(minWidth: 420, maxWidth: .infinity, maxHeight: .infinity)
                .inspector(isPresented: $model.showsInspector) {
                    ReadoutInspector(model: model).inspectorColumnWidth(min: 290, ideal: 360, max: 540)
                }
        }
        .navigationSplitViewStyle(.balanced)
        .navigationTitle(model.data?.movie.name ?? "Readout")
        .navigationSubtitle(model.data.map(Self.subtitle) ?? "")
        .toolbar { ReadoutToolbar(model: model) }
        .environment(\.editorSkin, .readout)
        .confirmationDialog("Remove \u{201C}\(model.asksToRemove?.name ?? "")\u{201D} from the list?",
                            isPresented: Binding(get: { model.asksToRemove != nil }, set: { if !$0 { model.asksToRemove = nil } }), presenting: model.asksToRemove) { analysis in
            Button("Remove", role: .destructive) { Task { await model.remove(analysis) } }
        } message: { _ in
            Text("Its values, your answers, its report and its film go. The video itself stays where it is.")
        }
        .dropDestination(for: URL.self) { urls, _ in
            let movies = urls.filter(Self.isMovie)
            guard !movies.isEmpty else { return false }
            Task { await model.add(movies) }
            return true
        }
    }

    private static func subtitle(_ data: ReadoutData) -> String {
        [ReadoutTime.clock(ReadoutModel.us(data.movie.seconds)), data.speakers.map { $0 == 1 ? "one person speaks" : "\($0) people speak" }]
            .compactMap { $0 }.joined(separator: ", ")
    }

    static func isMovie(_ url: URL) -> Bool {
        guard url.isFileURL, let type = UTType(filenameExtension: url.pathExtension) else { return false }
        return type.conforms(to: .movie)
    }

    @ViewBuilder private var detail: some View {
        if let failure = model.listFailure {
            FailureInline(failure, identifier: "readout.listFailure") { Task { await model.readAll() } }
        } else if let failure = model.viewFailure {
            FailureInline(failure, identifier: "readout.failure") { Task { await model.readView() } }
        } else if let data = model.data {
            ReadoutStage(model: model, data: data)
        } else if model.analyses?.isEmpty == true {
            EmptyState(symbol: "film", text: "No video yet", detail: "Drop a video here. It stays where it is, and nothing leaves this Mac.",
                       actionTitle: "Choose a video…") { ReadoutWindow.chooseMovies(for: model) }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            PulsingDots(color: .secondary).accessibilityLabel("The video is being read")
        }
    }
}

private struct ReadoutSidebar: View {
    let model: ReadoutModel

    var body: some View {
        let _ = RenderProbe.hit("readout.sidebar")
        List(selection: Binding(get: { model.chosen }, set: { next in if let next { Task { await model.choose(next) } } })) {
            Section("Videos") {
                ForEach(model.analyses ?? []) { analysis in
                    SidebarRow(analysis: analysis, run: model.runs[analysis.id]) { model.asksToRemove = analysis }.tag(analysis.id)
                }
            }
        }
        .listStyle(.sidebar)
        .accessibilityIdentifier("readout.videos")
    }
}

private struct SidebarRow: View {
    let analysis: ReadoutAnalysis
    let run: ReadoutData.Run?
    let remove: () -> Void

    private var state: String {
        if let run, run.state == .running { return run.message.isEmpty ? "Working" : run.message }
        return analysis.readings.map { $0 == 1 ? "1 value" : "\($0) values" } ?? "Not measured"
    }

    var body: some View {
        HStack(spacing: 6) {
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: analysis.name).lineLimit(1).truncationMode(.middle)
                Text(verbatim: state).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            if run?.state == .running { PulsingDots(color: .secondary).accessibilityHidden(true) }
        }
        .padding(.vertical, 2)
        .contextMenu {
            PathActionsMenu(path: analysis.movie)
            Divider()
            // lint-rules-ignore: a context menu is built when it opens, so no row carries this button at rest
            Button("Remove from the List…", role: .destructive, action: remove).disabled(run?.state == .running)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ReadoutToolbar: ToolbarContent {
    @Bindable var model: ReadoutModel

    var body: some ToolbarContent {
        ToolbarItem(placement: .navigation) {
            Button { ReadoutWindow.chooseMovies(for: model) } label: { Label("Add a video", systemImage: "plus") }
                .instantTooltip("Add a video (⌘O)")
                .accessibilityIdentifier("readout.add")
        }
        ToolbarItemGroup(placement: .primaryAction) {
            if model.isRunning {
                Button { Task { await model.stop() } } label: { Label("Stop", systemImage: "stop.fill") }
                    .instantTooltip("Stop. What is measured already stays. (⌘.)")
                    .accessibilityIdentifier("readout.stop")
            } else if let data = model.data, data.isMeasured {
                MeasureMenu(title: "Measure again", speakers: data.speakers) { speakers in Task { await model.begin(.run, speakers: speakers) } }
                    .disabled(data.movie.state == .gone)
            }
            Button { model.showsInspector.toggle() } label: { Label("Details", systemImage: "sidebar.trailing") }
                .instantTooltip(model.showsInspector ? "Hide the details (⌥⌘I)" : "Show the details (⌥⌘I)")
                .accessibilityIdentifier("readout.inspector")
        }
    }
}

/// How many people speak is never guessed: a person says it, or says that they do not know.
struct MeasureMenu: View {
    let title: String
    let speakers: Int?
    let begin: (Int?) -> Void

    var body: some View {
        Menu {
            Section("How many people speak?") {
                ForEach(1...6, id: \.self) { count in
                    Button { begin(count) } label: {
                        if count == speakers { Label(Self.words(count), systemImage: "checkmark") } else { Text(Self.words(count)) }
                    }
                }
            }
        } label: { Label(title, systemImage: "ruler").labelStyle(.titleAndIcon) } primaryAction: { begin(nil) }
            .instantTooltip(speakers.map { "\(title) with \(Self.words($0).lowercased()) (⌘R). Hold for another number." } ?? "\(title) (⌘R)")
            .accessibilityIdentifier("readout.measure")
    }

    static func words(_ count: Int) -> String { count == 1 ? "One person" : "\(count) people" }
}

// MARK: - Strips over the curves

/// A sentence over the whole width, with the one thing that helps.
struct ReadoutStrip<Trailing: View>: View {
    let symbol: String
    let words: String
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack(spacing: 10) {
            Label { Text(verbatim: words).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: symbol).foregroundStyle(.orange) }
            Spacer(minLength: 0)
            trailing
        }
        .font(.callout)
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
    }
}

struct RunStrip: View {
    let run: ReadoutData.Run
    let stop: () -> Void

    private var words: String {
        if !run.message.isEmpty { return run.message }
        return run.kind == .run ? "Measuring" : "A model reads the values and the words"
    }

    var body: some View {
        HStack(spacing: 10) {
            if run.share > 0 {
                ProgressView(value: min(1, run.share)).frame(width: 140)
            } else {
                ProgressView().controlSize(.small)
            }
            Text(verbatim: words).lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Button("Stop", action: stop).buttonStyle(.kit(.soft, size: .small))
        }
        .font(.callout)
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("readout.run")
    }
}

// MARK: - Before the first measurement

struct NotMeasuredView: View {
    @Bindable var model: ReadoutModel
    let data: ReadoutData

    var body: some View {
        let _ = RenderProbe.hit("readout.notMeasured")
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(model.isRunning ? "The first measurement runs" : "Not measured yet").font(.title3.weight(.semibold))
                    Text(model.isRunning ? "The values stand here when it is done. It goes on when you close the window."
                                         : "Everything runs on this Mac. No account and no transcription is started.").foregroundStyle(.secondary)
                }
                if !model.isRunning {
                    HStack(spacing: 12) {
                        Picker("How many people speak?", selection: $model.people) {
                            Text("I do not know").tag(0)
                            Divider()
                            ForEach(1...6, id: \.self) { Text(verbatim: MeasureMenu.words($0)).tag($0) }
                        }
                        .fixedSize()
                        Button("Measure") { Task { await model.begin(.run) } }
                            .buttonStyle(.kit(.primary, hue: .play))
                            .disabled(data.movie.state == .gone)
                            .accessibilityIdentifier("readout.measureFirst")
                    }
                }
                if let preflight = model.preflight { can(preflight) } else if data.movie.state != .gone {
                    PulsingDots(color: .secondary).accessibilityLabel("The video is looked at")
                }
            }
            .frame(maxWidth: 640, alignment: .leading)
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func can(_ preflight: ReadoutPreflight) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("What can be measured here").font(.headline)
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 10, verticalSpacing: 7) {
                ForEach(preflight.can) { one in
                    GridRow {
                        Image(systemName: Self.symbol(one.answer)).foregroundStyle(one.answer == .no ? AnyShapeStyle(.tertiary) : AnyShapeStyle(.secondary))
                            .accessibilityLabel(Self.word(one.answer))
                        Text(verbatim: one.title).foregroundStyle(one.answer == .no ? .secondary : .primary)
                        Text(verbatim: one.because).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            ForEach(preflight.askFirst.filter { $0.id != "speakers" }) { ask in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Label { Text(verbatim: ask.says).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "questionmark.circle") }
                        .foregroundStyle(.secondary)
                    CopyChip(label: "Copy the command", value: ask.command, tooltip: ask.command, what: "command")
                }
            }
        }
    }

    private static func symbol(_ answer: ReadoutPreflight.Can.Answer) -> String {
        switch answer {
        case .yes: "checkmark.circle"
        case .weak: "circle.lefthalf.filled"
        case .no: "minus.circle"
        }
    }

    private static func word(_ answer: ReadoutPreflight.Can.Answer) -> String {
        switch answer {
        case .yes: "yes"
        case .weak: "only weakly"
        case .no: "no"
        }
    }
}
