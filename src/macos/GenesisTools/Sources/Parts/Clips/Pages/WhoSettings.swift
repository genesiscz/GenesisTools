import GenesisKit
import SwiftUI

/// Who does each kind of work, and what the app may spend. Money has figures of one width, no colour and no movement.
struct WhoSettings: View {
    @State private var model: WhoModel
    @State private var showsHow = false
    @State private var isChanging = false
    @State private var typed = ""
    @Environment(\.clipsSkin) private var skin

    init(shell: ShellModel) { _model = State(initialValue: WhoModel(backend: shell.backend)) }

    /// The words of the page for each kind of work, with its sign.
    static let words: [String: (title: String, about: String, symbol: String, reason: ClipsReason)] = [
        "words": ("Writes down what he says", "Asks you before it starts", "mic.fill", .laugh),
        "look": ("Finds laughs, faces and heads", "For every clip", "face.smiling", .shout),
        "titles": ("Writes titles, hooks and texts", "For every clip that you keep", "textformat", .chat),
        "script": ("Writes the script for the Studio", "Only when you press the button", "book.fill", .viewers),
        "voice": ("Speaks the script", "For the videos of the Studio", "waveform", .quiet),
        "pictures": ("Makes pictures", "For the videos of the Studio", "photo.fill", .sound),
        "motion": ("Makes moving pictures", "For the videos of the Studio", "film.fill", .game),
    ]

    /// What the app does itself when no account shall do it. So nobody is missing there.
    private static let alone = ["pictures": "The app draws them.", "motion": "The app moves its drawings."]
    static let byItselfWords = "By itself: only at the hours and on the power that At night allows"
    /// The hub's page of which accounts each tool may use, in turn.
    static let turnPage = UsageSettingsPages.accountsPageID
    /// The one line that adds a Claude plan to GenesisTools.
    static let adds = "tools claude login"

    var body: some View {
        let _ = RenderProbe.hit("clips.whoSettings")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("Who does the work?", size: 27)
            Text("This Mac does most of it for free. Your AI accounts are the ones of GenesisTools.").font(ClipsFont.read(14)).foregroundStyle(skin(.second)).padding(.top, 10)
            switch model.who {
            case .idle, .loading: Text("Reading who does what").font(ClipsFont.read(13.5)).foregroundStyle(skin(.second)).padding(.top, 24)
            case .failed(let failure): Text(verbatim: failure.sentence).font(ClipsFont.read(14)).foregroundStyle(skin(.text)).padding(.top, 24)
            case .loaded(let who):
                VStack(spacing: 0) { ForEach(who.rows) { row in rowView(row) } }.padding(.top, 14)
                if let problem = model.problem { Text(verbatim: problem.sentence).font(ClipsFont.read(13)).foregroundStyle(skin(.warning)).padding(.top, 10) }
                spend(who.spend).padding(.top, 20)
            }
        }
        .task { await model.read() }
        .confirmationDialog("\(model.asked?.choice.name ?? "")", isPresented: .init(get: { model.asked != nil }, set: { if !$0 { model.asked = nil } })) {
            Button("Use it") { model.confirm() }
            Button("Not now", role: .cancel) { model.asked = nil }
        } message: { Text(verbatim: question) }
    }

    private var question: String {
        guard let choice = model.asked?.choice else { return "" }
        let price = choice.costs == .plan ? "It uses the plan of your account \(choice.account ?? "")." : "It costs \(choice.price). The app still asks before each payment."
        return [price, choice.note].compactMap { $0 }.joined(separator: " ")
    }

    private func rowView(_ row: ClipsWho.Row) -> some View {
        let known = Self.words[row.job]
        return HStack(spacing: 18) {
            Image(systemName: known?.symbol ?? "circle.fill").font(.system(size: 14, weight: .bold)).foregroundStyle(skin(.ink)).frame(width: 34, height: 34).background(skin(known?.reason), in: RoundedRectangle(cornerRadius: 12, style: .continuous)).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: known?.title ?? row.job.capitalized).font(ClipsFont.name(15)).foregroundStyle(skin(.text))
                Text(verbatim: Self.says(row)).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                if row.job == "titles", row.now == nil, showsHow { how.padding(.top, 6) }
                if row.job == "titles" { turns.padding(.top, 6) }
                if row.job == "words", let mode = model.wholeStream { wholeStreams(mode).padding(.top, 6) }
                if row.job == "words", model.wholeStream == nil, let failure = model.wholeStreamFailure { unread(failure).padding(.top, 6) }
            }
            Spacer(minLength: 12)
            if let price = row.now?.price ?? (Self.alone[row.job] == nil ? nil : "free") { Text(verbatim: price).font(ClipsFont.read(13)).monospacedDigit().foregroundStyle(skin(.second)).fixedSize() }
            chooser(row).frame(width: 232, alignment: .leading)
        }
        .frame(minHeight: 58)
        .accessibilityElement(children: .contain)
    }

    private var turns: some View {
        Button("Ask me, and in turn") { FeatureSettingsLaunch.open(pageID: Self.turnPage) }
            .buttonStyle(.clipsKey(.plain, .small))
            .instantTooltip("Which accounts GenesisTools may use, and in which order")
    }

    private func wholeStreams(_ mode: String) -> some View {
        let names = [(ClipsWordsSettings.button, "When I press"), (ClipsWordsSettings.byItself, "By itself")]
        let name = names.first { $0.0 == mode }?.1 ?? mode
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text("A whole stream without words:").font(ClipsFont.read(12.5)).foregroundStyle(skin(.text))
                MenuButton(style: .clipsKey(.plain, .small), items: {
                    names.map { value, title in MenuButtonItem.action(title, checked: value == mode) { model.setWholeStream(value) } }
                }) {
                    KeyLabel(title: name, symbol: "chevron.down")
                }
                .accessibilityLabel("Who writes down a whole stream")
                .accessibilityValue(name)
                .disabled(model.isSavingWholeStream)
            }
            Text(verbatim: Self.byItselfWords).font(ClipsFont.read(12)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func unread(_ failure: ClipsFailure) -> some View {
        HStack(spacing: 8) {
            Text(verbatim: "A whole stream without words: \(failure.sentence)").font(ClipsFont.read(12.5)).foregroundStyle(skin(.warning)).fixedSize(horizontal: false, vertical: true)
            if !failure.detail.isEmpty { DetailKey(text: failure.detail) }
            Button("Try again") { Task { await model.readWholeStream() } }.buttonStyle(.clipsKey(.plain, .small)).instantTooltip("Read the setting again")
        }
    }

    /// The line under a kind of work: what is missing, what comes with the one who does it, or when it happens.
    static func says(_ row: ClipsWho.Row) -> String {
        if row.now == nil, let alone = alone[row.job] { return row.choices.isEmpty ? [alone, row.why].compactMap { $0 }.joined(separator: " ") : "\(alone) One of your accounts can do it too." }
        return row.why ?? row.now?.note ?? words[row.job]?.about ?? ""
    }

    private var how: some View {
        HStack(spacing: 8) {
            Text("Write this in the Terminal, then come back:").font(ClipsFont.read(12.5)).foregroundStyle(skin(.text))
            Button { Clipboard.copy(Self.adds) } label: { KeyLabel(title: Self.adds, symbol: "doc.on.doc") }.buttonStyle(.clipsKey()).instantTooltip("Copy it")
        }
    }

    @ViewBuilder private func chooser(_ row: ClipsWho.Row) -> some View {
        let name = row.now?.name ?? (Self.alone[row.job] == nil ? "Nobody yet" : "This Mac")
        if row.now == nil, row.job == "titles" {
            // Nobody does it, so the way to somebody is the loudest thing of the row.
            if row.choices.isEmpty {
                Button(showsHow ? "Look again" : "Add a Claude plan") {
                    if showsHow { Task { await model.read() } }
                    showsHow = true
                }
                .buttonStyle(.clipsKey(.main))
            } else {
                MenuButton(style: .clipsKey(.main, .small, fills: true), items: { row.choices.map { choice in MenuButtonItem.action("\(choice.name), \(choice.price)", checked: false) { model.choose(choice, for: row.job) } } }) {
                    KeyLabel(title: "Choose an account", symbol: "chevron.down")
                }
                .accessibilityLabel("Choose who \(Self.words[row.job]?.title.lowercased() ?? row.job)")
            }
        } else if row.isOpen {
            MenuButton(style: .clipsKey(.plain, .small, fills: true), items: {
                row.choices.map { choice in MenuButtonItem.action("\(choice.name), \(choice.price)", checked: choice.id == row.now?.id) { model.choose(choice, for: row.job) } }
                    + (row.mayBeNobody ? [MenuButtonItem.action(Self.alone[row.job] == nil ? "Nobody" : "This Mac, free", checked: row.now == nil) { model.choose(nil, for: row.job) }] : [])
            }) {
                HStack {
                    Text(verbatim: name).lineLimit(1)
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold))
                }
            }
            .accessibilityLabel(Self.words[row.job]?.title ?? row.job)
            .accessibilityValue(name)
        } else {
            Text(verbatim: name).font(ClipsFont.name(13.5)).foregroundStyle(skin(.second)).padding(.horizontal, 12)
        }
    }

    private func spend(_ spend: ClipsWho.Spend) -> some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 3) {
                Text("The app may spend").font(ClipsFont.name(15)).foregroundStyle(skin(.text))
                Text(verbatim: spend.limitUsd > 0 ? "\(WhoModel.said(spend.usedUsd)) of it is used\(ClipsTime.date(spend.since).map { " since \(ClipsTime.date($0))" } ?? ""). It still asks before each payment." : "Only you can change this. It still asks before each payment.")
                    .font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second))
            }
            Spacer(minLength: 8)
            if isChanging {
                TextField("Amount in dollars", text: $typed, prompt: Text(verbatim: WhoModel.said(spend.limitUsd))).textFieldStyle(.roundedBorder).font(.system(size: 15).monospacedDigit()).frame(width: 90).onSubmit(save)
                Button("Set", action: save).buttonStyle(.clipsKey(.main)).disabled(WhoModel.dollars(typed) == nil)
                Button("Cancel") { isChanging = false }.buttonStyle(.clipsKey())
            } else {
                Text(verbatim: WhoModel.said(spend.limitUsd)).font(.system(size: 28, weight: .heavy, design: .rounded)).monospacedDigit().foregroundStyle(skin(.text))
                Button("Change") {
                    typed = ""
                    isChanging = true
                }
                .buttonStyle(.clipsKey())
            }
        }
        .padding(.horizontal, 20)
        .frame(minHeight: 82)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private func save() {
        guard let usd = WhoModel.dollars(typed) else { return }
        isChanging = false
        model.limit(usd)
    }
}

/// What the clips take on the disk, by streamer, and the switch for old movies. Each row opens its folders in the Finder.
struct DiskSettings: View {
    let shell: ShellModel
    @State private var disk: ClipsLoad<ClipsDisk> = .idle
    /// Why the switch did not move, and what it was asked to be.
    @State private var refusal: (on: Bool, failure: ClipsFailure)?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.diskSettings")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle(disk.value.map { "Your clips take \(ClipsDisk.size($0.bytes))" } ?? "Disk", size: 27)
            Text(verbatim: lead).font(ClipsFont.read(14)).monospacedDigit().foregroundStyle(skin(.second)).padding(.top, 10)
            if let disk = disk.value {
                let most = max(1, disk.streamers.map(\.bytes).max() ?? 1)
                VStack(spacing: 4) {
                    // lint-rules-ignore: short list (the streamers of one person)
                    ForEach(disk.streamers) { row in rowView(row, share: row.bytes / most) }
                }
                .padding(.top, 22)
                HStack(spacing: 14) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Everything lies in one folder").font(ClipsFont.name(15)).foregroundStyle(skin(.text))
                        Text(verbatim: "Also \(ClipsDisk.size(disk.other.bytes)) of sounds, styles and videos of the Studio").font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second))
                    }
                    Spacer(minLength: 8)
                    Button("Show the folder") { PathOpener.open(disk.folder) }.buttonStyle(.clipsKey())
                }
                .padding(.horizontal, 20)
                .frame(minHeight: 82)
                .background(skin(.field), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                .padding(.top, 22)
                if let old = disk.oldMovies, shell.can(ClipsAPI.DiskClean.name) { oldCard(old) }
            }
        }
        .task { await read() }
    }

    private func oldCard(_ old: ClipsDisk.OldMovies) -> some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Remove old movies").font(ClipsFont.name(15)).foregroundStyle(skin(.text))
                Text(verbatim: old.says).font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                if let refusal {
                    FailureInline(refusal.failure.report("Switch the removal of old movies"), form: .compact, identifier: "clips-clean-failure") { Task { await clean(refusal.on) } }
                }
            }
            Spacer(minLength: 8)
            Toggle("Remove old movies", isOn: Binding(get: { old.on }, set: { on in Task { await clean(on) } })).toggleStyle(ClipsSwitch()).labelsHidden()
        }
        .padding(.horizontal, 20).padding(.vertical, 16)
        .frame(minHeight: 82)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .padding(.top, 12)
    }

    private func clean(_ on: Bool) async {
        do {
            let answer = try await shell.backend.call(ClipsAPI.DiskClean.self, .init(on: on))
            refusal = nil
            if var now = disk.value { now.oldMovies = answer; disk = .loaded(now) }
        } catch { refusal = (on, ClipsService.failure(error, of: ClipsAPI.DiskClean.name)) }
    }

    private var lead: String {
        switch disk {
        case .loaded(let disk): "\(ClipsDisk.size(disk.freeBytes)) are free on this Mac. \(disk.oldMovies?.on == true ? "The app removes old movies once a day." : "The app deletes nothing by itself.")"
        case .failed(let failure): failure.sentence
        case .idle, .loading: "Counting the files"
        }
    }

    private func read() async {
        guard shell.can(ClipsAPI.DiskGet.name) else { return disk = .failed(.newerService("This page")) }
        do { disk = .loaded(try await shell.backend.call(ClipsAPI.DiskGet.self, .init())) } catch { disk = .failed(ClipsService.failure(error, of: ClipsAPI.DiskGet.name)) }
    }

    private func rowView(_ row: ClipsDisk.Row, share: Double) -> some View {
        let known = shell.streamers.first { $0.slug == row.streamer }, name = row.name ?? row.streamer ?? "Without a streamer"
        return HStack(spacing: 16) {
            if let known { StreamerFace(row: known, size: 52, cover: shell.cover(of: known.slug)) } else { Image(systemName: "film.stack").font(.system(size: 20, weight: .semibold)).foregroundStyle(skin(.second)).frame(width: 52, height: 52) }
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(verbatim: name).font(ClipsFont.part(17)).foregroundStyle(skin(.text)).lineLimit(1)
                    Text(verbatim: Self.holds(row)).font(ClipsFont.read(13)).monospacedDigit().foregroundStyle(skin(.second)).lineLimit(1)
                }
                GeometryReader { place in
                    Capsule().fill(known.map { skin(streamer: $0.mark) } ?? skin(.quiet)).frame(width: max(14, place.size.width * share))
                }
                .frame(height: 14)
                .accessibilityHidden(true)
            }
            Text(verbatim: ClipsDisk.size(row.bytes)).font(ClipsFont.part(17)).monospacedDigit().foregroundStyle(skin(.text)).frame(width: 84, alignment: .trailing)
            Button("Show") { shell.show(folders: row.clips.folders.isEmpty ? row.recordings.folders : row.clips.folders) }.buttonStyle(.clipsKey()).instantTooltip("Show the files in the Finder")
                .accessibilityLabel("Show the files of \(name) in the Finder")
        }
        .frame(minHeight: 82)
        .accessibilityElement(children: .contain)
    }

    /// "7 clips and 3 recordings. 230 MB are test pictures."
    static func holds(_ row: ClipsDisk.Row) -> String {
        let things = [(row.clips.count, "clip"), (row.recordings.count, "recording")].filter { $0.0 > 0 }.map { Plural.count($0.0, $0.1) }.joined(separator: " and ")
        // An agent draws them to look at its work, and draws them again when it needs them.
        let isMuch = row.proofs.bytes > row.bytes * 0.1
        return [things, isMuch ? "\(ClipsDisk.size(row.proofs.bytes)) are pictures that an agent made to check them" : ""].filter { !$0.isEmpty }.joined(separator: ". ")
    }
}
