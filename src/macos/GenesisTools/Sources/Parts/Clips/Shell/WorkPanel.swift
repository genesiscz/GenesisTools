import SwiftUI

/// What runs, what waits and why, and what ended. It stands over the page and grows out of the scissors at the foot.
struct WorkPanel: View {
    let shell: ShellModel
    let room: CGSize
    @Environment(\.clipsSkin) private var skin

    private var model: WorkModel { shell.panel }

    var body: some View {
        let _ = RenderProbe.hit("clips.workPanel")
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                PartTitle("At work", size: 23)
                Spacer()
                pause
            }
            .padding(.horizontal, 20)
            .padding(.top, 18)
            .padding(.bottom, 12)
            switch model.list {
            case .idle, .loading: Text("Reading the work").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).padding(20)
            case .failed(let failure): Text(verbatim: failure.sentence).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).padding(20)
            case .loaded(let list): filled(list)
            }
        }
        .frame(width: min(520, room.width - 28), alignment: .topLeading)
        .background(skin(.window).opacity(0.94))
        .background(.ultraThickMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 28, style: .continuous).strokeBorder(skin(.hairline)))
        .shadow(color: .black.opacity(0.45), radius: 30, y: 14)
        // It grows upwards out of the scissors at the foot.
        .frame(maxHeight: min(604, room.height - 28), alignment: .bottomLeading)
        .task { await model.read() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("At work")
        .accessibilityAddTraits(.isModal)
    }

    private var pause: some View {
        let paused = model.list.value?.paused == true
        return Button { model.pause(!paused) } label: { KeyLabel(title: paused ? "Go on" : "Stop all", symbol: paused ? "play.fill" : "pause.fill") }
            .buttonStyle(.clipsKey(paused ? .main : .plain))
            .disabled(!model.can(ClipsAPI.PauseQueue.name) || model.isAsking)
            .modifier(TooltipWhen(text: model.can(ClipsAPI.PauseQueue.name) ? nil : "This window is newer than the app behind it. Close it and open it again."))
    }

    private func filled(_ list: ClipsWorkList) -> some View {
        let runs = list.runs, waits = list.rows.filter { $0.job.state == .queued }, ended = list.rows.filter { !$0.job.isOpen }
        // The panel is as high as its rows. Only a long list scrolls.
        return ViewThatFits(in: .vertical) {
            rows(list, runs, waits, ended)
            ScrollView(.vertical) { rows(list, runs, waits, ended) }
        }
    }

    private func rows(_ list: ClipsWorkList, _ runs: [ClipsWorkList.Row], _ waits: [ClipsWorkList.Row], _ ended: [ClipsWorkList.Row]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if let says = list.stopSays { note(says) }
            if let program = list.program { note(program) }
            ForEach(runs) { WorkHero(shell: shell, row: $0) }
            ForEach(list.asks) { ask in
                WorkRow(shell: shell, clip: ask.about?.clipId, kind: "ask", title: ask.text, words: ["Needs your yes", ask.costs].compactMap { $0 }.joined(separator: ". ") + ".") {
                    ForEach(ask.answers.prefix(1), id: \.label) { answer in Button(answer.label) { shell.answer(ask, answer) }.buttonStyle(.clipsKey(.main)) }
                }
            }
            ForEach(waits) { row in
                WorkRow(shell: shell, clip: row.job.target.clipId, kind: row.job.kind, title: row.job.label, words: Self.words(Self.what(row.job.kind), row.says, row.by.says)) {
                    if row.first {
                        Text("next").font(ClipsFont.name(13)).foregroundStyle(skin(.second))
                    } else if row.waits?.code == "disk" {
                        Button("Make room") { ClipsSettings.show(shell, tab: .disk) }.buttonStyle(.clipsKey()).instantTooltip("What your clips take, by streamer")
                    } else {
                        Button("First") { model.first(row.job) }.buttonStyle(.clipsKey()).disabled(!model.can(ClipsAPI.JobFirst.name))
                    }
                    stop(row.job)
                }
            }
            if runs.isEmpty, waits.isEmpty, list.asks.isEmpty {
                HStack(spacing: 14) {
                    Snip(size: 34, mood: .sleeps)
                    Text(list.stopSays == nil ? "Nothing to do. The next stream wakes me." : "Nothing waits.").font(ClipsFont.label(14)).foregroundStyle(skin(.second))
                }
                .padding(20)
            }
            if !ended.isEmpty {
                Text("Done today").font(ClipsFont.name(13)).foregroundStyle(skin(.second)).padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 2)
                ForEach(ended) { row in
                    WorkRow(shell: shell, clip: row.job.target.clipId, kind: row.job.kind, title: title(row), words: Self.words(row.job.state == .failed ? PlainWords.failed(row.job).sentence : row.detail, row.by.says)) {
                        if row.job.state == .failed, let detail = PlainWords.failed(row.job).detail { DetailKey(text: detail) }
                        if let path = row.job.result?.path, row.job.state == .done { Button("Show") { PathOpener.reveal(path) }.buttonStyle(.clipsKey()).instantTooltip("Show the file in Finder") }
                        if row.job.state == .done, let address = address(row.job) { Button("Look") { ClipsPage.open(address) }.buttonStyle(.clipsKey()).instantTooltip("Open it on the site") }
                        if row.job.state == .failed || row.job.state == .cancelled { Button("Again") { model.again(row.job) }.buttonStyle(.clipsKey()).disabled(!model.can(ClipsAPI.JobAgain.name)) }
                    }
                }
            }
        }
        .padding(.bottom, 14)
    }

    /// Where a post stands, when the clip knows its address there.
    private func address(_ job: ClipsJob) -> URL? {
        guard job.kind.hasPrefix("post."), let site = job.target.url else { return nil }
        return shell.card(job.target.clipId)?.out?.first { $0.platform == site }?.url.flatMap(URL.init)
    }

    private static func words(_ parts: String?...) -> String { parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ") }

    /// What a job is for, when its name does not say it.
    private static func what(_ kind: String) -> String? { kind == ClipsAPI.LoadAhead.jobKind ? "Some seconds around it, so that you can make it longer." : nil }

    private func title(_ row: ClipsWorkList.Row) -> String {
        switch row.job.state {
        case .failed: row.job.label
        case .cancelled: "\(row.job.label): stopped"
        default: row.job.label
        }
    }

    private func note(_ words: String) -> some View {
        Text(verbatim: words).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(skin(.shout, .band), in: RoundedRectangle(cornerRadius: 16, style: .continuous)).padding(.horizontal, 14).padding(.bottom, 8)
    }

    private func stop(_ job: ClipsJob) -> some View {
        Button { model.stop(job) } label: { Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).frame(width: 22, height: 22) }
            .buttonStyle(.genHoverPlain()).instantTooltip("Take it out of the line").accessibilityLabel("Stop \(job.label)")
    }
}

/// What runs now: Snip cuts along the line, and his place is the share that is done.
private struct WorkHero: View {
    let shell: ShellModel
    let row: ClipsWorkList.Row
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.workHero")
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 14) {
                WorkFace(shell: shell, clip: row.job.target.clipId, kind: row.job.kind)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: row.job.label).font(ClipsFont.part(16)).foregroundStyle(skin(.text)).lineLimit(2)
                    if !row.says.isEmpty { Text(verbatim: row.says).font(ClipsFont.read(13)).foregroundStyle(row.stuck == nil ? skin(.second) : skin(.warning)).lineLimit(2) }
                    if let who = row.by.says { Text(verbatim: who).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)) }
                }
                Spacer(minLength: 0)
                if let left = row.leftSec { Text(verbatim: ClipsTime.length(max(60, (left / 60).rounded(.up) * 60))).font(ClipsFont.name(14)).monospacedDigit().foregroundStyle(skin(.text)) }
                if !row.isOnItsWay { Button("Stop") { shell.panel.stop(row.job) }.buttonStyle(.clipsKey()) }
            }
            CutLine(share: row.share, size: 44).frame(height: 44)
        }
        .padding(.horizontal, 16)
        .padding(.top, 15)
        .padding(.bottom, 12)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .padding(.horizontal, 14)
        .padding(.bottom, 8)
    }
}

private struct WorkRow<Keys: View>: View {
    let shell: ShellModel
    let clip: String?
    let kind: String
    let title: String
    let words: String
    @ViewBuilder let keys: Keys
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.workRow")
        HStack(spacing: 14) {
            WorkFace(shell: shell, clip: clip, kind: kind)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: title).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).lineLimit(2)
                if !words.isEmpty { Text(verbatim: words).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(2) }
            }
            Spacer(minLength: 0)
            keys
        }
        .padding(.vertical, 12)
        .overlay(alignment: .bottom) { skin(.hairline).frame(height: 1).padding(.leading, 56) }
        .padding(.horizontal, 18)
    }
}

/// The face of the clip that a job is about, else a sign of what is done.
private struct WorkFace: View {
    let shell: ShellModel
    let clip: String?
    let kind: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.workFace")
        if let card = shell.card(clip), card.isShown {
            ClipCover(card: card, size: CGSize(width: 42, height: 42), head: 7, gameHeight: 13, headWidth: 30)
        } else {
            Image(systemName: Self.sign(kind)).font(.system(size: 15, weight: .bold)).foregroundStyle(skin(.second)).frame(width: 42, height: 42).background(skin(.chosenRow), in: Circle()).accessibilityHidden(true)
        }
    }

    static func sign(_ kind: String) -> String {
        switch kind {
        case "ask": "questionmark"
        case "clip.cut", "clip.movie", "clip.quality", "clip.ahead", "recording.open": "arrow.down"
        case "recording.measure", "clip.scan", "clip.point", "clip.pair": "eye.fill"
        case "clip.transcribe", "recording.transcribe": "mic.fill"
        case "clip.titles", "clip.notes": "text.quote"
        case "clip.export", "clip.preview": "film.fill"
        case "publisher.connect": "key.fill"
        case _ where kind.hasPrefix("post."): "paperplane.fill"
        case _ where kind.hasPrefix("captions."): "textformat"
        case _ where kind.hasPrefix("studio."): "wand.and.stars"
        default: "scissors"
        }
    }
}
