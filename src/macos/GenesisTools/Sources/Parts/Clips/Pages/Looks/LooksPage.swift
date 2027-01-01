import SwiftUI

/// All that changes how a clip looks and sounds. A person chooses with his eyes: each tile is a picture of his own clip.
struct LooksPage: View {
    let shell: ShellModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    private var model: LooksModel { shell.looks }
    private struct Seen: Equatable { let effect: String?; let clip: String? }

    var body: some View {
        let _ = RenderProbe.hit("clips.looksPage")
        let width = size.width - ClipsMeasure.edge * 2
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                PageTitle("Looks").fixedSize()
                Spacer(minLength: 0)
                if let slug = model.learned.streamer, shell.can(ClipsAPI.Learned.name) { LearnedKey(model: model.learned, name: shell.streamers.first { $0.slug == slug }?.name ?? shell.work.streamerName(slug)) }
                ChoiceBar(name: "Kind of look", choices: LooksModel.Tab.allCases.map { .init($0, $0.rawValue) }, chosen: model.tab) { tab in
                    model.tab = tab
                    model.group = nil
                    model.chooseFirst()
                }
            }
            .padding(.top, 26)
            switch model.tab {
            case .captions: CaptionsTab(shell: shell, model: model.start, width: width)
            case .layouts: LayoutsTab(shell: shell, model: model.start, size: CGSize(width: width, height: size.height))
            case .effects, .sounds:
                switch model.effects.rows {
                case .idle, .loading: PageWaits(title: "Reading the effects")
                case .failed(let failure): PageFailed(failure: failure) { Task { await model.read() } }
                case .loaded: effects(width)
                }
            }
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .task { await model.read() }
        .task(id: shell.looked?.streamer) { await model.learned.read(shell.looked?.streamer) }
        .task(id: shell.looked?.id) {
            async let explained: Void = model.explain(shell.looked?.id)
            async let started: Void = model.start.read(shell.looked?.id)
            _ = await (explained, started)
        }
        .onChange(of: Seen(effect: model.tab == .effects ? model.chosen : nil, clip: shell.onStage?.id), initial: true) { _, now in
            // The movie stops for the picture, and a press on the stage plays it again.
            if now.effect != nil, model.effect.map(EffectSeen.isSeen) == true { shell.player.pause() }
            model.seen.look(at: now.effect == nil ? nil : model.effect, on: shell.onStage)
        }
    }

    private func effects(_ width: CGFloat) -> some View {
        let columns = max(3, Int((width + 12) / 170)), tile = CGSize(width: ((width - 12 * CGFloat(columns - 1)) / CGFloat(columns)).rounded(.down), height: 100)
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        if model.tab == .effects {
                            chip(nil, "All")
                            ForEach([("words", "Words"), ("picture", "Picture"), ("chat", "Chat"), ("two-streams", "Two streams"), ("guards", "Checks")].filter { group in model.rows.contains { $0.group == group.0 } }, id: \.0) { chip($0.0, $0.1) }
                        } else {
                            Text("What a clip can do with its sound").font(ClipsFont.read(14)).foregroundStyle(skin(.second)).frame(height: 32)
                        }
                    }
                    .scrollOverflowContent()
                }
                .scrollIndicators(.never)
                .scrollOverflowHints(.horizontal)
                let rows = model.tab == .sounds ? model.shown : model.rows, on = rows.count(where: \.on)
                Text(verbatim: "\(on) of \(rows.count) on").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize().instantTooltip("So many may come into a new clip by themselves")
            }
            .padding(.top, 20)
            ScrollViewReader { reader in
                ScrollView(.vertical) {
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(tile.width), spacing: 12), count: columns), alignment: .leading, spacing: 14) {
                        // The tiles go round his clips, so that the page is as mixed as his nights. The chosen one shows the clip on the stage.
                        // Eight clips are mixed enough, and each one is drawn once for it.
                        let clips = Array(shell.order.prefix(8))
                        ForEach(Array(model.shown.enumerated()), id: \.element.id) { index, effect in
                            EffectTile(shell: shell, model: model, effect: effect, card: effect.id == model.chosen || clips.isEmpty ? shell.sample : clips[(index * 3) % clips.count], size: tile)
                        }
                    }
                    .padding(.vertical, 8)
                    .padding(.horizontal, ClipsMeasure.edge)
                }
                .onChange(of: model.walked) { if let chosen = model.chosen { reader.scrollTo(chosen, anchor: .center) } }
            }
            .onChange(of: columns, initial: true) { model.columns = columns }
            .padding(.horizontal, -ClipsMeasure.edge)
            .padding(.top, 8)
            if let effect = model.effect { EffectPanel(shell: shell, model: model, effect: effect, width: width).padding(.top, 14).padding(.bottom, 26) }
        }
    }

    private func chip(_ group: String?, _ title: String) -> some View {
        let isOn = model.group == group
        return Button {
            model.group = group
            model.chooseFirst()
        } label: {
            HStack(spacing: 7) {
                if let group { Circle().fill(skin(ClipsReason.of(effectGroup: group), .sign)).frame(width: 11, height: 11) }
                Text(verbatim: title)
            }
            .font(ClipsFont.name(13)).lineLimit(1).fixedSize().foregroundStyle(isOn ? skin(.mainKeyText) : skin(.text)).padding(.horizontal, 12).frame(height: 32)
            .background(isOn ? skin(.mainKey) : skin(.field), in: RoundedRectangle(cornerRadius: 11, style: .continuous)).contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct EffectTile: View {
    let shell: ShellModel
    let model: LooksModel
    let effect: ClipsEffect
    let card: ClipCard?
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.effectTile")
        let isChosen = model.chosen == effect.id
        // lint-rules-ignore: short list (at most 58 effects in a lazy grid, about 16 on screen)
        Button { model.choose(effect.id) } label: {
            VStack(alignment: .leading, spacing: 8) {
                EffectPicture(effect: effect, card: card, bare: card.flatMap { model.bare.pictures[$0.id] }, size: size, phrase: model.start.styles.answer?.phrase)
                    .overlay { if isChosen { RoundedRectangle(cornerRadius: 25, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                    .scaleEffect(isPointed && moves.isFull ? 1.04 : 1)
                HStack(spacing: 6) {
                    Circle().fill(skin(ClipsReason.of(effectGroup: effect.group), .sign)).frame(width: 8, height: 8)
                    Text(verbatim: effect.title).font(ClipsFont.name(12.5)).foregroundStyle(effect.on ? skin(.text) : skin(.second)).lineLimit(1).minimumScaleFactor(0.8)
                }
                .frame(width: size.width, alignment: .leading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .task(id: card?.id) { if let card, EffectPicture.needsClip(effect, card) { model.bare.ask(card.id) } }
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .contextMenu { ForEach(effect.choices, id: \.self) { comes in Toggle(comes.title.capitalized, isOn: .init(get: { effect.when == comes }, set: { _ in model.effects.set(effect.id, comes: comes) })) } }
        .accessibilityLabel("\(effect.title), \(effect.when.title.lowercased())")
        .accessibilityHint(effect.about)
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}

/// The chosen effect in the colour of its kind: what it does, when it comes, and its two or three main controls.
private struct EffectPanel: View {
    let shell: ShellModel
    let model: LooksModel
    let effect: ClipsEffect
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.effectPanel")
        // A choice without options here has them only in a clip, so it is made there.
        let controls = (model.defaults.value?.params ?? []).filter { $0.kind == .number || $0.kind == .toggle || $0.kind == .choice && !($0.options ?? []).isEmpty }
        let main = (controls.filter { $0.main == true } + controls.filter { $0.main != true }).prefix(2)
        HStack(alignment: .top, spacing: 36) {
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: effect.title).font(.system(size: 22, weight: .black, design: .rounded)).lineLimit(1).minimumScaleFactor(0.8)
                Text(verbatim: effect.about).font(ClipsFont.read(13.5)).lineSpacing(3).lineLimit(2).minimumScaleFactor(0.8).padding(.top, 7)
                Text(verbatim: model.seen.fit.map(EffectSeen.says) ?? " ").font(ClipsFont.name(12.5)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.85).padding(.top, 6)
                Spacer(minLength: 8)
                PanelChoice(name: "When it comes", choices: effect.choices.map { ($0.rawValue, $0.title) }, chosen: effect.when.rawValue) { chosen in ClipsEffect.Comes(rawValue: chosen).map { model.effects.set(effect.id, comes: $0) } }.frame(maxWidth: effect.choices.count > 2 ? 330 : 260)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !main.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(main) { param in PanelControl(param: param, value: model.value(param)) { model.set(param, to: $0) } }
                }
                .frame(width: width * 0.36)
            }
        }
        .foregroundStyle(skin(.ink))
        .padding(.horizontal, 24)
        .padding(.vertical, 20)
        .frame(width: width, height: 172, alignment: .topLeading)
        .background(skin(ClipsReason.of(effectGroup: effect.group)), in: RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(effect.title)
    }
}

/// One control on a colour panel: thick, black, and easy to hit.
struct PanelControl: View {
    let param: ClipsParam
    let value: ClipsValue?
    let set: (ClipsValue) -> Void

    var body: some View {
        let _ = RenderProbe.hit("clips.panelControl")
        switch param.kind {
        case .number:
            let low = param.min ?? 0, high = max(low + 0.001, param.max ?? 1), now = value?.number ?? param.default?.number
            FatSlider(name: param.label, share: now.map { ($0 - low) / (high - low) }, words: now.map { Self.words($0, param.unit) } ?? "Auto") { share in
                let step = param.step ?? (high - low) / 100
                set(.number(min(high, max(low, ((low + share * (high - low)) / step).rounded() * step))))
            }
        case .choice:
            VStack(alignment: .leading, spacing: 6) {
                let options = param.options ?? [], chosen = value?.text ?? param.default?.text
                Text(verbatim: param.label).font(ClipsFont.name(13.5))
                // Three long words beside each other were cut to "Below the c…".
                if options.count <= 3, options.map(\.title.count).reduce(0, +) <= 26 {
                    PanelChoice(name: param.label, choices: options.map { ($0.id, $0.title) }, chosen: chosen) { set(.text($0)) }
                } else {
                    MenuButton(style: .clipsKey(.paper), items: { options.map { option in MenuButtonItem.action(option.title, checked: option.id == chosen) { set(.text(option.id)) } } }) {
                        KeyLabel(title: options.first { $0.id == chosen }?.title ?? "Auto", symbol: "chevron.down")
                    }
                    .accessibilityLabel(param.label)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .color:
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: param.label).font(ClipsFont.name(13.5)).lineLimit(1)
                PanelColors(name: param.label, chosen: value?.text ?? param.default?.text) { set(.text($0)) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .toggle:
            HStack {
                Text(verbatim: param.label).font(ClipsFont.name(13.5))
                Spacer()
                PanelChoice(name: param.label, choices: [("no", "No"), ("yes", "Yes")], chosen: (value?.flag ?? param.default?.flag) == true ? "yes" : "no") { set(.flag($0 == "yes")) }.frame(width: 120)
            }
        default: EmptyView()
        }
    }

    static func words(_ value: Double, _ unit: String?) -> String {
        switch unit {
        case "percent": "\(Int((value * 100).rounded()))%"
        case "seconds": "\(value.formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US")))) s"
        case "times": "\(value.formatted(.number.precision(.fractionLength(0...2)).locale(Locale(identifier: "en_US"))))×"
        default: value.formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US")))
        }
    }
}

/// Five colours that read on any stream, and the one that holds when it is another.
private struct PanelColors: View {
    static let usual = ["#FFC93C", "#FFFFFF", "#57C0FF", "#4FD394", "#FF86BB"]
    private static let names = ["#FFC93C": "Yellow", "#FFFFFF": "White", "#57C0FF": "Blue", "#4FD394": "Green", "#FF86BB": "Pink"]

    let name: String
    let chosen: String?
    let choose: (String) -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.panelColors")
        let now = chosen?.uppercased(), own = now.flatMap { Self.usual.contains($0) ? nil : $0 }
        HStack(spacing: 9) {
            ForEach([own].compactMap { $0 } + Self.usual, id: \.self) { color in
                // lint-rules-ignore: short list (five colours and his own)
                Button { choose(color) } label: {
                    Circle().fill(HexColor.color(color)).overlay(Circle().strokeBorder(.black.opacity(0.35), lineWidth: 1)).frame(width: 28, height: 28)
                        .overlay { if color == now { Circle().inset(by: -4).strokeBorder(skin(.ink), lineWidth: 3) } }
                        .contentShape(Circle().inset(by: -4))
                }
                .buttonStyle(CardPress())
                .accessibilityLabel(Self.names[color] ?? color)
                .accessibilityAddTraits(color == now ? .isSelected : [])
            }
        }
        .padding(.leading, 4)
        .frame(height: 34)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(name)
    }
}

struct FatSlider: View {
    let name: String
    /// nil: the app decides, so there is no knob at a value that nobody chose.
    let share: Double?
    let words: String
    let set: (Double) -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.fatSlider")
        let isSet = share != nil, share = min(1, max(0, share ?? 0.5))
        VStack(spacing: 8) {
            HStack {
                Text(verbatim: name)
                Spacer()
                Text(verbatim: words).monospacedDigit()
            }
            .font(ClipsFont.name(13.5)).lineLimit(1)
            GeometryReader { place in
                let width = place.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(.black.opacity(0.18)).frame(height: 12)
                    if isSet { Capsule().fill(skin(.ink)).frame(width: max(12, width * share), height: 12) }
                    Circle().fill(.white).opacity(isSet ? 1 : 0.45).frame(width: 24, height: 24).shadow(color: .black.opacity(isSet ? 0.35 : 0), radius: 2, y: 2).offset(x: min(width - 24, max(0, width * share - 12)))
                }
                .frame(height: 24)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { StepPace.step("clips.slider.drag"); set($0.location.x / max(1, width)) }.onEnded { _ in StepPace.end("clips.slider.drag") })
            }
            .frame(height: 24)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue(words)
        .accessibilityAdjustableAction { set(share + ($0 == .increment ? 0.05 : -0.05)) }
    }
}

/// A choice on a colour panel: the chosen one is black.
struct PanelChoice: View {
    let name: String
    let choices: [(id: String, title: String)]
    let chosen: String?
    let choose: (String) -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.panelChoice")
        HStack(spacing: 0) {
            ForEach(choices, id: \.id) { choice in
                let isOn = choice.id == chosen
                Button { choose(choice.id) } label: {
                    Text(verbatim: choice.title).font(ClipsFont.name(13)).lineLimit(1).minimumScaleFactor(0.8).foregroundStyle(isOn ? .white : skin(.ink)).padding(.horizontal, 3).frame(maxWidth: .infinity).frame(height: 28)
                        .background(isOn ? skin(.ink) : .clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous)).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .padding(3)
        .background(.black.opacity(0.18), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(name)
    }
}
