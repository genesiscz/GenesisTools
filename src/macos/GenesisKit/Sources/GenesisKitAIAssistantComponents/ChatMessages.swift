// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatMessages.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatMessages.swift
//
//  The list of questions and answers, and the empty chat.
//

import GenesisKitAIBorder
import SwiftUI

/// The place of the answer that grows. Not the id of the answer alone: that is the stored one in the same list, and the
/// list would keep this view for it.
public struct ChatLivePlace: Hashable {
    public let answer: UUID
    public init(answer: UUID) { self.answer = answer }
}

/// Where the list goes by itself while an answer grows.
nonisolated enum ChatFollow: Equatable {
    /// The person scrolled away.
    case nothing
    /// The end of the list while the steps come. Then the answer is read from its first line, whatever comes under it.
    case answer
    case end

    /// The offset to scroll to. `question` is the top of the last question in the list, `answer` the top of the text
    /// under it, `waits` that a card waits for a press at the end, `offers` that a finished answer has a card with a
    /// button, and `card` the top of that card.
    func offset(content: CGFloat, container: CGFloat, question: CGFloat?, answer: CGFloat?, waits: Bool,
                offers: Bool = false, card: CGFloat? = nil) -> CGFloat? {
        let end = max(0, content - container)
        if self == .nothing { return nil }
        // A card that waits shows its head. One that is higher than the window stands with its top at the top.
        if waits, let card { return min(end, max(0, card - ChatFollow.above)) }
        guard self == .answer, !waits, let question, let answer else { return end }
        // The whole answer with everything under it fits.
        if end <= answer - ChatFollow.above { return end }
        // With a line or two over it the card is the answer, so the card is read and not the question.
        if offers, let card, card - answer <= container * 0.25 { return min(end, max(0, card - ChatFollow.above)) }
        // The question stays in view too when few steps stand between them.
        let first = answer - question <= container * 0.4 ? question : answer
        return min(end, max(0, first - ChatFollow.above))
    }

    /// The space that stays over the first line that is read.
    private static let above: CGFloat = 12

    /// Where the text of the answer begins: of the answer that grows while the chat is busy, then of the stored one.
    static func answerTop(live: CGFloat?, stored: [UUID: CGFloat], last: ChatEntry?, isBusy: Bool) -> CGFloat? {
        guard !isBusy, let last, last.message.role == .model else { return live }
        return stored[last.id] ?? live
    }
}

/// The names and the measures that the list and its rows share.
package enum ChatList {
    package static let space = "chat.messages"
    /// A line of text stays readable up to here.
    static let column: CGFloat = 760

    /// The question that each answer answers.
    package static func questions(_ entries: [ChatEntry]) -> [UUID: String] {
        var asked: String?
        var questions: [UUID: String] = [:]
        for entry in entries {
            if entry.message.role == .person { asked = entry.message.text } else { questions[entry.id] = asked }
        }
        return questions
    }
}

/// The tops of the last question, of the text of its answer and of a card that waits, from the top of the list.
private struct Tops: Equatable {
    var card, cardBottom, question, live: CGFloat?
    /// By answer, because a row keeps the closure that it was made with and cannot know whether it is still the last one.
    var stored: [UUID: CGFloat] = [:]
}

/// Where the card that waits stands in the list. Of several answers the lowest counts.
struct ChatWaitingPlace: PreferenceKey {
    struct Place: Equatable { let top, bottom: CGFloat }

    static let defaultValue: Place? = nil

    static func reduce(value: inout Place?, nextValue: () -> Place?) {
        if let next = nextValue(), next.top >= value?.top ?? next.top { value = next }
    }
}

/// The list. It draws rows that its owner builds, so it knows no state of a chat. It follows the answer while it grows,
/// unless the person scrolled away: by the exact place from macOS 15 on, and by an anchor on macOS 14.
public struct ChatMessages<Row: View, Live: View>: View {
    @Environment(\.assistantLook) private var look
    let entries: [ChatEntry]
    var outline: [ChatOutline] = []
    /// The list of another chat starts at its end.
    let chat: ChatID
    var isBusy = false
    /// A card waits for a press at the end.
    var waits = false
    /// The last answer has a card whose button nobody pressed yet.
    var offers = false

    /// The words of the button that leads to the end of the list.
    static func latestTitle(waits: Bool) -> String {
        waits ? String(localized: "Waiting for you") : String(localized: "Latest")
    }
    /// The hit of the finder that the person stands on, and how far down it is in a long piece.
    var hit: ChatFindHit?
    var share: (ChatFindHit) -> CGFloat? = { _ in nil }
    /// `textTop` takes the top of the text of the answer, each time it changes.
    @ViewBuilder let row: (ChatEntry, _ question: String?, _ textTop: @escaping (CGFloat) -> Void) -> Row
    /// What stands under the rows: the answer that grows, or the empty chat.
    @ViewBuilder let live: (_ questionTop: @escaping (CGFloat) -> Void, _ textTop: @escaping (CGFloat) -> Void) -> Live

    @State private var tops = Tops()

    public init(entries: [ChatEntry], outline: [ChatOutline] = [], chat: ChatID, isBusy: Bool = false,
                waits: Bool = false, offers: Bool = false, hit: ChatFindHit? = nil, share: @escaping (ChatFindHit) -> CGFloat? = { _ in nil },
                @ViewBuilder row: @escaping (ChatEntry, _ question: String?, _ textTop: @escaping (CGFloat) -> Void) -> Row,
                @ViewBuilder live: @escaping (_ questionTop: @escaping (CGFloat) -> Void, _ textTop: @escaping (CGFloat) -> Void) -> Live) {
        self.entries = entries
        self.outline = outline
        self.chat = chat
        self.isBusy = isBusy
        self.waits = waits
        self.offers = offers
        self.hit = hit
        self.share = share
        self.row = row
        self.live = live
    }

    public var body: some View {
        ScrollViewReader { proxy in
            if #available(macOS 15, *) {
                list.modifier(FollowsByPlace(tops: $tops, proxy: proxy, chat: chat, last: entries.last, isBusy: isBusy,
                                             waits: waits, offers: offers, hit: hit, share: share))
            } else {
                list.defaultScrollAnchor(.bottom)
                    .id(chat)
                    .onChange(of: hit) { _, hit in
                        if let hit { proxy.scrollTo(hit.anchor, anchor: UnitPoint(x: 0.5, y: share(hit) ?? 0.5)) }
                    }
            }
        }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(spacing: look.sizes.xl) {
                ForEach(outline) { ChatGapView(message: $0) { ChatQuestionView(text: $0) } }
                let questions = ChatList.questions(entries)
                let last = entries.last { $0.message.role == .person }?.id
                ForEach(entries) { entry in
                    row(entry, questions[entry.id]) { tops.stored[entry.id] = $0 }
                    .onGeometryChange(for: CGFloat?.self) { geometry in
                        entry.id == last ? geometry.frame(in: .named(ChatList.space)).minY : nil
                    } action: { top in
                        if let top { tops.question = top }
                    }
                }
                live({ tops.question = $0 }, { tops.live = $0 })
            }
            .frame(maxWidth: ChatList.column)
            .frame(maxWidth: .infinity)
            .padding(look.sizes.md)
            .coordinateSpace(.named(ChatList.space))
            .onPreferenceChange(ChatWaitingPlace.self) { place in
                MainActor.assumeIsolated { (tops.card, tops.cardBottom) = (place?.top, place?.bottom) }
            }
        }
    }
}

@available(macOS 15, *)
private struct FollowsByPlace: ViewModifier {
    @Environment(\.assistantLook) private var look
    @Binding var tops: Tops
    let proxy: ScrollViewProxy
    let chat: ChatID
    let last: ChatEntry?
    let isBusy: Bool
    let waits: Bool
    let offers: Bool
    let hit: ChatFindHit?
    let share: (ChatFindHit) -> CGFloat?

    @State private var position = ScrollPosition(edge: .bottom)
    @State private var isAtEnd = true
    /// The last line of the card that waits is in view, which is the one with its buttons.
    @State private var seesButtons = false
    @State private var follows = ChatFollow.end
    @State private var sizes = Sizes(content: 0, container: 0)
    /// The person pressed the button to the end while a card waits: its buttons are read, not its head.
    @State private var isAtButtons = false
    /// The hit that stands now, for the second try.
    @State private var standing: ChatFindHit?

    private struct Sizes: Equatable { let content, container: CGFloat }
    /// So near to the end counts as at the end.
    private static let atEnd: CGFloat = 40

    func body(content: Content) -> some View {
        // A row of its own: over the list the button covered the last line that was in view. The list stays where it is
        // when the row comes and goes, and it gives the row its space from its end.
        VStack(spacing: 0) {
            following(content)
            // While the list stands at the answer by itself, more below it is nothing that was missed. The buttons of a
            // card that waits are.
            if !isAtEnd, follows != .answer || asks { toEnd }
        }
    }

    /// A card waits, and its buttons are further down.
    private var asks: Bool { waits || offers && !seesButtons }

    private var toEnd: some View {
        Button {
            follows = .end
            isAtButtons = waits
            position.scrollTo(edge: .bottom)
        } label: {
            Label(ChatMessages<EmptyView, EmptyView>.latestTitle(waits: asks), systemImage: "arrow.down")
                .font(look.font(.caption, size: 12))
                .foregroundColor(look.colors.textPrimary)
                .padding(.horizontal, look.sizes.md)
                .padding(.vertical, 4)
                .background(look.colors.surfaceElevated, in: Capsule())
                .overlay(Capsule().stroke(look.colors.glassBorder, lineWidth: 1))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity)
        .padding(.vertical, look.sizes.xs)
        .accessibilityIdentifier("chat.latest")
    }

    private func following(_ content: Content) -> some View {
        content
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - Self.atEnd
            } action: { _, atEnd in
                isAtEnd = atEnd
            }
            .onScrollGeometryChange(for: Bool.self) { [bottom = tops.cardBottom] geometry in
                bottom.map { $0 <= geometry.contentOffset.y + geometry.containerSize.height + 1 } ?? false
            } action: { _, sees in
                seesButtons = sees
            }
            .onScrollGeometryChange(for: Sizes.self) { geometry in
                Sizes(content: geometry.contentSize.height, container: geometry.containerSize.height)
            } action: { _, sizes in
                self.sizes = sizes
                follow()
            }
            .onChange(of: tops) { follow() }
            // A card that comes to wait is scrolled to, also under text of the model.
            .onChange(of: waits) {
                isAtButtons = false
                follow()
            }
            .onChange(of: offers) { follow() }
            // The stored answer can be where the grown one was not.
            .onChange(of: isBusy) { follow() }
            .onScrollPhaseChange { old, new in
                // Only what the person does decides whether the list follows.
                if new == .interacting { follows = .nothing }
                if new == .idle, old != .animating, follows == .nothing, isAtEnd { follows = .end }
            }
            // A lazy list keeps its place. After a long chat a new one stood outside the window.
            .id(chat)
            .onChange(of: chat) {
                follows = .end
                isAtButtons = false
                // The card says its place only when it changes, so it is kept.
                tops = Tops(card: tops.card, cardBottom: tops.cardBottom)
            }
            .onChange(of: isBusy) { _, busy in
                // A new question is at the end, wherever the person was.
                guard busy else { return }
                follows = .answer
                // The card says its place only when it changes, so it is kept.
                tops = Tops(card: tops.card, cardBottom: tops.cardBottom)
                position.scrollTo(edge: .bottom)
            }
            .onChange(of: hit) { _, hit in
                standing = hit
                guard let hit else { return }
                follows = .nothing
                // The message first: the list makes it only then, and its pieces can be scrolled to after that. How
                // soon depends on the Mac, so it is asked twice.
                proxy.scrollTo(hit.anchor.key.message)
                proxy.scrollTo(ChatLivePlace(answer: hit.anchor.key.message))
                let place = UnitPoint(x: 0.5, y: share(hit) ?? 0.5)
                Task { @MainActor in
                    for wait in [0, 80] {
                        try? await Task.sleep(for: .milliseconds(wait))
                        if standing == hit { proxy.scrollTo(hit.anchor, anchor: place) }
                    }
                }
            }
    }

    private func follow() {
        let card = isAtButtons ? nil : tops.card
        if follows == .end, !waits || card == nil {
            position.scrollTo(edge: .bottom)
            return
        }
        let answer = ChatFollow.answerTop(live: tops.live, stored: tops.stored, last: last, isBusy: isBusy)
        if let y = follows.offset(content: sizes.content, container: sizes.container, question: tops.question,
                                  answer: answer, waits: waits, offers: offers, card: card) {
            position.scrollTo(y: y)
        }
    }
}
