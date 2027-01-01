import Foundation
import Observation

/// "Let a service make it": the words of a picture, who makes it out of the catalogue, its price, and only then the yes.
extension StudioModel {
    var canOrderPictures: Bool { can(ClipsAPI.StudioSet.name) && can(ClipsAPI.StudioMake.name) && can(ClipsAPI.StudioYes.name) && can(ClipsAPI.WhoGet.name) }

    func orderPicture(_ id: String) {
        guard canOrderPictures else { return tell(.init(.newerService("Made pictures"))) }
        guard writing == nil, let studio, let scene = studio.video.scenes.first(where: { $0.id == id }) else { return }
        choose(id)
        draft = nil
        HubMainBusy.measure("clips.studio.orderSheet")
        let spoken = studio.needs.first { $0.scene == id && $0.part == "voice" }?.seconds
        let order = PictureOrder(backend: backend, scene: scene, seconds: Int((spoken ?? max(1.2, Double(scene.say.split(separator: " ").count) / 2.7)).rounded(.up)),
                                 mayMake: studio.video.series.rules?.madePictures != "never")
        sheet = .make(order)
        order.readServices()
    }

    /// The Esc key and "Not now". A picture that was asked a price for and not ordered leaves no trace in the shot.
    func closeSheet() {
        if case .make(let order) = sheet { takeBack(order) }
        sheet = nil
    }

    /// Every step that asking for a price made, also when the words were changed and asked for again.
    private func takeBack(_ order: PictureOrder) {
        guard !order.isOrdered, let first = order.firstStep else { return }
        order.firstStep = nil
        while stepCount > first, undoTitle == "Undo \(Self.orderStep)" { undo() }
    }

    static let orderStep = "Let a Service Make It"

    /// Puts the words into the shot and asks what it costs. Nothing that costs is sent.
    func askPrice(of order: PictureOrder) {
        guard let id = openId, order.canAsk, !order.isAsking else { return }
        order.begin()
        HubMainBusy.measure("clips.studio.price")
        Task {
            do {
                await settled()
                let span = HubPerf.begin("clips.studio.price", order.scene, awaits: true)
                defer { span.end() }
                guard let now = studio, openId == id else { return }
                let answer = try await backend.call(ClipsAPI.StudioSet.self, .init(videoId: id, revision: now.video.revision, change: .init(makers: order.makers)))
                take(answer)
                let see = order.see
                let count = stepCount
                change(Self.orderStep) { scenes in scenes.map { $0.id == order.scene ? $0.showing(see, shot: order.shot) : $0 } }
                if stepCount > count, order.firstStep == nil { order.firstStep = count }
                await settled()
                // The sheet was closed while the words were on their way.
                guard case .make(let open) = sheet, open === order else { return takeBack(order) }
                let made = try await backend.call(ClipsAPI.StudioMake.self, .init(videoId: id, only: [order.scene]))
                wait(for: made.jobs)
                guard openId == id else { return }
                if let bill = made.bill {
                    order.answer(bill)
                } else {
                    await readVideo()
                    let part = "\(order.shot)/\(order.isMoving ? "motion" : "picture")"
                    let needs = studio?.needs.filter { $0.scene == order.scene && $0.part.hasPrefix("\(order.shot)/") } ?? []
                    let need = needs.first { $0.part == part } ?? needs.first
                    order.isOrdered = need?.state == "have" || need?.state == "working" || need?.state == "to-make"
                    order.answer(order.isOrdered ? "It costs nothing. It is being made or is there already." : need?.why ?? "The service cannot be asked for this.")
                }
            } catch {
                order.answer(ClipsService.failure(error, of: ClipsAPI.StudioMake.name))
            }
        }
    }

    /// Only the key with the price calls this.
    func pay(_ order: PictureOrder) {
        guard case .priced(let bill) = order.state, order.refusal(bill, limit: studio?.limit) == nil, let id = openId, !isAsking else { return }
        order.isOrdered = true
        sheet = nil
        HubMainBusy.measure("clips.studio.payPicture")
        start(ClipsAPI.StudioYes.name) { [self] in try await backend.call(ClipsAPI.StudioYes.self, .init(videoId: id, fingerprint: bill.fingerprint, only: [order.scene])).jobs }
    }
}

@MainActor
@Observable
final class PictureOrder {
    enum State: Equatable {
        case typing
        case asking
        case priced(ClipsAPI.StudioMake.Bill)
        case said(String)
        case failed(ClipsFailure)
    }

    let scene: String
    let say: String
    let shots: [String]
    var shot: String
    /// The length of a movement: as long as its sentence.
    let seconds: Int
    /// This kind of video takes made pictures.
    let mayMake: Bool
    var isMoving = false { didSet { if oldValue != isMoving { state = .typing } } }
    var words = "" { didSet { if oldValue != words { state = .typing } } }
    var action = "" { didSet { if oldValue != action { state = .typing } } }
    var pictureChoice: String? { didSet { if oldValue != pictureChoice { state = .typing } } }
    var motionChoice: String? { didSet { if oldValue != motionChoice { state = .typing } } }
    private(set) var pictures: ClipsWho.Row?
    private(set) var motions: ClipsWho.Row?
    private(set) var servicesFailure: ClipsFailure?
    private(set) var state = State.typing
    /// The steps before the first price. A close without an order takes back what came after.
    @ObservationIgnored var firstStep: Int?
    @ObservationIgnored var isOrdered = false
    @ObservationIgnored private let backend: ClipsBackend

    init(backend: ClipsBackend, scene: StudioScene, seconds: Int, mayMake: Bool) {
        self.backend = backend
        self.scene = scene.id
        say = scene.say
        shots = scene.shotIds
        shot = scene.shotIds.first ?? "a"
        self.seconds = seconds
        self.mayMake = mayMake
        if let see = scene.shots.first, ["made", "motion"].contains(see["from"]?.string ?? "") {
            words = see["words"]?.string ?? ""
            action = see["action"]?.string ?? ""
            isMoving = see["from"]?.string == "motion"
        }
    }

    func readServices() {
        Task {
            do {
                let span = HubPerf.begin("clips.studio.services", awaits: true)
                defer { span.end() }
                let who = try await backend.call(ClipsAPI.WhoGet.self, .init())
                pictures = who.rows.first { $0.job == "pictures" }
                motions = who.rows.first { $0.job == "motion" }
                pictureChoice = pictures?.now?.id ?? pictures?.choices.first?.id
                motionChoice = motions?.now?.id ?? motions?.choices.first?.id
                servicesFailure = nil
            } catch {
                servicesFailure = ClipsService.failure(error, of: ClipsAPI.WhoGet.name)
            }
        }
    }

    private func choice(_ id: String?, of row: ClipsWho.Row?) -> ClipsWho.Choice? { row?.choices.first { $0.id == id } }
    var picture: ClipsWho.Choice? { choice(pictureChoice, of: pictures) }
    var motion: ClipsWho.Choice? { choice(motionChoice, of: motions) }

    /// Why nothing can be asked of a service now, with the limit of the person as it is.
    func stop(limit: ClipsStudio.Limit?) -> String? {
        if !mayMake { return "This kind of video takes no made pictures." }
        guard pictures != nil else { return nil }
        if picture == nil { return pictures?.why ?? "None of your AI accounts makes pictures." }
        if isMoving, motion == nil { return motions?.why ?? "None of your AI accounts makes moving pictures." }
        let paid = [picture, isMoving ? motion : nil].compactMap { $0 }.contains { $0.costs == .money }
        guard paid, let limit, limit.usd - limit.heldUsd <= 0 else { return nil }
        return limit.usd > 0 ? "Off, because your spending limit is used up." : "Off, because your spending limit is $0."
    }

    /// Why the bill on the sheet cannot be paid.
    func refusal(_ bill: ClipsAPI.StudioMake.Bill, limit: ClipsStudio.Limit?) -> String? {
        if bill.parts.contains(where: { $0.costs == "money" && $0.maxUsd == nil }) { return "Nobody knows the price, so nothing is ordered." }
        guard let limit, bill.maxUsd > 0, limit.heldUsd + bill.maxUsd > limit.usd else { return nil }
        return "It is over your spending limit of \(StudioRow.dollars(limit.usd))."
    }

    var canAsk: Bool {
        !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (!isMoving || !action.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            && picture != nil && (!isMoving || motion != nil) && mayMake
    }

    var isAsking: Bool { state == .asking }
    func begin() { state = .asking }
    func answer(_ bill: ClipsAPI.StudioMake.Bill) { state = .priced(bill) }
    func answer(_ words: String) { state = .said(words) }
    func answer(_ failure: ClipsFailure) { state = .failed(failure) }

    var makers: [String: String] {
        var all = ["picture": pictureChoice ?? ""]
        if isMoving { all["motion"] = motionChoice ?? "" }
        return all
    }

    var see: ClipsJSON {
        let what = words.trimmingCharacters(in: .whitespacesAndNewlines)
        return isMoving
            ? .fields(["from": .text("motion"), "words": .text(what), "cast": .list([]), "action": .text(action.trimmingCharacters(in: .whitespacesAndNewlines))])
            : .fields(["from": .text("made"), "words": .text(what), "cast": .list([]), "move": .text("in")])
    }
}
