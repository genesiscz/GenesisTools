import GenesisKit
import SwiftUI

/// A made or a moving picture for one shot. The price stands on the key, and nothing is sent before that key.
struct MakeSheet: View {
    let model: StudioModel
    @Bindable var order: PictureOrder
    @Environment(\.clipsSkin) private var skin
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.makeSheet")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("Let a service make it", size: 26)
            Text(verbatim: order.say).font(ClipsFont.read(14)).foregroundStyle(skin(.second)).lineLimit(2).padding(.top, 6)
            HStack(spacing: 10) {
                Picker("Kind", selection: $order.isMoving) {
                    Text("Still picture").tag(false)
                    Text("Moving picture").tag(true)
                }
                .pickerStyle(.segmented).labelsHidden().fixedSize()
                Spacer(minLength: 0)
                if order.shots.count > 1 {
                    Picker("Which picture of the sentence", selection: $order.shot) {
                        ForEach(Array(order.shots.enumerated()), id: \.element) { index, shot in Text("Picture \(index + 1)").tag(shot) }
                    }
                    .fixedSize()
                }
            }
            .padding(.top, 16)
            TextField("What should be in the picture?", text: $order.words, axis: .vertical).lineLimit(2...4)
                .textFieldStyle(.plain).font(ClipsFont.read(14)).focused($isTyping).modifier(TypedField(isTyping: isTyping)).padding(.top, 14)
            if order.isMoving {
                TextField("What should move?", text: $order.action, axis: .vertical).lineLimit(1...3)
                    .textFieldStyle(.plain).font(ClipsFont.read(14)).modifier(TypedField(isTyping: false)).padding(.top, 10)
                note("About \(order.seconds) s, as long as the sentence. The picture is made first. The movement is asked for after you saw it, with its own price.").padding(.top, 8)
            }
            VStack(alignment: .leading, spacing: 8) {
                menu("Picture by", order.pictures, $order.pictureChoice)
                if order.isMoving { menu("Movement by", order.motions, $order.motionChoice) }
                if let warning = order.warning { note(warning) }
                if let failure = order.servicesFailure {
                    FailureInline(failure.report("Read your services"), form: .compact, identifier: "clips-services-failure") { order.readServices() }
                } else if order.pictures == nil { note("Reading your services") }
            }
            .padding(.top, 14)
            Group {
                if case .failed(let failure) = order.state, order.stop(limit: model.studio?.limit) == nil {
                    FailureInline(failure.report("Ask the price"), form: .compact, identifier: "clips-price-failure") { model.askPrice(of: order) }
                } else {
                    Text(verbatim: line).font(ClipsFont.read(13.5)).foregroundStyle(skin(isLoud ? .warning : .second)).fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 38, alignment: .topLeading).padding(.top, 14)
            HStack(spacing: 10) {
                Spacer(minLength: 0)
                Button("Not now") { model.closeSheet() }.buttonStyle(.clipsKey(.plain, .panel)).keyboardShortcut(.cancelAction)
                key
            }
            .padding(.top, 12)
        }
        .padding(26)
        .frame(width: 520)
        .background(skin(.window))
        .foregroundStyle(skin(.text))
        .onAppear { isTyping = true }
    }

    @ViewBuilder private var key: some View {
        if case .priced(let bill) = order.state {
            Button(bill.maxUsd > 0 ? "Pay \(StudioRow.dollars(bill.maxUsd))" : "Use my plan") { model.pay(order) }
                .buttonStyle(.clipsKey(.main, .panel)).monospacedDigit().disabled(order.refusal(bill, limit: model.studio?.limit) != nil)
        } else {
            Button(order.isAsking ? "Asking" : "See the price") { model.askPrice(of: order) }
                .buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction)
                .disabled(!order.canAsk || order.isAsking || order.stop(limit: model.studio?.limit) != nil)
        }
    }

    private var isLoud: Bool {
        if order.stop(limit: model.studio?.limit) != nil { return true }
        if case .failed = order.state { return true }
        if case .priced(let bill) = order.state { return order.refusal(bill, limit: model.studio?.limit) != nil }
        return false
    }

    private var line: String {
        if let stop = order.stop(limit: model.studio?.limit) { return order.isLimit(model.studio?.limit) ? "\(stop) \(Self.raise)" : stop }
        switch order.state {
        case .typing: return "You see the price before anything is sent."
        case .asking: return "Working out the price. Nothing is sent."
        case .said(let words): return words
        case .failed(let failure): return "\(failure.sentence) \(failure.detail)"
        case .priced(let bill):
            if let refusal = order.refusal(bill, limit: model.studio?.limit) { return "\(refusal) Nothing is ordered. \(Self.raise)" }
            let plan = bill.quotaAccounts.isEmpty ? "" : " It uses your plan at \(bill.quotaAccounts.joined(separator: ", "))."
            let price = bill.maxUsd > 0 ? ", \(StudioRow.dollars(bill.maxUsd)) at most" : ""
            return "\(Plural.count(bill.parts.count, "part"))\(price).\(plan) Nothing is sent before you press the key."
        }
    }

    private static let raise = "You raise it in a terminal: tools ai media limit <dollars>."

    private func menu(_ title: String, _ row: ClipsWho.Row?, _ chosen: Binding<String?>) -> some View {
        Picker(title, selection: chosen) {
            if let row, row.choices.isEmpty { Text("None of your services does it").tag(String?.none) }
            ForEach(row?.choices ?? []) { Text(verbatim: "\($0.name), \($0.price)").tag(Optional($0.id)) }
        }
        .disabled((row?.choices.isEmpty ?? true))
    }

    private func note(_ words: String) -> some View { Text(verbatim: words).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
}
