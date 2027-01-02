import SwiftUI

/// The first page: what holds for the whole clip, what waits for a person, and what stands in the picture now.
struct WholeClipPage: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.wholeClipPage")
        ToolPage(.clip, says: model.playsWords) {
            if model.shape != nil {
                LayoutChoices(model: model, showsAll: true)
            } else if let look = model.look {
                LayoutsOfClip(model: model, look: look)
            }
        } chosen: {
            if let question = model.wordsQuestion, question.clip == model.clipID { ToolSection { WordsBanner(question: question) { model.confirmTranscription() } } }
            AudienceSection(model: model)
            if let look = model.look { WholeLook(model: model, look: look) }
            Warnings(model: model)
            Ideas(model: model)
            InThePicture(model: model)
            if model.shape == nil, let detail = model.clip.value { ToolSection("The post") { TitlePart(model: model, detail: detail) } }
            if let told = model.clip.value?.told { ToolSection("Why this moment") { StoryPart(model: model, told: told) } }
        }
        .keys { Button("All tools") { model.tool = nil }.buttonStyle(.clipsKey(.paper)).instantTooltip("Every tool, with what the clip has of it") }
    }
}

/// The clip in each layout, small. One click gives it to the whole clip; the tool of the layout does it scene by scene.
private struct LayoutsOfClip: View {
    let model: ClipsWindowModel
    let look: ClipsLook

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutsOfClip")
        ToolTiles(tiles, chosen: chosen, columns: 3, height: 142, title: { model.title(of: $0) }, pick: choose) { option in
            LayoutTile(option: option, picture: model.edit.tiles[shown(option)], note: option.blocked ?? model.edit.tileNotes[shown(option)], isScanned: isScanned)
        }
        .clockTask({ Rest(second: model.player.isPlaying ? -1 : (model.tileSecond * 5).rounded() / 5, isPlaying: model.player.isPlaying, look: look) }) {
            // The small pictures show the moment that the large one shows, so they follow it where it rests.
            guard !model.player.isPlaying else { return }
            if model.edit.tiles.isEmpty { await model.pictures(andLayouts: false, within: .seconds(3)) } else { try? await Task.sleep(for: .milliseconds(400)) }
            if !Task.isCancelled { model.edit.askForTiles(look, at: model.tileSecond) }
        }
    }

    private struct Rest: Equatable { let second: Double; let isPlaying: Bool; let look: ClipsLook }
    /// The face on top moves or stands still. That is a switch and no picture of its own.
    private var tiles: [ClipsLook.Option] { look.layout.options.filter { $0.id != "moving" } }
    /// Before somebody looked for his face the clip is the stream as it is, and no layout has a picture.
    private var isScanned: Bool { model.clip.value?.facts.scanned ?? true }
    private var chosen: String? { !isScanned ? nil : look.layout.value == "moving" ? "steady" : look.layout.value }
    private func shown(_ option: ClipsLook.Option) -> String { chosen == option.id ? look.layout.value ?? option.id : option.id }

    private func choose(_ option: ClipsLook.Option) {
        if option.blocked != nil {
            // Nobody found his camera, and he can show it: the frame on the stream is the answer.
            if !model.scenes.contains(where: { $0.box("camera") != nil }) { model.pointAtWebcam() } else if let why = option.blocked { model.notice = .init(text: why) }
        } else if chosen == option.id {
            model.tool = .layout
        } else {
            model.set(.layout, to: option.id)
        }
    }
}

private struct LayoutTile: View {
    let option: ClipsLook.Option
    let picture: CGImage?
    let note: String?
    let isScanned: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutTile")
        ZStack(alignment: .bottom) {
            Color.black
            if let picture { Color.clear.overlay { Image(decorative: picture, scale: 1).resizable().aspectRatio(contentMode: .fit) } } else if isScanned { Snip(size: 20, mood: .works).padding(.bottom, 60) } else {
                Text("Shows when his face is found").font(ClipsFont.label(11)).foregroundStyle(.white.opacity(0.8)).multilineTextAlignment(.center).padding(8).frame(maxHeight: .infinity)
            }
            if let note {
                Text(verbatim: note).font(ClipsFont.label(10.5)).foregroundStyle(.white).multilineTextAlignment(.center).padding(.horizontal, 6).padding(.vertical, 5)
                    .frame(maxWidth: .infinity).background(.black.opacity(0.72))
            }
        }
        .opacity(option.blocked == nil ? 1 : 0.55)
    }
}

private struct WholeLook: View {
    let model: ClipsWindowModel
    let look: ClipsLook

    var body: some View {
        let _ = RenderProbe.hit("clips.wholeLook")
        ToolSection("The whole clip") {
            ToolLine("Captions") {
                MenuButton(style: .clipsKey(.quiet), items: styles) { KeyLabel(title: styleName, symbol: "chevron.down") }.disabled(isOff)
                Toggle("Captions", isOn: .init(get: { !isOff }, set: { model.turnCaptions(on: $0) })).toggleStyle(ClipsSwitch()).labelsHidden().disabled(model.wordsQuestion != nil)
            }
            amount(.zooms, "Zooms")
            amount(.chat, "Chat")
            ToolLine("Effects") { choice(.mode) }.instantTooltip("How many effects the app puts in by itself")
            if model.shape == nil {
                ToolLine("New clips") {
                    MenuButton(style: .clipsKey(.quiet), items: starts) { KeyLabel(title: "Start like this one", symbol: "chevron.down") }
                }
            }
        }
    }

    private var isOff: Bool { look.captions.value == "off" }
    private var styleName: String { model.captionStyleTitle ?? look.captions.title }

    private func styles() -> [MenuButtonItem] {
        model.captionLooks.map { style in .action(style.title, checked: style.id == look.captions.value) { model.set(.captions, to: style.id) } } + [.divider, .action("Every style…") { model.tool = .captions }]
    }

    private func starts() -> [MenuButtonItem] {
        let own: [MenuButtonItem] = model.clip.value?.clip.streamer.map { streamer in [.action("Every clip of \(model.streamerName(streamer))") { model.keepLook(for: .streamer) }] } ?? []
        return own + [.action("Every clip") { model.keepLook(for: .all) }]
    }

    @ViewBuilder private func amount(_ part: ClipsLook.Part, _ title: String) -> some View {
        let others = look[part].options.filter { $0.id != "none" }
        // Two of three choices that cannot be had are a sentence, and no switch.
        if let why = others.first?.blocked, others.allSatisfy({ $0.blocked != nil }) {
            ToolLine(title) { Text(verbatim: why).font(ClipsFont.read(12.5)).foregroundStyle(.secondary).lineLimit(2).multilineTextAlignment(.trailing) }
        } else {
            ToolLine(title) { choice(part) }
        }
    }

    private func choice(_ part: ClipsLook.Part) -> some View {
        GenSegmentedTabs(part.title, items: look[part].options.map { .init($0.id, $0.title, isEnabled: $0.blocked == nil) },
                         selection: Binding(get: { look[part].value ?? "" }, set: { model.set(part, to: $0) }), identifier: "clips.whole.\(part.rawValue)")
    }
}

/// What the app would look at before the post, each with a way to the place.
private struct Warnings: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.warnings")
        if model.toLookAt > 0 {
            ToolSection("Look at \(model.toLookAt == 1 ? "this" : "these \(model.toLookAt)")") {
                ForEach(model.lost) { loss in
                    HStack(spacing: 9) {
                        Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 13)).foregroundStyle(.red).accessibilityHidden(true)
                        Text(verbatim: "\(loss.name) is gone").font(ClipsFont.strong(13)).lineLimit(2).instantTooltip("Its file was moved or deleted, so nothing of it is seen in the clip.")
                        Spacer(minLength: 4)
                        Button("Show") { model.choose(loss.ref) }.buttonStyle(.clipsKey()).instantTooltip("Opens it in the tool Picture")
                    }
                    .frame(minHeight: 36)
                }
                // lint-rules-ignore: short list (at most one row for each of the eight warnings)
                ForEach(model.warned) { warning in
                    HStack(spacing: 9) {
                        Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 13)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
                        Text(verbatim: model.title(ofEffect: warning.effect)).font(ClipsFont.strong(13)).lineLimit(2).instantTooltip(warning.reason)
                        Spacer(minLength: 4)
                        Button(ClipsTime.clock(warning.atSec)) { model.show(warning.seenAtSec ?? warning.atSec) }.buttonStyle(.clipsKey()).instantTooltip("Go there").accessibilityLabel("Show it at \(ClipsTime.clock(warning.atSec))")
                        Button { model.decide(proposal: warning.id, accept: false) } label: { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)) }.buttonStyle(.clipsKey(.quiet)).instantTooltip("You know it, so it goes from here").accessibilityLabel("I know it")
                    }
                    .frame(minHeight: 36)
                }
            }
        }
    }
}

/// What the director would add, with a picture of the moment. "Try" puts it in; one Undo takes it out.
struct Ideas: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.ideas")
        let all = model.blocks.filter { !model.isIn($0) }
        let open = all.filter { $0.suggestion != true }, suggested = all.filter { $0.suggestion == true }
        ToolSection("Ideas of the director") {
            if let job = model.jobs.first(where: { $0.target.clipId == model.clipID && ["clip.scan", "clip.propose"].contains($0.kind) }) {
                HStack(spacing: 10) {
                    Snip(size: 24, mood: .works)
                    Text(verbatim: job.state == .queued ? model.isHeld ? "You stopped all work" : "It waits for its turn" : job.label).font(ClipsFont.strong(13)).lineLimit(2)
                    Spacer(minLength: 4)
                    if job.state == .queued, model.isHeld { Button("Go on") { model.goOn() }.buttonStyle(.clipsKey(.main)) } else if let progress = job.progress { ProgressView(value: progress).progressViewStyle(.circular).controlSize(.small) }
                }
                .frame(minHeight: 36)
            } else if open.isEmpty {
                let isScanned = model.clip.value?.facts.scanned ?? false
                HStack(spacing: 8) {
                    Text(isScanned ? "Nothing else fits by itself." : "Nobody looked at this clip yet.").font(ClipsFont.read()).foregroundStyle(skin(.second))
                    Spacer(minLength: 4)
                    Button(isScanned ? "Look again" : "Find effects") { model.findEffects() }.buttonStyle(.clipsKey(isScanned ? .plain : .main))
                }
                .frame(minHeight: 32)
            } else {
                // lint-rules-ignore: short list (the ideas of one clip, at most a handful)
                ForEach(open) { IdeaRow(model: model, idea: $0) }
            }
        }
        if !suggested.isEmpty {
            ToolSection("Suggestions") {
                // lint-rules-ignore: short list (the suggestions of one clip, at most a handful)
                ForEach(suggested) { IdeaRow(model: model, idea: $0) }
            }
        }
    }
}

private struct IdeaRow: View {
    let model: ClipsWindowModel
    let idea: ClipsProposal
    @State private var picture: CGImage?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.ideaRow")
        HStack(spacing: 11) {
            Button { model.pick(proposal: idea.id) } label: {
                HStack(spacing: 11) {
                    ZStack {
                        Color.black
                        if let picture { Image(decorative: picture, scale: 1).resizable().aspectRatio(contentMode: .fill) }
                    }
                    .frame(width: model.isWide ? 80 : 34, height: model.isWide ? 45 : 60).clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 7) {
                            Text(verbatim: model.title(ofEffect: idea.effect)).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).lineLimit(1)
                            Text(verbatim: ClipsTime.clock(idea.atSec)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)).fixedSize()
                        }
                        // Why exactly here stands on its page, with every number.
                        Text(verbatim: model.effects.says[idea.effect] ?? idea.reason).font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(2).minimumScaleFactor(0.88).multilineTextAlignment(.leading)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(CardPress())
            .instantTooltip("Look at it on the clip")
            Button("Try") { model.set(idea, on: true) }.buttonStyle(.clipsKey()).instantTooltip("Put it into the clip. ⌘Z takes it out").accessibilityLabel("Try \(model.title(ofEffect: idea.effect))")
        }
        .padding(8)
        .background(skin(.text).opacity(0.055), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
        .task(id: idea.id) {
            await model.pictures(within: .seconds(4))
            guard !Task.isCancelled, let id = model.clipID,
                  let answer = try? await model.backend.call(ClipsAPI.Still.self, .init(clipId: id, id: model.reference(idea), atSec: idea.seenAtSec ?? idea.atSec, width: 136)) else { return }
            picture = await ClipEdit.read(answer.path)
        }
    }
}

/// Everything that stands in the picture at this second, so that a small or a covered thing can be chosen too.
private struct InThePicture: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    private struct Thing: Identifiable, Equatable { let ref: ItemRef; let title: String; let symbol: String; let tool: EditorToolID; var id: ItemRef { ref } }
    private struct Shown: Equatable { let at: String; let things: [Thing] }

    var body: some View {
        // The second moves with a playing clip and with the stream beside it. The list changes only when a thing comes or goes.
        ClockReader({ Shown(at: ClipsTime.clock(model.restSecond), things: things(at: model.restSecond)) }) { shown in
            list(shown)
        }
    }

    @ViewBuilder private func list(_ shown: Shown) -> some View {
        let _ = RenderProbe.hit("clips.inThePicture")
        if !shown.things.isEmpty {
            ToolSection("In the picture at \(shown.at)") {
                VStack(spacing: 0) {
                    ForEach(shown.things) { thing in
                        Button { model.choose(thing.ref) } label: {
                            HStack(spacing: 10) {
                                Image(systemName: thing.symbol).font(.system(size: 11.5, weight: .bold)).foregroundStyle(skin(.ink)).frame(width: 24, height: 24)
                                    .background(ToolNames[thing.tool].color, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                Text(verbatim: thing.title).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(1)
                                Spacer(minLength: 6)
                                Text(verbatim: ToolNames[thing.tool].title).font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(1)
                            }
                            .frame(height: 31)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(CardPress())
                        .accessibilityLabel("\(thing.title), \(ToolNames[thing.tool].title)")
                    }
                }
            }
        }
    }

    private func things(at second: Double) -> [Thing] {
        var things: [Thing] = []
        for item in model.items.filter({ $0.holds(second) && !["piece", "transition", "mute"].contains($0.kind) }).sorted(by: { $0.depth > $1.depth }) {
            let owner = item.by.who == .effect ? model.clip.value?.proposals.first { $0.id == item.by.proposal } : nil
            if let owner, ClipsWindowModel.layoutEffects.contains(owner.effect) { continue }
            if let owner, item.kind != "caption" {
                let ref = ItemRef(kind: ClipsKind.effect, id: owner.id), tool = model.tool(of: owner)
                if !things.contains(where: { $0.ref == ref }) { things.append(Thing(ref: ref, title: tool == .text ? item.title : model.title(ofEffect: owner.effect), symbol: ToolNames[tool].symbol, tool: tool)) }
                continue
            }
            let ref = model.ref(of: item), tool = model.toolTable.tool(owning: ref.kind)?.id ?? TimelineContent.tool(item.kind)
            things.append(Thing(ref: ref, title: item.kind == "caption" ? "“\(item.title)”" : item.title, symbol: ToolNames[tool].symbol, tool: tool))
        }
        return things + model.streamParts.map { Thing(ref: ItemRef(kind: ClipsKind.part, id: $0), title: ClipsPart.title($0), symbol: $0.hasPrefix("camera") ? "camera.fill" : "gamecontroller.fill", tool: .layout) }
    }
}

extension ClipsWindowModel {
    /// The second on screen while the clip stands. A page that read the running one would draw again ten times a second.
    var restSecond: Double { layout.isOpen && showsStream ? layout.second : player.isPlaying ? 0 : player.second }

    /// The stream stands beside every page of an upright clip. A wide one takes that room, and has it only on the pages that ask for it.
    private var showsStream: Bool { !isWide || tool == .clip || tool == .layout }

    /// "Face on top" is only true while the face is on top.
    func title(of option: ClipsLook.Option) -> String {
        guard option.id == "steady", ["steady", "moving"].contains(look?.layout.value ?? ""),
              scene.map({ $0.layout == "camera-below" }) ?? layoutInHand.map(isSwapped) ?? false else { return option.title }
        return "Face below"
    }
}

/// What the clip looks like, for the row of "The clip" in the list of all tools.
struct ClipGlance: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.clipGlance")
        HStack(spacing: 4) {
            ForEach(Array(model.layout.moments.prefix(3).enumerated()), id: \.offset) { _, moment in
                if let image = moment.image { Image(decorative: image, scale: 1).resizable().aspectRatio(contentMode: .fill).frame(width: 34, height: 24).clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous)) }
            }
        }
    }
}
