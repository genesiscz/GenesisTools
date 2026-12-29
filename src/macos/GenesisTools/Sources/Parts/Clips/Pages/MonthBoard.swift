import SwiftUI

/// Back and forward through the weeks or the months, with the name of the time in front.
struct PeriodKeys: View {
    let model: PostingModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.periodKeys")
        let isNow = model.face == .month ? model.month == PostingModel.first(ofMonth: .now) : model.isThisWeek
        HStack(spacing: 8) {
            if !isNow { Button("Today") { model.goToday() }.buttonStyle(.clipsKey()) }
            Text(verbatim: name).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).monospacedDigit().lineLimit(1).fixedSize()
            Button { model.walk(-1) } label: { Image(systemName: "chevron.left").font(.system(size: 11, weight: .bold)) }.buttonStyle(.clipsKey()).accessibilityLabel(model.face == .month ? "The month before" : "The week before")
            Button { model.walk(1) } label: { Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)) }.buttonStyle(.clipsKey()).accessibilityLabel(model.face == .month ? "The next month" : "The next week")
        }
    }

    private var name: String {
        if model.face == .month { return model.month.formatted(Date.FormatStyle(locale: Locale(identifier: "en_GB")).month(.wide).year()) }
        let last = Calendar.current.date(byAdding: .day, value: 6, to: model.start) ?? model.start
        return "\(ClipsTime.date(model.start)) to \(ClipsTime.date(last))"
    }
}

/// The month at a glance: each day with the faces of its posts. A click opens the week that begins there.
struct MonthBoard: View {
    static let thin: CGFloat = 34
    let shell: ShellModel
    let plan: ClipsPlan
    let month: Date
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.monthBoard")
        let days = PostingModel.days(ofMonth: month), weeks = days.count / 7, cell = ((width - 8 * 6) / 7).rounded(.down)
        let byDay = HubPerf.measure("clips.month.group", "\(plan.cards.count) posts") { Dictionary(grouping: plan.cards) { $0.date.map { Calendar.current.startOfDay(for: $0) } } }
        GeometryReader { place in
            // Weeks that are over say what was, in a thin row each. This week and the next ones get the room.
            let over = (0..<weeks).filter { days[$0 * 7 + 6] < Calendar.current.startOfDay(for: .now) }, thin = over.count < weeks ? over : []
            let rest = place.size.height - 26 - 8 * CGFloat(weeks - 1) - CGFloat(thin.count) * Self.thin
            let height = min(210, max(64, (rest / CGFloat(max(1, weeks - thin.count))).rounded(.down)))
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    ForEach(days.prefix(7), id: \.self) { day in
                        Text(verbatim: day.formatted(Date.FormatStyle(locale: Locale(identifier: "en_GB")).weekday(.abbreviated))).font(ClipsFont.name(12)).foregroundStyle(skin(.second)).frame(width: cell)
                    }
                }
                .frame(height: 18)
                .accessibilityHidden(true)
                ForEach(0..<weeks, id: \.self) { week in
                    HStack(spacing: 8) {
                        ForEach(days[(week * 7)..<(week * 7 + 7)], id: \.self) { day in
                            MonthDay(shell: shell, day: day, isOfMonth: day >= month, cards: (byDay[day] ?? []).sorted { $0.at < $1.at }, size: CGSize(width: cell, height: thin.contains(week) ? Self.thin : height))
                        }
                    }
                }
            }
        }
    }
}

private struct MonthDay: View {
    let shell: ShellModel
    let day: Date
    let isOfMonth: Bool
    let cards: [ClipsPlan.Card]
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false
    private var isThin: Bool { size.height <= MonthBoard.thin }

    var body: some View {
        let _ = RenderProbe.hit("clips.monthDay")
        // The first day of a month carries its name, so that "1" after "31" is no riddle.
        let isFirst = Calendar.current.component(.day, from: day) == 1 && !isThin
        let isToday = Calendar.current.isDateInToday(day), isOver = !isToday && day < .now && cards.isEmpty, needsYou = cards.contains { $0.group == .you }
        let tall = min(64, max(40, size.height - 50)), face = CGSize(width: (tall * 0.9).rounded(), height: tall), fits = max(1, Int((size.width - 20 + 6) / (face.width + 6)))
        // lint-rules-ignore: short list (the days of one month)
        Button { shell.posting.open(day: day, card: cards.first) } label: {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6) {
                    Text(verbatim: isFirst ? ClipsTime.date(day) : "\(Calendar.current.component(.day, from: day))").font(ClipsFont.part(14)).monospacedDigit()
                        .foregroundStyle(isToday ? skin(.mainKeyText) : isOfMonth && !isOver ? skin(.text) : skin(.third))
                        .padding(.horizontal, isToday ? 8 : 0).frame(height: 22).background { if isToday { Capsule().fill(skin(.mainKey)) } }
                    if needsYou { Image(systemName: "exclamationmark.circle.fill").font(.system(size: 12, weight: .bold)).foregroundStyle(skin(.warning)) }
                    Spacer(minLength: 0)
                    if isThin {
                        ForEach(cards.prefix(5)) { card in Circle().fill(skin(shell.card(card.clipId)?.reason)).frame(width: 9, height: 9) }
                    } else if cards.count == 1, let time = cards.first?.date { Text(verbatim: ClipsTime.hour(time)).font(ClipsFont.name(11.5)).monospacedDigit().foregroundStyle(skin(.second)) }
                }
                if !isThin { Spacer(minLength: 0) }
                if !cards.isEmpty, !isThin {
                    HStack(alignment: .bottom, spacing: 6) {
                        // One place less when a number has to stand there too.
                        ForEach(cards.prefix(cards.count > fits ? max(1, fits - 1) : fits)) { card in
                            if let clip = shell.card(card.clipId) {
                                ClipCover(card: clip, size: face, head: 8, gameHeight: 0, headWidth: face.width * 0.68)
                            } else {
                                RoundedRectangle(cornerRadius: 9, style: .continuous).fill(skin(.key)).frame(width: face.width, height: face.height).overlay { Image(systemName: "film").foregroundStyle(skin(.third)) }
                            }
                        }
                        if cards.count > fits { Text(verbatim: "+\(cards.count - max(1, fits - 1))").font(ClipsFont.part(12)).foregroundStyle(skin(.second)).fixedSize() }
                    }
                    .opacity(cards.allSatisfy { $0.group == .out || $0.group == .ended } ? 0.55 : 1)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, isThin ? 6 : 10)
            .frame(width: size.width, height: size.height, alignment: .topLeading)
            .background(skin(.field).opacity(isToday || isOfMonth && !isOver ? 1 : 0.45), in: RoundedRectangle(cornerRadius: isThin ? 11 : 16, style: .continuous))
            .overlay { if isToday { RoundedRectangle(cornerRadius: isThin ? 11 : 16, style: .continuous).strokeBorder(skin(.text).opacity(0.5), lineWidth: 2) } }
            .overlay { if isPointed { RoundedRectangle(cornerRadius: isThin ? 11 : 16, style: .continuous).strokeBorder(skin(.third), lineWidth: 1.5) } }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { isPointed = $0 }
        .accessibilityLabel("\(ClipsTime.date(day)), \(Plural.count(cards.count, "post"))\(needsYou ? ", one needs you" : "")")
        .accessibilityHint("Opens the week that begins here")
    }
}
