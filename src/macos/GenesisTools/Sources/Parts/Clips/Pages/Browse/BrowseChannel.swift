import SwiftUI

/// One channel with its two sides: the clips of viewers as a wall, and the streams as evenings.
struct BrowseChannel: View {
    @Bindable var model: BrowseModel
    let width: CGFloat
    /// A streamer's page has his head already; then only the switch of the two sides stays.
    var showsHead = true
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseChannel")
        VStack(alignment: .leading, spacing: 12) {
            if showsHead { head } else { sides.padding(.horizontal, ClipsMeasure.edge) }
            filters
            switch model.side {
            case .clips: BrowseWall(model: model, width: width)
            case .streams: BrowseStreams(model: model)
            }
        }
        .padding(.top, 18)
    }

    private var head: some View {
        HStack(spacing: 12) {
            BrowsePicture(address: model.head?.picture, symbol: "person.fill").frame(width: 46, height: 46).clipShape(Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: model.head?.name ?? model.open?.channel ?? "").font(ClipsFont.part(19)).foregroundStyle(skin(.text)).lineLimit(1)
                Text(verbatim: model.head.map(BrowseWords.head) ?? model.open?.site.title ?? "").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1)
            }
            Spacer(minLength: 8)
            sides
        }
        .padding(.horizontal, ClipsMeasure.edge)
    }

    private var sides: some View {
        ChoiceBar(name: "Side", choices: BrowseModel.Side.allCases.map { .init($0, $0.rawValue) }, chosen: model.side) { model.side = $0 }
    }

    private var filters: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { choices; Spacer(minLength: 4); searchField; watch }
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 10) { choices; Spacer(minLength: 0) }
                HStack(spacing: 10) { searchField; Spacer(minLength: 4); watch }
            }
        }
        .padding(.horizontal, ClipsMeasure.edge)
    }

    @ViewBuilder private var choices: some View {
        if model.side == .clips {
            BrowseFilter(name: "Time", choices: [("day", "Day"), ("week", "Week"), ("month", "Month"), ("all", "All")], chosen: model.range) { model.range = $0 }
            BrowseFilter(name: "Order", choices: [("views", "Most watched"), ("newest", "Newest")], chosen: model.sort) { model.sort = $0 }
            MenuButton(style: .clipsKey(), items: { BrowseModel.Length.allCases.map { length in .action(length.rawValue, checked: model.length == length) { model.length = length } } }) {
                KeyLabel(title: model.length.rawValue, symbol: "chevron.down")
            }
            .fixedSize()
            .accessibilityLabel("Length: \(model.length.rawValue)")
        }
    }

    private var searchField: some View {
        HStack(spacing: 7) {
            Image(systemName: "line.3.horizontal.decrease").font(.system(size: 11, weight: .bold)).foregroundStyle(skin(.second)).accessibilityHidden(true)
            TextField("Find in the titles", text: $model.search).textFieldStyle(.plain).font(ClipsFont.read(13)).foregroundStyle(skin(.text))
        }
        .padding(.horizontal, 10)
        .frame(width: 180, height: 30)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    /// His own page asks above what happens when a stream ends, which is the same.
    @ViewBuilder private var watch: some View {
        if showsHead { Button("Watch this streamer") { Task { await model.watch() } }.buttonStyle(.clipsKey()) }
    }
}

/// A filter is quieter than the clips and than the side that is shown: a soft fill marks what holds.
private struct BrowseFilter: View {
    let name: String
    let choices: [(value: String, title: String)]
    let chosen: String
    let choose: (String) -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseFilter")
        HStack(spacing: 2) {
            ForEach(choices, id: \.value) { choice in
                let isOn = choice.value == chosen
                Button { choose(choice.value) } label: {
                    Text(verbatim: choice.title)
                        .font(.system(size: 12.5, weight: isOn ? .bold : .medium, design: .rounded))
                        .foregroundStyle(skin(isOn ? .text : .second))
                        .fixedSize()
                        .padding(.horizontal, 10)
                        .frame(height: 26)
                        .background(isOn ? skin(.chosenRow) : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .padding(2)
        .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(skin(.hairline)) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(name)
    }
}

/// The clips of viewers, newest or most watched first, a page at a time.
struct BrowseWall: View {
    let model: BrowseModel
    let width: CGFloat
    static let least: CGFloat = 210
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseWall")
        switch model.clips {
        case .idle, .loading: PageWaits(title: "Reading the clips of viewers")
        case .failed(let failure): PageFailed(failure: failure) { Task { await model.readClips() } }
        case .loaded(let all):
            if all.isEmpty {
                PageEmpty(title: "No clips in this time", fact: model.range == "all" ? "Nobody has made a clip of this channel." : "Choose a longer time.", mood: .looks)
            } else {
                wall
            }
        }
    }

    private var wall: some View {
        let room = width - ClipsMeasure.edge * 2, gap = ClipsMeasure.tileGap
        let columns = max(1, Int((room + gap) / (Self.least + gap)))
        let tile = (room - gap * CGFloat(columns - 1)) / CGFloat(columns)
        return ScrollViewReader { reader in
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 12) {
                    if let partial = model.partial { Text("Only the newest of the \(partial) most watched clips are shown.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)) }
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(tile), spacing: gap, alignment: .top), count: columns), alignment: .leading, spacing: gap + 4) {
                        ForEach(model.shownClips) { clip in BrowseTile(model: model, clip: clip, width: tile) }
                    }
                    if model.shownClips.isEmpty { Text("No clip of this page fits the length and the words.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)) }
                    if model.next != nil {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Reading more").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                        }
                        // It comes into sight at the end of the wall, and then the next page is read.
                        .id("more-\(model.clips.value?.count ?? 0)")
                        .onAppear { Task { await model.readMore() } }
                    }
                }
                .padding(.horizontal, ClipsMeasure.edge)
                .padding(.vertical, 8)
            }
            .onChange(of: model.walked) { if let focus = model.choice.focus { reader.scrollTo(focus) } }
        }
        .onChange(of: columns, initial: true) { model.columns = columns }
    }
}
