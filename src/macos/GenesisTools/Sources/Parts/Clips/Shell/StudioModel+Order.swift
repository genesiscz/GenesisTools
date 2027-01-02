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
                                 mayMake: studio.video.series.rules?.madePictures != "never", makers: studio.video.series.makers,
                                 others: studio.video.scenes.filter { $0.id != id && $0.hasMadePicture }.count)
        sheet = .make(order)
        order.readServices()
    }

    /// The Esc key and "Not now". A picture that was asked a price for and not ordered leaves no trace in the shot.
    func closeSheet() {
        if case .make(let order) = sheet { takeBack(order) }
        sheet = nil
    }

    /// A price was asked for and nothing was ordered: the app does not go before the service of before is back.
    var owesTakeBack: Bool {
        if case .make(let order) = sheet, !order.isOrdered, order.videoId != nil, order.makersBefore != nil || order.firstStep != nil { return true }
        return takeBacksLeft > 0
    }

    func takeBackBeforeQuit() async {
        if case .make = sheet { closeSheet() }
        await takingBack?.value
    }

    /// Every step that asking for a price made, also when the words were changed and asked for again. A video that closes
    /// takes no step any more, so what the price put into its shot goes back in one save with the service.
    func takeBack(_ order: PictureOrder, isClosing: Bool = false) {
        guard !order.isOrdered, let id = order.videoId else { return }
        var shot: (before: [StudioScene], after: [StudioScene])?
        if openId == id, let first = order.firstStep {
            order.firstStep = nil
            if !isClosing {
                // Undo does nothing while Claude writes, so the loop must not wait for it.
                while writing?.kind != .write, stepCount > first, undoTitle == "Undo \(Self.orderStep)" { undo() }
            } else if first < steps.count, steps[first...].allSatisfy({ $0.title == Self.orderStep }) {
                shot = (steps[first].before, steps[steps.count - 1].after)
            }
        }
        let makers = order.makersBefore
        guard makers != nil || shot != nil else { return }
        order.makersBefore = nil
        let last = takingBack
        takeBacksLeft += 1
        takingBack = Task {
            defer { takeBacksLeft -= 1 }
            await last?.value
            await settled()
            do {
                // The video of this order can be closed by now, and another one open. Only its own things go back.
                var now = openId == id && shot == nil ? studio : nil
                if now == nil { now = try await backend.call(ClipsAPI.StudioGet.self, .init(videoId: id)) }
                guard let now else { return }
                // Somebody else changed the sentences since, so they stay.
                let scenes = shot.flatMap { now.video.scenes.map(\.content) == $0.after.map(\.content) ? $0.before.map(\.input) : nil }
                guard scenes != nil || makers != nil else { return }
                take(try await backend.call(ClipsAPI.StudioSet.self, .init(videoId: id, revision: now.video.revision, change: .init(scenes: scenes, makers: makers))))
            } catch {
                tell(.init(ClipsService.failure(error, of: ClipsAPI.StudioSet.name)))
            }
        }
    }

    static let orderStep = "Let a Service Make It"

    /// Puts the words into the shot and asks what it costs. Nothing that costs is sent.
    func askPrice(of order: PictureOrder) {
        guard let id = openId, order.canAsk, !order.isAsking else { return }
        order.videoId = id
        order.begin()
        // What the price is asked for. An answer for words, a service or a picture that were changed since is dropped.
        let asked = order.generation, see = order.see, shot = order.shot
        HubMainBusy.measure("clips.studio.price")
        Task {
            do {
                await settled()
                let span = HubPerf.begin("clips.studio.price", order.scene, awaits: true)
                defer { span.end() }
                guard let now = studio, openId == id else { return }
                if order.changesMaker {
                    let answer = try await backend.call(ClipsAPI.StudioSet.self, .init(videoId: id, revision: now.video.revision, change: .init(makers: order.makers)))
                    if order.makersBefore == nil { order.makersBefore = order.ownMakers }
                    take(answer)
                }
                // Another video opened, or the sheet was closed, while the service was changed.
                guard openId == id, case .make(let still) = sheet, still === order else { return takeBack(order) }
                guard order.generation == asked else { return }
                let count = stepCount
                change(Self.orderStep) { scenes in scenes.map { $0.id == order.scene ? $0.showing(see, shot: shot) : $0 } }
                if stepCount > count, order.firstStep == nil { order.firstStep = count }
                await settled()
                // The sheet was closed while the words were on their way.
                guard case .make(let open) = sheet, open === order else { return takeBack(order) }
                let made = try await backend.call(ClipsAPI.StudioMake.self, .init(videoId: id, only: [order.scene]))
                wait(for: made.jobs)
                guard openId == id else { return takeBack(order) }
                if let bill = made.bill {
                    guard order.generation == asked else { return }
                    order.answer(bill)
                } else {
                    await readVideo()
                    guard order.generation == asked else { return }
                    let part = "\(shot)/\(order.isMoving ? "motion" : "picture")"
                    let needs = studio?.needs.filter { $0.scene == order.scene && $0.part.hasPrefix("\(shot)/") } ?? []
                    let need = needs.first { $0.part == part } ?? needs.first
                    order.isOrdered = need?.state == "have" || need?.state == "working" || need?.state == "to-make"
                    order.answer(order.isOrdered ? "It costs nothing. It is being made or is there already." : need?.why ?? "The service cannot be asked for this.")
                }
            } catch {
                if order.generation == asked { order.answer(ClipsService.failure(error, of: ClipsAPI.StudioMake.name)) }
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
    var shot: String { didSet { if oldValue != shot { changed() } } }
    /// The length of a movement: as long as its sentence.
    let seconds: Int
    /// This kind of video takes made pictures.
    let mayMake: Bool
    /// Who makes the pictures of this video before the sheet changes it.
    private let own: ClipsStudio.Series.Makers?
    /// Other sentences with a made picture. Another service makes them again.
    let others: Int
    var isMoving = false { didSet { if oldValue != isMoving { changed() } } }
    var words = "" { didSet { if oldValue != words { changed() } } }
    var action = "" { didSet { if oldValue != action { changed() } } }
    var pictureChoice: String? { didSet { if oldValue != pictureChoice { changed() } } }
    var motionChoice: String? { didSet { if oldValue != motionChoice { changed() } } }
    /// Counts every change of what a price is asked for.
    @ObservationIgnored private(set) var generation = 0
    /// The video that the price was asked for; another one can be open by the time it has to be taken back.
    @ObservationIgnored var videoId: String?
    private(set) var pictures: ClipsWho.Row?
    private(set) var motions: ClipsWho.Row?
    private(set) var servicesFailure: ClipsFailure?
    private(set) var state = State.typing
    /// The steps before the first price. A close without an order takes back what came after.
    @ObservationIgnored var firstStep: Int?
    /// What "Not now" gives back, when a price was asked of another service.
    @ObservationIgnored var makersBefore: [String: String?]?
    @ObservationIgnored var isOrdered = false
    @ObservationIgnored private let backend: ClipsBackend

    init(backend: ClipsBackend, scene: StudioScene, seconds: Int, mayMake: Bool, makers: ClipsStudio.Series.Makers? = nil, others: Int = 0) {
        self.backend = backend
        self.scene = scene.id
        say = scene.say
        shots = scene.shotIds
        shot = scene.shotIds.first ?? "a"
        self.seconds = seconds
        self.mayMake = mayMake
        own = makers
        self.others = others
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
                pictureChoice = first(own?.picture, of: pictures)
                motionChoice = first(own?.motion, of: motions)
                servicesFailure = nil
            } catch {
                servicesFailure = ClipsService.failure(error, of: ClipsAPI.WhoGet.name)
            }
        }
    }

    /// The service of this video first, then the one under "Who does what".
    private func first(_ own: ClipsStudio.Series.Maker?, of row: ClipsWho.Row?) -> String? { choice(own?.choice, of: row)?.id ?? row?.now?.id ?? row?.choices.first?.id }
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

    /// Only the limit stands in the way, and the person can raise it.
    func isLimit(_ limit: ClipsStudio.Limit?) -> Bool { stop(limit: nil) == nil && stop(limit: limit) != nil }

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

    private func changed() {
        generation += 1
        state = .typing
    }

    var isAsking: Bool { state == .asking }
    func begin() { state = .asking }
    func answer(_ bill: ClipsAPI.StudioMake.Bill) { state = .priced(bill) }
    func answer(_ words: String) { state = .said(words) }
    func answer(_ failure: ClipsFailure) { state = .failed(failure) }

    var makers: [String: String?] {
        var all: [String: String?] = ["picture": pictureChoice]
        if isMoving { all["motion"] = motionChoice }
        return all
    }

    /// Who made them before, for the same kinds. A null gives the kind back to nobody.
    var ownMakers: [String: String?] {
        let picture: String? = own?.picture?.choice, motion: String? = own?.motion?.choice
        return ["picture": picture, "motion": motion] as [String: String?]
    }
    var changesMaker: Bool { makersBefore != nil || pictureChoice != own?.picture?.choice || (isMoving && motionChoice != own?.motion?.choice) }

    /// Another service counts for the whole video, and a picture that the old one made is made and paid again.
    var warning: String? {
        guard others > 0, let own = own?.picture?.choice, let pictureChoice, own != pictureChoice else { return nil }
        return "One service makes all pictures of a video. With another one, \(Plural.count(others, "other sentence")) \(others == 1 ? "needs" : "need") a new picture too."
    }

    var see: ClipsJSON {
        let what = words.trimmingCharacters(in: .whitespacesAndNewlines)
        return isMoving
            ? .fields(["from": .text("motion"), "words": .text(what), "cast": .list([]), "action": .text(action.trimmingCharacters(in: .whitespacesAndNewlines))])
            : .fields(["from": .text("made"), "words": .text(what), "cast": .list([]), "move": .text("in")])
    }
}
