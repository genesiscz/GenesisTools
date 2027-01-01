import SwiftUI

/// What an effect does, as a small finished picture of his own clip: his head or his game, and on it the one thing that the
/// effect adds. These are drawings, so nothing is rendered for them.
struct EffectPicture: View {
    /// What stands behind the thing that the effect adds.
    enum Ground { case head, headLarge, game, clip, dark, plain }

    /// The thing itself.
    enum Mark {
        case behind, bubbles, emotes, votes, pulse, hook, speech, thought, card, stamp(String), counter(String), tag(String), money(String), circle, arrow, bar
        case frame, grey, split, thirds, health, blur, wave, symbol(String), none
    }

    private static let table: [String: (Ground, Mark)] = [
        "chat-punchline": (.dark, .speech), "chat-storm": (.game, .bubbles), "mood-line": (.game, .pulse), "vote-bar": (.game, .votes), "called-it": (.game, .stamp("called it")),
        "emote-rain": (.plain, .emotes), "acting-captions": (.game, .hook), "word-behind": (.headLarge, .behind), "silence-meter": (.dark, .counter("3.2 s")), "three-hooks": (.clip, .thirds),
        "hook-text": (.game, .hook), "said-before": (.clip, .tag("A year ago")), "speech-bubble": (.head, .speech), "dictionary-card": (.plain, .card), "fact-check": (.game, .stamp("true")),
        "excuse-counter": (.head, .counter("× 7")), "inner-voice": (.head, .thought), "running-gag": (.head, .counter("× 12")), "series-card": (.dark, .tag("Clip 14")), "unfinished-end": (.dark, .tag("Part two")),
        "face-over-game": (.clip, .none), "head-center": (.headLarge, .none), "whole-picture": (.dark, .split), "punch-in": (.head, .symbol("plus.magnifyingglass")), "freeze-frame": (.head, .frame),
        "cut-out": (.head, .grey), "instant-replay": (.game, .tag("Again, 0.5×")), "before-after": (.clip, .split), "breathing-layout": (.clip, .symbol("arrow.up.and.down")), "small-thing": (.game, .symbol("text.magnifyingglass")),
        "tracked-mark": (.game, .arrow), "reaction-first": (.headLarge, .tag("0:00")), "score-change": (.game, .money("+1000")), "look-there": (.game, .circle), "depth-move": (.head, .symbol("move.3d")),
        "game-interface": (.head, .health), "music-out": (.plain, .symbol("music.note")), "bleep": (.head, .bar), "dramatic-stop": (.dark, .symbol("pause.fill")), "rewind": (.game, .symbol("backward.fill")),
        "beat-cut": (.plain, .wave), "perfect-loop": (.game, .symbol("repeat")), "remix": (.plain, .wave), "private-blur": (.game, .blur), "two-sides": (.clip, .split), "call-split": (.head, .split), "everyone-reacts": (.head, .thirds),
        "music-warning": (.plain, .symbol("music.note")), "safe-zones": (.game, .symbol("iphone")), "do-not-clip": (.head, .symbol("hand.raised.fill")), "cut-warning": (.game, .symbol("scissors")),
        "own-captions": (.game, .symbol("captions.bubble.fill")), "sponsor-warning": (.plain, .symbol("tag.fill")), "casino-warning": (.plain, .symbol("suit.spade.fill")), "mail-warning": (.plain, .symbol("envelope.fill")),
        "other-faces": (.plain, .symbol("person.3.fill")), "good-part": (.clip, .symbol("scissors")),
    ]

    /// The sign of an effect that has one of its own. The others have the sign of their kind.
    static func sign(of effect: String) -> String? { if case .symbol(let name)? = table[effect]?.1 { name } else { nil } }

    let effect: ClipsEffect
    let card: ClipCard?
    /// The clip without anything on it. Until it is there the colour of the kind stands behind the example.
    var bare: CGImage?
    let size: CGSize
    /// A few words that he says. The name of a clip is no line of his: a clip that nobody named is called "At 10:58".
    var phrase: String?
    @Environment(\.clipsSkin) private var skin

    private var tint: ClipsReason { ClipsReason.of(effectGroup: effect.group) }

    var body: some View {
        let _ = RenderProbe.hit("clips.effectPicture")
        let drawing = Self.table[effect.id] ?? (.plain, .symbol("sparkles"))
        ZStack {
            if case .behind = drawing.1 {
                poster
                Text(verbatim: "JO!").font(.system(size: 74, weight: .black)).fontWidth(.expanded).foregroundStyle(.white).offset(y: -size.height * 0.14)
                person(size.width * 0.44, top: size.height * 0.24)
            } else {
                ground(drawing.0)
                mark(drawing.1)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .grayscale(effect.on ? 0 : 1)
        .opacity(effect.on ? 1 : 0.45)
        .accessibilityHidden(true)
    }

    // MARK: Behind it

    @ViewBuilder private func ground(_ ground: Ground) -> some View {
        switch ground {
        case .plain: skin(tint)
        case .dark:
            poster
            Color.black.opacity(0.5)
        case .clip: poster
        case .game: if let game = card?.cover?.game { ClipsPicture(filling: game, pixels: size.width * 2).frame(width: size.width, height: size.height).background(skin(tint)) } else { poster }
        case .head, .headLarge:
            skin(tint)
            if card?.cover == nil { poster } else { person(size.width * (ground == .head ? 0.46 : 0.66), top: ground == .head ? 14 : 6) }
        }
    }

    private var poster: some View {
        skin(tint).overlay(alignment: .top) {
            if let bare { Image(decorative: bare, scale: 1).resizable().aspectRatio(contentMode: .fill).frame(width: size.width).transition(.opacity) }
        }
        .frame(width: size.width, height: size.height).clipped()
    }

    /// Whether the example stands on a picture of the clip. The others have the head, the game or a colour behind them.
    static func needsClip(_ effect: ClipsEffect, _ card: ClipCard) -> Bool {
        guard let (ground, mark) = table[effect.id] else { return false }
        if case .behind = mark { return true }
        return switch ground {
        case .plain: false
        case .clip, .dark: true
        case .game: card.cover?.game == nil
        case .head, .headLarge: card.cover == nil
        }
    }

    @ViewBuilder private func person(_ width: CGFloat, top: CGFloat) -> some View {
        if let cover = card?.cover { HeadPicture(path: cover.person, head: cover.head, width: width, middle: size.width / 2, top: top, foot: size.height).frame(width: size.width, height: size.height, alignment: .topLeading) }
    }

    // MARK: What it adds

    @ViewBuilder private func mark(_ mark: Mark) -> some View {
        switch mark {
        case .none, .behind: EmptyView()
        case .bubbles:
            ForEach(Array([("xd", -0.24, -0.3), ("no way", 0.18, -0.04), ("again", -0.12, 0.24)].enumerated()), id: \.offset) { _, bubble in bubble_(bubble.0).offset(x: size.width * bubble.1, y: size.height * bubble.2) }
        case .speech: bubble_(bubble, 15).offset(x: -size.width * 0.17, y: -size.height * 0.32)
        case .thought: bubble_("hm…", 14).opacity(0.86).offset(x: size.width * 0.24, y: -size.height * 0.3)
        case .emotes:
            ForEach(Array([(-0.34, -0.28, 30, -14), (0.12, -0.34, 26, 12), (-0.04, 0.02, 34, 8), (0.34, -0.06, 30, -9), (-0.28, 0.22, 26, 16), (0.18, 0.3, 30, -6)].enumerated()), id: \.offset) { _, spot in
                emote.frame(width: CGFloat(spot.2), height: CGFloat(spot.2)).rotationEffect(.degrees(Double(spot.3))).offset(x: size.width * spot.0, y: size.height * spot.1)
            }
        case .votes:
            HStack(spacing: 0) {
                Text("yes 64").padding(.leading, 9).frame(width: (size.width - 24) * 0.64, height: 28, alignment: .leading).background(skin(.chat))
                Text("no 36").padding(.leading, 9).frame(width: (size.width - 24) * 0.36, height: 28, alignment: .leading).background(skin(.shout))
            }
            .font(ClipsFont.part(12.5)).foregroundStyle(skin(.ink)).clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous)).offset(y: size.height * 0.29)
        case .pulse:
            Path(sign: "M0,20 L40,20 L48,4 L56,34 L64,20 L96,20 L104,-8 L114,42 L124,20 L200,20").stroke(skin(.chat), style: StrokeStyle(lineWidth: 4, lineJoin: .round)).frame(width: 200, height: 40).offset(y: size.height * 0.3)
        case .hook:
            ZStack {
                ForEach([(-1.6, 0), (1.6, 0), (0, -1.6), (0, 1.6), (1.2, 1.2), (-1.2, -1.2), (1.2, -1.2), (-1.2, 1.2)], id: \.0) { step in Text(verbatim: short).foregroundStyle(.black).offset(x: step.0 * 1.4, y: CGFloat(step.1) * 1.4) }
                Text(verbatim: short).foregroundStyle(.white)
            }
            .font(.system(size: 27, weight: .black)).lineLimit(1).minimumScaleFactor(0.5).padding(.horizontal, 10)
        case .card:
            RoundedRectangle(cornerRadius: 0).fill(Color(red: 0.969, green: 0.953, blue: 0.918))
            VStack(alignment: .leading, spacing: 6) {
                Text("clip").font(.custom("Georgia-Bold", size: 20))
                Text("The best part of a long evening.").font(.custom("Georgia", size: 12.5)).lineSpacing(2)
            }
            .foregroundStyle(skin(.ink)).padding(16).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        case .stamp(let words): StampSign(words: words, size: 78, tilt: -8)
        case .counter(let words): Text(verbatim: words).font(.system(size: 38, weight: .black, design: .rounded)).monospacedDigit().foregroundStyle(.white).shadow(color: .black.opacity(0.5), radius: 6)
        case .tag(let words): Text(verbatim: words).font(ClipsFont.name(12)).foregroundStyle(.white).padding(.horizontal, 9).frame(height: 24).background(.black.opacity(0.62), in: RoundedRectangle(cornerRadius: 8, style: .continuous)).padding(10).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        case .money(let words): Text(verbatim: words).font(.system(size: 18, weight: .black, design: .rounded)).foregroundStyle(skin(.ink)).padding(.horizontal, 12).frame(height: 36).background(skin(.sound), in: RoundedRectangle(cornerRadius: 12, style: .continuous)).rotationEffect(.degrees(-4))
        case .circle: Circle().strokeBorder(skin(.laugh), lineWidth: 5).frame(width: 66, height: 66).offset(x: -8, y: 4)
        case .arrow: Image(systemName: "arrow.down.right").font(.system(size: 44, weight: .black)).foregroundStyle(skin(.laugh)).shadow(color: .black.opacity(0.4), radius: 3, y: 2).offset(x: -20, y: -8)
        case .bar: Capsule().fill(.black).frame(width: size.width * 0.38, height: 18).rotationEffect(.degrees(-3)).offset(y: size.height * 0.2)
        case .frame: RoundedRectangle(cornerRadius: 6).strokeBorder(.white, lineWidth: 5).padding(10)
        case .grey: RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(.white.opacity(0.9), style: StrokeStyle(lineWidth: 3, dash: [7, 5]))
        case .split: skin(.window).frame(height: 4)
        case .thirds: HStack { Spacer(); skin(.window).frame(width: 4); Spacer(); skin(.window).frame(width: 4); Spacer() }
        case .health:
            Capsule().fill(.black.opacity(0.6)).overlay(alignment: .leading) { Capsule().fill(skin(.live)).frame(width: 58).padding(3) }.frame(width: 104, height: 16).offset(y: -size.height * 0.34)
        case .blur: RoundedRectangle(cornerRadius: 8).fill(.ultraThinMaterial).frame(width: 92, height: 26).offset(y: 14)
        case .wave:
            HStack(alignment: .center, spacing: 5) { ForEach(Array([14, 30, 46, 26, 54, 34, 18, 40, 24].enumerated()), id: \.offset) { _, tall in Capsule().fill(skin(.ink)).frame(width: 6, height: CGFloat(tall)) } }
        case .symbol(let name): Image(systemName: name).font(.system(size: 30, weight: .bold)).foregroundStyle(skin(.ink)).frame(width: 58, height: 58).background(.white.opacity(0.92), in: Circle()).shadow(color: .black.opacity(0.25), radius: 5, y: 3)
        }
    }

    /// As many of his words as a bubble has room for.
    private var bubble: String {
        let words = short.split(separator: " ").map(String.init)
        return words.indices.map { words[...$0].joined(separator: " ") }.last { $0.count <= 13 } ?? short
    }

    private var short: String { phrase.map { $0.split(separator: " ").prefix(3).joined(separator: " ") }.flatMap { $0.isEmpty ? nil : $0 } ?? "no way" }

    private func bubble_(_ words: String, _ size: CGFloat = 12.5) -> some View {
        // A bubble is as wide as its words and never wider than its tile.
        Text(verbatim: words.count > 13 ? words.prefix(12).trimmingCharacters(in: .whitespaces) + "…" : words).font(.system(size: size, weight: .bold)).foregroundStyle(skin(.ink)).fixedSize().padding(.horizontal, 10).frame(height: size * 2.1).background(.white, in: RoundedRectangle(cornerRadius: size, style: .continuous)).shadow(color: .black.opacity(0.25), radius: 3, y: 2)
    }

    @ViewBuilder private var emote: some View {
        if let picture = card?.emote?.picture { ClipsPicture(path: picture, pixels: 64) { Image(decorative: $0, scale: 1).resizable().aspectRatio(contentMode: .fit) } } else { ReasonSign(reason: .laugh, size: 28) }
    }
}

extension ClipsReason {
    /// Kinds of effects use the family of the reasons, so one colour says the same thing on every page.
    static func of(effectGroup group: String?) -> ClipsReason {
        switch group {
        case "words": .shout
        case "chat": .chat
        case "sound": .sound
        case "two-streams": .viewers
        case "guards": .quiet
        default: .game
        }
    }
}
