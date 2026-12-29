import SwiftUI

/// Every clip as a wall of faces. The filters are the reasons, with their colour.
struct WallPage: View {
    let shell: ShellModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    var body: some View {
        let _ = RenderProbe.hit("clips.wallPage")
        switch shell.clips {
        case .idle, .loading: PageWaits(title: "Reading the clips")
        case .failed(let failure): PageFailed(failure: failure) { Task { await shell.readPage() } }
        case .loaded(let clips):
            if clips.isEmpty, shell.unreadable.isEmpty {
                PageEmpty(title: "No clips yet", fact: "A clip comes from a stream that you watch, or from a link that you paste.", key: "Paste a link") { shell.work.asksForAddress = true }
            } else {
                filled(clips)
            }
        }
    }

    private var showsUnreadable: Bool { !shell.unreadable.isEmpty && shell.filter == .all && shell.query.isEmpty }

    private func filled(_ clips: [ClipCard]) -> some View {
        let width = size.width - ClipsMeasure.edge * 2, shown = shell.shownClips
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                PageTitle("Clips")
                Spacer(minLength: 0)
                UndoKey(shell: shell)
                FindField(shell: shell)
            }
            .padding(.top, 26)
            ReasonFilter(shell: shell, clips: clips).padding(.top, 22)
            if shown.isEmpty, !showsUnreadable {
                PageEmpty(title: "Nothing fits", fact: "None of the \(clips.count) clips has this reason and this word.", key: "Show all") {
                    shell.filter = .all
                    shell.query = ""
                }
            } else {
                ScrollViewReader { reader in
                    ScrollView(.vertical) {
                        VStack(alignment: .leading, spacing: 0) {
                            CardRows(shell: shell, cards: shown, width: width, size: ClipsMeasure.wallCard, setting: .wall)
                            if showsUnreadable { UnreadableClips(files: shell.unreadable).padding(.top, 34) }
                        }
                        .padding(.top, 32)
                        .padding(.bottom, 28)
                        .padding(.horizontal, ClipsMeasure.edge)
                    }
                    .padding(.horizontal, -ClipsMeasure.edge)
                    // Only a key moves the wall. A page that opens starts at its top, and a click is on a card that is seen already.
                    .onChange(of: shell.walked) { if let id = shell.chosen { withAnimation(moves.animation(ClipsMotion.release)) { reader.scrollTo(id) } } }
                }
            }
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }
}

/// Clips whose file is damaged or was written by a newer version. Nothing of them is lost, so each says why and shows its file.
struct UnreadableClips: View {
    let files: [ClipsToday.Unreadable]
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.unreadableClips")
        VStack(alignment: .leading, spacing: 12) {
            PartTitle(files.count == 1 ? "This clip cannot be read" : "These clips cannot be read", size: 16)
            ForEach(files, id: \.path) { file in
                let told = PlainWords(file.why, instead: "Its file is damaged, or a newer version wrote it.")
                HStack(spacing: 14) {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 18, weight: .semibold)).foregroundStyle(skin(.warning)).frame(width: 46, height: 46).background(skin(.window), in: RoundedRectangle(cornerRadius: 14, style: .continuous)).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        PathLabel(path: file.path, font: ClipsFont.name(14), showIcons: false, title: URL(fileURLWithPath: file.path).deletingLastPathComponent().lastPathComponent, color: skin(.text))
                        Text(verbatim: told.sentence).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(2)
                    }
                    Spacer(minLength: 8)
                    if let detail = told.detail { DetailKey(text: detail) }
                    Button("Show the file") { PathOpener.reveal(file.path) }.buttonStyle(.clipsKey())
                }
                .padding(12)
                .background(skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            }
        }
    }
}

/// The reasons that these clips have, each with its sign and how many.
private struct ReasonFilter: View {
    let shell: ShellModel
    let clips: [ClipCard]
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.reasonFilter")
        let counts = Dictionary(grouping: clips.compactMap(\.reason), by: { $0 }).mapValues(\.count), byHand = clips.count(where: \.isByHand)
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                chip(.all, "All", clips.count)
                // A choice that holds every clip chooses nothing, so it is not offered.
                ForEach(ClipsReason.allCases.filter { offers(.reason($0), counts[$0] ?? 0) }, id: \.self) { chip(.reason($0), $0.title, counts[$0] ?? 0) }
                if offers(.byHand, byHand) { chip(.byHand, "By hand", byHand) }
            }
            .padding(.vertical, 6)
        }
        .scrollIndicators(.never)
    }

    private func offers(_ filter: ShellModel.Filter, _ count: Int) -> Bool { count > 0 && count < clips.count || shell.filter == filter }

    private func chip(_ filter: ShellModel.Filter, _ title: String, _ count: Int) -> some View {
        let isOn = shell.filter == filter, reason: ClipsReason? = if case .reason(let own) = filter { own } else { nil }
        return Button { shell.filter = filter } label: {
            HStack(spacing: 7) {
                if let reason { Circle().fill(skin(reason, isOn ? .full : .sign)).overlay { if isOn { Circle().strokeBorder(skin(.ink), lineWidth: 2) } }.frame(width: 11, height: 11) }
                Text(verbatim: title)
                Text(verbatim: "\(count)").opacity(0.7).monospacedDigit()
            }
            .font(ClipsFont.name(13))
            .foregroundStyle(isOn ? (reason == nil ? skin(.mainKeyText) : skin(.ink)) : skin(.text))
            .padding(.horizontal, 12)
            .frame(height: 32)
            .background(isOn ? (reason.map { skin($0) } ?? skin(.mainKey)) : skin(.field), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityLabel("\(title), \(Plural.count(count, "clip"))")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct FindField: View {
    @Bindable var shell: ShellModel
    @Environment(\.clipsSkin) private var skin
    @FocusState private var isTyping: Bool
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("clips.findField")
        let isOpen = isTyping || !shell.query.isEmpty
        HStack(spacing: 9) {
            Image(systemName: "magnifyingglass").font(.system(size: 11.5, weight: .bold)).foregroundStyle(skin(.keyText)).accessibilityHidden(true)
            TextField("Find a clip", text: $shell.query, prompt: Text("Find a clip").font(.system(size: 13.5, weight: .heavy, design: .rounded)).foregroundColor(isOpen ? skin(.second) : skin(.keyText)))
                .textFieldStyle(.plain).font(ClipsFont.read(13.5)).foregroundStyle(skin(.keyText)).focused($isTyping)
                .onExitCommand {
                    shell.query = ""
                    isTyping = false
                }
        }
        .padding(.horizontal, 12)
        .frame(width: isOpen ? 200 : 114, height: 32)
        .background {
            ZStack {
                RoundedRectangle(cornerRadius: 11, style: .continuous).fill(skin(.keyEdge)).offset(y: 3)
                RoundedRectangle(cornerRadius: 11, style: .continuous).fill(skin(.key))
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { isTyping = true }
        .animation(GenMotion.animation(expanding: isOpen, reduceMotion: reduceMotion), value: isOpen)
        .onChange(of: shell.findRequests) { isTyping = true }
    }
}

extension ClipsReason {
    var title: String {
        switch self {
        case .laugh: "He laughs"
        case .shout: "He shouts"
        case .quiet: "He goes quiet"
        case .said: "He says it"
        case .chat: "Chat"
        case .viewers: "Viewers"
        case .game: "Game"
        case .sound: "Sound"
        case .other: "Another reason"
        }
    }
}
