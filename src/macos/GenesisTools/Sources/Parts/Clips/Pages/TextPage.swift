import SwiftUI

/// The words of a post, where it goes, when, and what each site asks. The clip stands beside it as it will look there.
struct TextPage: View {
    let shell: ShellModel
    let layout: ShellLayout
    let card: ClipCard
    let post: PublishModel
    @Environment(\.clipsSkin) private var skin
    /// The site whose buttons lie over the clip; nil shows the clip alone.
    @State private var shownOn: String?

    var body: some View {
        let _ = RenderProbe.hit("clips.textPage")
        let width = layout.middle(withList: false), room = width - ClipsMeasure.edge * 2 - 32, left = (room * 0.564).rounded()
        HStack(spacing: 0) {
            VStack(spacing: 0) {
                BackBar(shell: shell, title: "Text to post", words: "") {
                    Button { Task { await post.suggestAgain() } } label: { KeyLabel(title: post.suggesting != nil ? "Writing" : post.wasSuggested ? "Other titles" : "Suggest a title", symbol: "wand.and.stars") }
                        .buttonStyle(.clipsKey()).disabled(post.suggesting != nil || post.isSent)
                        .instantTooltip("Claude writes them, on your subscription")
                }
                HStack(alignment: .top, spacing: 32) {
                    ScrollView(.vertical) { TextColumn(shell: shell, post: post).padding(3).padding(.bottom, 26) }.scrollIndicators(.never).padding(-3).frame(width: left)
                    VStack(spacing: 0) {
                        // Before a post a dangerous word stands first. The quiet line about a song stands on the picture beside it.
                        if let danger = card.danger, danger.isRed {
                            DangerLine(danger: danger, play: { shell.player.seek($0); shell.player.play() }, take: { shell.wayOut($0, of: card.id, at: $1) }).padding(.bottom, 10)
                        }
                        ScrollView(.vertical) { SiteColumn(post: post, program: shell.program(of: card.id)).padding(.bottom, 16) }.scrollIndicators(.never)
                        SendBar(shell: shell, post: post, width: room - left)
                    }
                    .frame(width: room - left)
                }
                .padding(.top, 14)
                .padding(.horizontal, ClipsMeasure.edge)
            }
            .frame(width: width, height: layout.size.height)
            StagePane(shell: shell, clip: layout.clip, card: card) { _ in
                // Without a site there is nothing to choose, and one lonely word says nothing.
                if !post.active.isEmpty {
                    ViewThatFits(in: .horizontal) {
                        lies(over: "Just the clip", post.active.prefix(4).enumerated().map { .init($1.platform, $0 == 0 ? "On \(SiteSign.name($1.platform))" : SiteSign.name($1.platform)) })
                        lies(over: "Clip", post.active.prefix(3).map { .init($0.platform, SiteSign.name($0.platform)) })
                        lies(over: "Clip", post.active.prefix(2).map { .init($0.platform, SiteSign.name($0.platform)) })
                    }
                    .frame(maxWidth: .infinity)
                }
            } over: {
                if let shownOn { SiteOverlay(platform: shownOn, name: post.sites.first { $0.platform == shownOn }?.preview.value?.account?.handle ?? post.channelName, text: caption(shownOn)) }
            }
            .frame(width: layout.stage, height: layout.size.height)
        }
        .onChange(of: post.active.first?.platform, initial: true) { _, first in if shownOn == nil || !post.active.contains(where: { $0.platform == shownOn }) { shownOn = first } }
        .onDisappear { Task { await post.saveWords() } }
        // One sheet for both steps: a second one would not open while the first one closes.
        .sheet(isPresented: Binding(get: { post.signIn != nil || post.wantsAccount != nil }, set: { if !$0 { post.wantsAccount = nil; post.cancelSignIn() } })) {
            if let site = post.wantsAccount { NewAccountSheet(model: shell.work, post: post, site: site) } else { SignInSheet(publish: post) }
        }
    }

    private func lies(over nothing: String, _ sites: [ChoiceBar<String?>.Choice]) -> some View {
        ChoiceBar(name: "What lies over the clip", choices: [.init(nil, nothing)] + sites, chosen: shownOn) { shownOn = $0 }.fixedSize()
    }

    private func caption(_ platform: String) -> String { post.typed ?? post.sites.first { $0.platform == platform }?.preview.value?.caption ?? post.caption }
}

// MARK: - The words

private struct TextColumn: View {
    let shell: ShellModel
    @Bindable var post: PublishModel
    @Environment(\.clipsSkin) private var skin
    @FocusState private var typesTitle: Bool
    @FocusState private var typesText: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.textColumn")
        VStack(alignment: .leading, spacing: 0) {
            PartTitle("Title", size: 16).padding(.bottom, 10)
            VStack(alignment: .leading, spacing: 9) {
                TextField("Title", text: Binding(get: { post.postTitle }, set: { post.type(title: $0) }), prompt: Text("What happens?"), axis: .vertical)
                    .textFieldStyle(.plain).font(.system(size: 27, weight: .heavy, design: .rounded)).foregroundStyle(skin(.text)).lineLimit(1...3).focused($typesTitle)
                HStack {
                    ViewThatFits(in: .horizontal) {
                        Text("Shows on YouTube, and as the hook when you want").fixedSize()
                        Text("Shows on YouTube").fixedSize()
                    }
                    .font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                    Spacer(minLength: 8)
                    counter(post.postTitle.count, of: 100)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 15)
            .modifier(FieldFace(isTyping: typesTitle))
            .onTapGesture { typesTitle = true }
            if post.suggestions.count > 1 {
                FlowRow(gap: 8) {
                    ForEach(post.suggestions, id: \.self) { title in Chip(title, isOn: title == post.postTitle) { post.type(title: title) } }
                }
                .padding(.top, 12)
            }
            HStack(alignment: .firstTextBaseline) {
                PartTitle("Text", size: 16)
                Spacer(minLength: 8)
                if post.typed != nil {
                    Button { post.resetCaption() } label: { Text("Use the made text").font(ClipsFont.name(12.5)).foregroundStyle(skin(.second)) }
                        .buttonStyle(.genHoverPlain()).instantTooltip("The text and the tags that the app made, in the place of yours")
                }
            }
            .padding(.top, 24).padding(.bottom, 10)
            ZStack(alignment: .bottomTrailing) {
                TextEditor(text: Binding(get: { post.text }, set: { post.type(text: $0) }))
                    .font(ClipsFont.read(15)).lineSpacing(4).foregroundStyle(skin(.text)).scrollContentBackground(.hidden).focused($typesText)
                    .padding(.horizontal, 10).padding(.top, 12).padding(.bottom, 26)
                    .accessibilityLabel("Text")
                if post.text.isEmpty {
                    Text("What do you want to say about it?").font(ClipsFont.read(15)).foregroundStyle(skin(.third)).padding(.leading, 15).padding(.top, 12).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).allowsHitTesting(false).accessibilityHidden(true)
                } else {
                    Text(verbatim: Plural.count(post.text.count, "letter")).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)).padding(.trailing, 15).padding(.bottom, 11)
                }
            }
            .frame(height: 104)
            .modifier(FieldFace(isTyping: typesText))
            PartTitle("Tags", size: 16).padding(.top, 24).padding(.bottom, 10)
            TagRow(post: post)
            PartTitle("When", size: 16).padding(.top, 26).padding(.bottom, 10)
            WhenRow(shell: shell, post: post)
            PartTitle("Made by AI", size: 16).padding(.top, 26).padding(.bottom, 10)
            MadeByAI(post: post)
        }
        .disabled(post.isSent)
    }

    private func counter(_ used: Int, of limit: Int) -> some View {
        Text(verbatim: "\(used) of \(limit)").font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(used > limit ? skin(.warning) : skin(.second)).fixedSize()
    }
}

/// A field that a person writes in: quiet, and a ring while he types.
struct FieldFace: ViewModifier {
    var isTyping = false
    @Environment(\.clipsSkin) private var skin

    func body(content: Content) -> some View {
        content
            .background(skin(.field), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(skin(.text), lineWidth: isTyping ? 3 : 0))
            .contentShape(Rectangle())
    }
}

/// A choice in words, dark on light when it holds.
struct Chip: View {
    let title: String
    var symbol: String?
    var isOn = false
    var tint: Color?
    let act: () -> Void
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    init(_ title: String, symbol: String? = nil, isOn: Bool = false, tint: Color? = nil, act: @escaping () -> Void) {
        self.title = title
        self.symbol = symbol
        self.isOn = isOn
        self.tint = tint
        self.act = act
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.chip")
        // lint-rules-ignore: short list (at most 30 tags, 4 titles)
        Button(action: act) {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol).font(.system(size: 10.5, weight: .bold)) }
                Text(verbatim: title).lineLimit(1)
            }
            .font(ClipsFont.name(13))
            .foregroundStyle(tint != nil ? skin(.ink) : isOn ? skin(.mainKeyText) : skin(.text))
            .padding(.horizontal, 12)
            .frame(height: 32)
            .background(tint ?? (isOn ? skin(.mainKey) : skin(.field)), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(skin(.text).opacity(isPointed && !isOn ? 0.07 : 0)).allowsHitTesting(false))
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { isPointed = $0 }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct TagRow: View {
    let post: PublishModel
    @Environment(\.clipsSkin) private var skin
    @State private var typed = ""
    @State private var isAdding = false
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.tagRow")
        FlowRow(gap: 8) {
            ForEach(Array(post.tags.enumerated()), id: \.element) { index, tag in
                // The colours only part the tags from each other; they stand in the order of the reasons.
                Chip("#\(tag)", tint: skin([ClipsReason.laugh, .game, .sound, .viewers, .chat][index % 5])) { post.remove(tag: tag) }
                    .instantTooltip("Click takes it away").accessibilityLabel("Tag \(tag), takes it away")
            }
            if isAdding {
                TextField("Tag", text: $typed).textFieldStyle(.plain).font(ClipsFont.name(13)).focused($isTyping).frame(width: 110, height: 32).padding(.horizontal, 12)
                    .background(skin(.field), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .onSubmit {
                        post.add(tag: typed)
                        typed = ""
                    }
                    .onExitCommand { isAdding = false }
                    .onChange(of: isTyping) { _, typing in
                        guard !typing else { return }
                        post.add(tag: typed)
                        typed = ""
                        isAdding = false
                    }
            } else {
                Chip("Tag", symbol: "plus") {
                    isAdding = true
                    isTyping = true
                }
                .opacity(0.8).accessibilityLabel("Add a tag")
            }
        }
    }
}

private struct WhenRow: View {
    let shell: ShellModel
    let post: PublishModel
    @Environment(\.clipsSkin) private var skin
    @State private var picks = false
    @State private var picked = Date.now
    @State private var now = Date.now

    var body: some View {
        let _ = RenderProbe.hit("clips.whenRow")
        let times = PublishModel.times(now: now, wished: shell.wishedTime), isOwn = post.time.map { time in !times.contains(time) } ?? false
        VStack(alignment: .leading, spacing: 14) {
            FlowRow(gap: 8) {
                Chip("Now", isOn: post.time == nil) { post.set(time: nil) }
                ForEach(times, id: \.self) { time in Chip(PublishModel.words(of: time), isOn: post.time == time) { post.set(time: time) } }
                Chip(isOwn ? post.time.map { PublishModel.words(of: $0) } ?? "" : "Another time", isOn: isOwn) {
                    picked = post.time ?? Date.now.addingTimeInterval(3600)
                    picks = true
                }
                .popover(isPresented: $picks, arrowEdge: .bottom) {
                    VStack(alignment: .trailing, spacing: 14) {
                        DatePicker("When", selection: $picked, in: Date.now.addingTimeInterval(180)..., displayedComponents: [.date, .hourAndMinute]).datePickerStyle(.graphical).labelsHidden()
                        Button("Take this time") {
                            post.set(time: picked)
                            picks = false
                        }
                        .buttonStyle(.clipsKey(.main))
                    }
                    .padding(16)
                }
            }
            ForEach(post.keepers, id: \.symbol) { keeper in
                HStack(spacing: 9) {
                    Image(systemName: keeper.symbol).font(.system(size: 12)).foregroundStyle(skin(.text)).frame(width: 17)
                    Text(verbatim: keeper.words).font(ClipsFont.read(13)).foregroundStyle(skin(.second))
                }
                .accessibilityElement(children: .combine)
            }
        }
        .task {
            // A time that has gone by is never offered.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                now = .now
                post.keepAhead()
            }
        }
    }
}

private struct MadeByAI: View {
    let post: PublishModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.madeByAI")
        let known = post.active.lazy.compactMap(\.preview.value).compactMap(\.madeByAi).first
        // A site asks this by law, so an answer that nobody gave is never shown as "No".
        let answer = post.ai?.made ?? known?.made, made = answer == true, reason = post.ai?.reason ?? known?.reason
        HStack(spacing: 14) {
            if answer == nil {
                // A switch that stands off could only say "Yes" first, so without an answer both are asked for.
                Button("Yes") { post.set(madeByAi: true, reason: reason) }.buttonStyle(.clipsKey()).fixedSize().accessibilityLabel("Made by AI: yes")
                Button("No") { post.set(madeByAi: false, reason: nil) }.buttonStyle(.clipsKey()).fixedSize().accessibilityLabel("Made by AI: no")
            } else {
                Toggle("Made by AI", isOn: Binding(get: { made }, set: { post.set(madeByAi: $0, reason: $0 ? reason : nil) })).toggleStyle(ClipsSwitch()).labelsHidden()
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(answer == nil ? "Not known yet" : made ? "Yes" : "No").font(ClipsFont.name(14)).foregroundStyle(skin(.text))
                if made {
                    TextField("What did it make?", text: Binding(get: { reason ?? "" }, set: { post.set(madeByAi: true, reason: $0) })).textFieldStyle(.plain).font(ClipsFont.read(12.5)).foregroundStyle(skin(.text))
                } else {
                    Text(verbatim: reason ?? (answer == nil ? "Did AI make the picture or the voice?" : "The app found nothing in it that AI made.")).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(2)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 15)
        .frame(minHeight: 62)
        .modifier(FieldFace())
    }
}

/// The switch of the window: green is on, and its knob goes the whole way.
struct ClipsSwitch: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @Environment(\.clipsSkin) private var skin
        @ClipsMoves private var moves

        var body: some View {
            Button { configuration.isOn.toggle() } label: {
                Capsule().fill(configuration.isOn ? skin(.sound) : skin(.third)).frame(width: 42, height: 25)
                    .overlay(alignment: configuration.isOn ? .trailing : .leading) { Circle().fill(.white).frame(width: 19, height: 19).padding(3) }
                    .contentShape(Rectangle().inset(by: -4))
                    .animation(moves.animation(ClipsMotion.release), value: configuration.isOn)
            }
            .buttonStyle(.plain)
            .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
        }
    }
}

// MARK: - The sites
