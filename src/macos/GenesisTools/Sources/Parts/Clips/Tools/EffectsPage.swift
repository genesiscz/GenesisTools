import SwiftUI

/// The effects of the clip: the ones that fit as pictures of this clip, and every value of the chosen one.
struct EffectsPage: View {
    let model: ClipsWindowModel
    @State private var stills: EffectStills
    @State private var showsAll = false
    @State private var filter = ""
    @Environment(\.clipsSkin) private var skin

    init(model: ClipsWindowModel) {
        self.model = model
        _stills = State(initialValue: EffectStills(backend: model.backend))
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.effectsPage")
        ToolPage(.effects, says: says) {
            if showsAll {
                TextField("Find an effect", text: $filter, prompt: Text("Find an effect")).textFieldStyle(.plain).font(ClipsFont.read(13.5)).foregroundStyle(skin(.ink))
                    .padding(.horizontal, 12).frame(height: 32).background(.black.opacity(0.1), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            if model.clip.value?.effects == nil, tiles.isEmpty {
                HStack(spacing: 10) {
                    Snip(size: 24, mood: .works)
                    Text("Trying which ones fit").font(ClipsFont.name(13.5)).foregroundStyle(skin(.ink))
                }
                .frame(height: 60)
            } else if tiles.isEmpty {
                Text("No effect has this name.").font(ClipsFont.strong(13)).foregroundStyle(skin(.ink)).frame(height: 40)
            } else {
                ToolTiles(tiles, chosen: chosen, columns: model.isWide ? 3 : 4, height: model.isWide ? 62 : 104, title: { model.title(ofEffect: $0.effect) }, pick: pick) { picture($0) }
            }
        } chosen: {
            if let proposal = model.effectInHand {
                EffectValues(model: model, proposal: proposal)
            } else if let effect = model.selectedAbsent {
                AbsentEffect(model: model, effect: effect, why: why(effect), second: stills.turn > 0 ? stills.second : model.restSecond)
            } else {
                NothingChosen(model: model, tool: .effects)
                Ideas(model: model)
                refused
            }
        }
        .keys {
            Button(showsAll ? "Fewer" : "All \(model.absent.count + model.blocks.count)") {
                showsAll.toggle()
                filter = ""
            }
            .buttonStyle(.clipsKey(.paper)).fixedSize().disabled(model.clip.value?.effects == nil)
        }
        // Another second gives other pictures, once the hand rests.
        .task(id: Moment(clip: model.clipID, second: (model.restSecond * 10).rounded() / 10, isPlaying: model.player.isPlaying)) {
            guard !model.player.isPlaying, let id = model.clipID, stills.turn == 0 || abs(stills.second - model.restSecond) > 0.05 else { return }
            if stills.turn > 0 { try? await Task.sleep(for: .milliseconds(350)) }
            if !Task.isCancelled { stills.open(id, at: model.restSecond) }
        }
        .onDisappear { stills.close() }
    }

    private struct Moment: Equatable { let clip: String?; let second: Double; let isPlaying: Bool }

    /// A tile: an idea of the director or an effect that is in the clip, or one that a person can put here by hand.
    private struct Tile: Identifiable { let effect: String; let proposal: String?; var id: String { proposal ?? effect } }

    private var says: String? {
        if let proposal = model.effectInHand { return model.title(ofEffect: proposal.effect) }
        return model.effectWords
    }

    private var chosen: String? { model.effectInHand?.id ?? model.selectedAbsent }

    private var tiles: [Tile] {
        let there = model.blocks.map { Tile(effect: $0.effect, proposal: $0.id) }, can = model.absent.filter { why($0.effect) == nil }.map { Tile(effect: $0.effect, proposal: nil) }
        guard showsAll else {
            let count = model.isWide ? 6 : 4, first = Array((there + can).prefix(count))
            guard let own = there.first(where: { $0.id == chosen }), !first.contains(where: { $0.id == own.id }) else { return first }
            return [own] + first.prefix(count - 1)
        }
        let cannot = model.absent.filter { why($0.effect) != nil }.map { Tile(effect: $0.effect, proposal: nil) }, words = filter.trimmingCharacters(in: .whitespaces)
        return (there + can + cannot).filter { words.isEmpty || model.title(ofEffect: $0.effect).localizedCaseInsensitiveContains(words) || model.about($0.effect)?.localizedCaseInsensitiveContains(words) == true }
    }

    private func why(_ effect: String) -> String? { stills.reasons[effect] ?? model.whyNotByHand(effect) }

    /// What stands on a tile without a picture: why it cannot be put in, or what a warning found.
    private func words(_ tile: Tile) -> String? {
        guard let id = tile.proposal else { return why(tile.effect) }
        return model.warned.first { $0.id == id }?.reason
    }

    private func pick(_ tile: Tile) {
        if tile.id == chosen { return model.letGo() }
        if let id = tile.proposal { return model.pick(proposal: id) }
        model.letGo()
        model.selectedAbsent = tile.effect
    }

    private func picture(_ tile: Tile) -> some View {
        let tint = model.effects.tints[tile.effect] ?? .other
        return ZStack {
            Color(red: 0.067, green: 0.067, blue: 0.078)
            if let picture = stills.pictures[tile.id] {
                Color.clear.overlay { Image(decorative: picture, scale: 1).resizable().aspectRatio(contentMode: .fill) }.clipped()
            } else if let reason = words(tile) {
                Text(verbatim: WhenSection.sentence(reason)).font(ClipsFont.read(10.5)).foregroundStyle(.white.opacity(0.75)).multilineTextAlignment(.center).padding(6).minimumScaleFactor(0.8)
            } else if stills.missing.contains(tile.id) || stills.reasons[tile.id] != nil {
                Image(systemName: EffectPicture.sign(of: tile.effect) ?? tint.symbol).font(.system(size: 22, weight: .semibold)).foregroundStyle(ToolNames[.effects].color)
            } else {
                ProgressView().controlSize(.small).environment(\.colorScheme, .dark)
            }
        }
        .task(id: stills.turn) {
            guard stills.turn > 0 else { return }
            if let id = tile.proposal, let there = model.blocks.first(where: { $0.id == id }) {
                stills.ask(.init(key: tile.id, effect: tile.effect, reference: model.reference(there), second: there.seenAtSec ?? there.atSec))
            } else if model.whyNotByHand(tile.effect) == nil { stills.ask(.init(key: tile.id, effect: tile.effect)) }
        }
        .onDisappear { stills.forget(tile.id) }
    }

    @ViewBuilder private var refused: some View {
        if !model.refused.isEmpty {
            ToolSection("You said no") {
                // lint-rules-ignore: short list (the ideas of one clip that a person dropped)
                ForEach(model.refused) { idea in
                    HStack(spacing: 8) {
                        Text(verbatim: model.title(ofEffect: idea.effect)).font(ClipsFont.strong(13)).lineLimit(1)
                        Spacer(minLength: 4)
                        Button("Put it in") { model.set(idea, on: true) }.buttonStyle(.clipsKey(.quiet))
                    }
                    .frame(height: 34)
                }
            }
        }
    }
}

/// Everything about one effect: its values, why it is here, when it comes, and the ways to keep it, to take it apart or out.
private struct EffectValues: View {
    let model: ClipsWindowModel
    let proposal: ClipsProposal
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.effectValues")
        let isIn = model.isIn(proposal), params = (proposal.params ?? []).filter { !model.waits($0, in: proposal) }
        if proposal.apart == true {
            ToolSection("Taken apart") { note(model.items(of: proposal).isEmpty ? "What it did to the cut is yours now. The tool Cut has its pieces and their speed." : "Its parts are yours. Choose one beside the clip, and it opens in its own tool.") }
        } else {
            ToolSection(model.title(ofEffect: proposal.effect)) {
                if let versions = proposal.variants, versions.count > 1 {
                    VersionPicker(versions: versions, chosen: model.variant(of: proposal), taken: isIn ? proposal.variant : nil) { model.pick(variant: $0, of: proposal) }
                }
                VStack(alignment: .leading, spacing: 9) { ForEach(params) { param in ParamControl(handle: model.handle(param, of: proposal), labels: .above) { model.chooseInSource(param) } } }
                if let why = proposal.nothingToChange { note(why) }
                if proposal.changedInEditor == true { note("You changed one of its parts by hand. These values start again when you move one.") }
            } trailing: {
                Text(verbatim: model.time(of: proposal))
                EffectMore(model: model, proposal: proposal)
            }
            ToolSection("Why here") { note(proposal.reason) }
            if let chance = model.chance(of: proposal.effect), chance.when != nil { ToolSection { WhenSection(model: model, chance: chance, shown: proposal) } }
            ToolSection {
                VStack(spacing: 9) {
                    if isIn, model.variant(of: proposal) == proposal.variant {
                        HStack(spacing: 9) {
                            Button { model.takeApart(proposal) } label: { KeyLabel(title: "Take it apart", symbol: "square.stack.3d.up.fill") }.buttonStyle(.clipsKey(.main, .panel, fills: true))
                                .instantTooltip("Its parts become yours, each one with its own tool")
                            Button { model.set(proposal, on: false) } label: { Image(systemName: "trash.fill").font(.system(size: 13, weight: .bold)) }.buttonStyle(.clipsKey(.plain, .panel)).instantTooltip("Take it out of the clip (⌫)").accessibilityLabel("Take it out")
                        }
                    } else {
                        HStack(spacing: 9) {
                            Button { _ = model.putIn() } label: { KeyLabel(title: "Put it in", letter: "⏎") }.buttonStyle(.clipsKey(.main, .panel, fills: true))
                            if !isIn { Button("No") { model.decide(proposal: proposal.id, accept: false) }.buttonStyle(.clipsKey(.plain, .panel)).instantTooltip("Not in this clip (⌫)") }
                        }
                    }
                }
                .padding(.top, 3)
            }
        }
    }

    private func note(_ words: String) -> some View { Text(verbatim: words).font(ClipsFont.read()).lineSpacing(1.5).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading) }
}

private struct EffectMore: View {
    let model: ClipsWindowModel
    let proposal: ClipsProposal

    var body: some View {
        let _ = RenderProbe.hit("clips.effectMore")
        Menu { EffectMenu(model: model, proposal: proposal) } label: { Image(systemName: "ellipsis").font(.system(size: 13, weight: .bold)).frame(width: 24, height: 22) }
            .menuStyle(.button).buttonStyle(.genHoverPlain()).menuIndicator(.hidden).fixedSize()
            .instantTooltip("Use it for more clips, copy it, or reset it")
            .accessibilityLabel("More for \(model.title(ofEffect: proposal.effect))")
    }
}

/// An effect that is not in the clip: what it does, when it comes by itself, and the key that puts it here.
private struct AbsentEffect: View {
    let model: ClipsWindowModel
    let effect: String
    let why: String?
    let second: Double
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.absentEffect")
        ToolSection(model.title(ofEffect: effect)) {
            if let about = model.about(effect) { Text(verbatim: about).font(ClipsFont.read(13)).lineSpacing(1.5).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true) }
            VStack(spacing: 9) {
                if let why {
                    Text(verbatim: WhenSection.sentence(why)).font(ClipsFont.strong(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Button("Put it in at \(ClipsTime.clock(second))") { model.add(effect, at: second) }.buttonStyle(.clipsKey(.main, .panel, fills: true)).keyboardShortcut(.defaultAction)
                }
            }
            .padding(.top, 6)
        }
        if let chance = model.chance(of: effect) {
            ToolSection { if chance.when != nil { WhenSection(model: model, chance: chance) } else { Text(verbatim: chance.why).font(ClipsFont.read()).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) } }
            ToolSection { Button("Change when it comes by itself") { model.goToEffect?(effect) }.buttonStyle(.clipsKey(.quiet, .panel, fills: true)) }
        }
    }
}

extension ClipsWindowModel {
    /// The chosen effect, unless it is a layout, the captions or the hook, which have tools of their own.
    var effectInHand: ClipsProposal? { proposal.flatMap { tool(of: $0) == .effects && $0.state != .dropped ? $0 : nil } }

    func time(of proposal: ClipsProposal) -> String {
        let isWhole = proposal.toSec - proposal.atSec > (clip.value?.clip.durationSec ?? .infinity) - 0.5
        return isWhole ? "the whole clip" : "\(ClipsTime.clock(proposal.atSec)) to \(ClipsTime.clock(proposal.toSec))"
    }

    /// One sentence about what an effect does.
    func about(_ effect: String) -> String? { effects.rows.value?.first { $0.id == effect }?.about }
}
