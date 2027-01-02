import AVFoundation
import Foundation

/// The learned voices, the voice that is being made, and the place that the window shows.
@Observable
@MainActor
final class VoicesModel {
    enum Place: Hashable { case new, recordings, settings, voice(String) }

    /// What a new voice is made from.
    enum Take: Equatable {
        case recorded(wav: Data, seconds: Double)
        case file(URL, seconds: Double?)
        /// One that the library keeps already.
        case library(VoicesState.Recording)

        var seconds: Double? {
            switch self {
            case .recorded(_, let seconds): seconds
            case .file(_, let seconds): seconds
            case .library(let recording): recording.seconds
            }
        }
    }

    /// One sentence in the window: what was done, or why it was not.
    struct Note: Equatable {
        var words: String
        var isProblem = false
        /// An action that failed: there is more to read than its sentence.
        var failure: FailureReport?
    }

    private static let languageKey = "voices.language"
    private static let deviceKey = "voices.microphone"
    static let takeName = "take"

    private(set) var state: VoicesState?
    private(set) var loadFailure: FailureReport?
    /// Nil until the first answer: the newest voice, or a new one when there is none.
    var place: Place?

    // A new voice.
    var name = ""
    var language: VoicesState.Language { didSet { defaults.set(language.rawValue, forKey: Self.languageKey) } }
    var ways: Set<VoicesState.Way> = []
    var consent: VoiceConsent?
    private(set) var take: Take?
    private(set) var learning: VoicesState.Learning?
    /// This window waits for the answer, so its process has to stay until the voice is made.
    private(set) var isMaking = false
    private(set) var isStopping = false
    var newNote: Note?
    /// He read the sentences above when he recorded, so they are the text of the recording.
    var readAloud = false

    // The voice from meetings.
    private(set) var showsMeetings = false
    private(set) var isCollecting = false
    private(set) var meetings: VoicesState.MeetingPeople?

    // A yes that is asked before something goes to a service.
    struct SendAsk: Equatable {
        enum After: Equatable { case make, play(voice: String, wake: Bool) }
        var questions: [SendQuestion]
        let after: After
    }

    /// The card that stands in place of the key that was pressed. Nil: nothing is asked.
    private(set) var sendAsk: SendAsk?
    @ObservationIgnored private var isAnswering = false

    // A part of a model.
    private(set) var loading: VoicesState.Loading?
    /// This window waits for the load, so its process has to stay until it ends.
    private(set) var isLoading = false

    // A copy for a rented GPU.
    /// The sheet that asks for the copy.
    struct CopySheet: Identifiable, Equatable {
        /// The voice that is copied.
        let id: String
        let plan: GpuCopyPlan
        var name: String
        var isMaking = false
        var note: Note?
    }

    /// The open sheet. It opens with its whole content: a sheet that changed while it slid in, when a program asked at the same
    /// time what is under the pointer, sent SwiftUI round in circles and the window hung.
    var copySheet: CopySheet?
    /// The voice whose copy is being looked up, before the sheet opens.
    private(set) var asksCopy: String?
    /// Why the sheet did not open. It stands beside the button.
    private(set) var copyNote: Note?
    /// The rented GPU that starts now; `name` is the id of the copy.
    private(set) var waking: VoicesState.Learning?
    /// The copy that this window plays or wakes, so its button says so.
    private(set) var playingRented: String?
    @ObservationIgnored private var sleepWatch: Task<Void, Never>?

    // The microphone.
    /// The UID of the one that he chose. Nil: the one of the Mac.
    var microphone: String? { didSet { defaults.set(microphone, forKey: Self.deviceKey) } }

    // A voice that is there.
    var sentence = ""
    var spokenLanguage: VoicesState.Language = .en
    /// What the voice on the page can be asked for in the sentence.
    private(set) var cues: [SpeechCue] = []
    /// Why the menus of the cues are not there. The voice speaks without them too.
    private(set) var cuesFailure: FailureReport?
    @ObservationIgnored private var knownCues: [String: [SpeechCue]] = [:]
    private(set) var isSpeaking = false
    var voiceNote: Note?
    private(set) var busyProfiles: Set<String> = []
    private(set) var isBusy = false

    let recorder: VoiceRecorder
    let player = VoicePlayer()
    @ObservationIgnored let client: any VoicesClient
    @ObservationIgnored private let source: any CompanionAudioSource
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var chosenWays = false
    @ObservationIgnored private var reading = 0
    /// Grows with each recording and each chosen file, so an older recording that is still turned into a file comes too late.
    @ObservationIgnored private var taking = 0
    /// Runs when the voice is made, or not made, and when a load ends. The window that was closed in the meantime ends the process here.
    @ObservationIgnored var madeOrNot: () -> Void = {}

    init(client: any VoicesClient, source: (any CompanionAudioSource)? = nil, defaults: UserDefaults = .standard) {
        let source = source ?? CompanionMicSource()
        self.client = client
        self.source = source
        self.defaults = defaults
        recorder = VoiceRecorder(source: source)
        language = defaults.string(forKey: Self.languageKey).flatMap(VoicesState.Language.init(rawValue:)) ?? .preferred()
        microphone = defaults.string(forKey: Self.deviceKey)
    }

    // MARK: - Reading

    func start() {
        Task { await read() }
        Task {
            while !Task.isCancelled {
                await client.listen(.init(changed: { [weak self] in await self?.read() }, learning: { [weak self] in self?.show($0) }, loading: { [weak self] in self?.show($0) }, waking: { [weak self] in self?.waking = $0 }))
                // The connection ended. The next one can start the service, so it waits until somebody can see the window.
                try? await Task.sleep(for: .seconds(5))
                while !isSeen { try? await Task.sleep(for: .seconds(1)) }
                await read()
            }
        }
    }

    /// Whether somebody can see the window. The face sets it.
    @ObservationIgnored var isSeen = true

    func read() async {
        reading += 1
        let turn = reading, span = HubPerf.begin("voices.read", awaits: true)
        defer { span.end() }
        do {
            let answer = try await client.state(meetings: showsMeetings && meetings == nil)
            // A later question has a newer answer.
            guard turn == reading else { return }
            if let read = answer.meetings { meetings = read }
            take(state: answer)
        } catch {
            guard turn == reading, state == nil else { return }
            loadFailure = report(error, outcome: "The voices did not load", action: "Read the learned voices")
        }
    }

    /// A voice can be made from a terminal too. When that ends, the next one can be stopped again.
    private func show(_ now: VoicesState.Learning?) {
        learning = now
        endStopping()
    }

    private func show(_ now: VoicesState.Loading?) {
        loading = now
        endStopping()
    }

    private func endStopping() { if learning == nil, loading == nil, !isMaking, !isLoading { isStopping = false } }

    private func take(state answer: VoicesState) {
        let isFirst = state == nil
        (state, loadFailure) = (answer, nil)
        // An answer from before the work of this window began knows nothing of it.
        show(answer.learning ?? (isMaking ? learning : nil))
        show(answer.loading ?? (isLoading ? loading : nil))
        waking = answer.waking ?? (playingRented == nil ? nil : waking)
        watchSleep(answer.voices)
        // A way that sends the recording away is chosen by a person only.
        if !chosenWays, let first = answer.ways.first(where: { $0.why == nil && $0.sendsTo == nil }) { ways = [first.id] }
        ways.formIntersection(answer.ways.filter { $0.why == nil }.map(\.id))
        if case .voice(let id) = place, !answer.voices.contains(where: { $0.id == id }) { place = nil }
        if place == nil { go(answer.voices.first.map { .voice($0.id) } ?? .new) } else if isFirst { showVoice() }
    }

    func go(_ next: Place) {
        guard place != next else { return }
        player.stop()
        // A sentence about one page says nothing on another one.
        (place, voiceNote, copyNote, sendAsk) = (next, nil, nil, nil)
        showVoice()
    }

    /// A window that opens on a voice knows it only with the first answer.
    private func showVoice() {
        guard let voice else { return }
        (voiceNote, spokenLanguage) = (nil, voice.languageCode)
        sentence = state?.reading(in: voice.languageCode)?.sample ?? ""
        Task { await readCues(of: voice) }
    }

    /// Voices of one model can all be asked for the same.
    private func readCues(of voice: VoicesState.Voice) async {
        let speaker = "\(voice.provider) \(voice.model)"
        (cues, cuesFailure) = (knownCues[speaker] ?? [], nil)
        guard voice.canListen, knownCues[speaker] == nil else { return }
        do {
            let answer = try await client.cues(of: voice)
            knownCues[speaker] = answer
            if self.voice?.id == voice.id { cues = answer }
        } catch {
            guard self.voice?.id == voice.id else { return }
            cuesFailure = report(error, outcome: "The pauses and moods of this voice did not load", action: "Read what a voice can be asked for")
        }
    }

    func readCuesAgain() async {
        if let voice { await readCues(of: voice) }
    }

    var voice: VoicesState.Voice? {
        guard case .voice(let id) = place else { return nil }
        return state?.voices.first { $0.id == id }
    }

    // MARK: - The recording

    /// Only his press gets here. The permission question of macOS comes before the microphone opens.
    func record() async {
        guard let speech = state?.speech, !recorder.isRecording, !isMaking else { return }
        player.stop()
        newNote = nil
        let need = PermissionNeed(.microphone, reason: "The recording of your voice is made with the microphone. It stays in memory until you make the voice.")
        guard await PermissionCenter.shared.ensure(need) else { return }
        beginRecording(speech)
    }

    func beginRecording(_ speech: VoicesState.Speech) {
        if let mic = source as? CompanionMicSource { (mic.device, mic.avoidBluetooth) = (microphone, microphone == nil) }
        do {
            try recorder.start(atMost: speech.atMost) { [weak self] in Task { await self?.endRecording() } }
            taking += 1
            (take, readAloud, sendAsk) = (nil, false, nil)
        } catch {
            newNote = failed(error, "The microphone did not start", "Record a voice")
        }
    }

    func endRecording() async {
        guard let speech = state?.speech else { return }
        let turn = taking
        do {
            guard let made = try await recorder.finish(atMost: speech.atMost), turn == taking else { return }
            take = .recorded(wav: made.wav, seconds: made.seconds)
            if made.seconds < speech.atLeast {
                newNote = Note(words: "The voice needs at least \(Int(speech.atLeast)) seconds of speech. Record it again.", isProblem: true)
            }
        } catch {
            guard turn == taking else { return }
            newNote = failed(error, "The recording was not kept", "Record a voice")
        }
    }

    func take(file: URL) {
        guard !isMaking else { return }
        taking += 1
        recorder.cancel()
        player.stop()
        (take, newNote, sendAsk) = (.file(file, seconds: nil), nil, nil)
        Task {
            let length = try? await AVURLAsset(url: file).load(.duration).seconds
            guard case .file(file, _) = take else { return }
            take = .file(file, seconds: length.flatMap { $0.isFinite && $0 > 0 ? $0 : nil })
        }
    }

    func dropTake() {
        taking += 1
        recorder.cancel()
        player.stop()
        (take, newNote, sendAsk) = (nil, nil, nil)
    }

    func playTake() {
        guard player.playing != Self.takeName else { return player.stop() }
        switch take {
        case .recorded(let wav, _):
            do { try player.play(wav, as: Self.takeName) } catch { newNote = failed(error, "The recording cannot be played", "Play the recording") }
        case .file(let file, _): player.play(file, as: Self.takeName)
        case .library(let recording): player.play(URL(fileURLWithPath: recording.path), as: Self.takeName)
        case nil: break
        }
    }

    // MARK: - The library of recordings

    /// A press on "From your meetings": who has a voice sample there.
    func showMeetings() async {
        showsMeetings = true
        await read()
    }

    /// Takes his own voice out of the meetings into the library, and makes it the recording of the new voice.
    func collectFromMeetings() async {
        guard !isCollecting, !isMaking, !recorder.isRecording else { return }
        player.stop()
        (isCollecting, newNote) = (true, nil)
        defer { isCollecting = false }
        let span = HubPerf.begin("voices.collect", awaits: true)
        defer { span.end() }
        do {
            let collected = try await client.collectFromMeetings(language: language)
            await read()
            guard let recording = state?.recordings.first(where: { $0.id == collected.id }) else { return }
            choose(recording)
        } catch {
            newNote = failed(error, "Your voice was not taken out of the meetings", "Take your voice from meetings")
        }
    }

    /// The recording becomes the one of the new voice. Whose voice it is, is asked for this voice again.
    func choose(_ recording: VoicesState.Recording) {
        guard !isMaking else { return }
        taking += 1
        recorder.cancel()
        player.stop()
        (take, newNote, consent, language, readAloud) = (.library(recording), nil, nil, recording.languageCode, false)
        sendAsk = nil
        if name.trimmingCharacters(in: .whitespaces).isEmpty { name = recording.person }
    }

    func learn(from recording: VoicesState.Recording) {
        choose(recording)
        go(.new)
    }

    func play(_ recording: VoicesState.Recording) {
        guard player.playing != recording.id else { return player.stop() }
        player.play(URL(fileURLWithPath: recording.path), as: recording.id)
    }

    func remove(_ recording: VoicesState.Recording) async {
        player.stop()
        if case .library(let taken) = take, taken.id == recording.id { dropTake() }
        await act("The recording was not removed", "Remove a recording") { try await self.client.removeRecording(recording.id) }
    }

    // MARK: - Making the voice

    func choose(_ way: VoicesState.Way, on: Bool) {
        (chosenWays, sendAsk) = (true, nil)
        if on { ways.insert(way) } else { ways.remove(way) }
    }

    var chosen: [VoicesState.WayRow] {
        (state?.ways ?? []).filter { ways.contains($0.id) && $0.why == nil }
    }

    /// The key says what it does: what it loads, and where the recording goes.
    var makeTitle: String {
        if let site = chosen.compactMap(\.sendsTo).first { return "Send to \(site) and make the voice" }
        // Two ways of this Mac share files, so the larger one is what really comes.
        if let most = chosen.compactMap(\.missing).max(by: { $0.bytes < $1.bytes }) { return "Load \(most.size) and make the voice" }
        return "Make the voice"
    }

    /// The first thing that is missing, in the order of the page. Nil: the voice can be made.
    var stillNeeds: String? {
        guard let state else { return "" }
        if learning != nil { return "" }
        if let loading { return "Wait until “\(loading.title)” is loaded." }
        if recorder.isRecording { return "Stop the recording first." }
        guard let take else { return "Record your voice, or choose a recording." }
        if let seconds = take.seconds, seconds < state.speech.atLeast { return "The recording needs at least \(Int(state.speech.atLeast)) seconds of speech." }
        if name.trimmingCharacters(in: .whitespaces).isEmpty { return "Give the voice a name." }
        if chosen.isEmpty { return "Choose at least one way." }
        return consent == nil ? "Say whose voice it is." : nil
    }

    func make() async {
        guard stillNeeds == nil, !isMaking, let take, let consent else { return }
        let title = name.trimmingCharacters(in: .whitespaces)
        player.stop()
        guard await mayMake(take, named: title, consent: consent) else { return }
        (isMaking, isStopping, newNote) = (true, false, nil)
        learning = .init(name: title, words: "Looking at the recording", share: nil)
        var written: URL?
        defer {
            if let written { try? FileManager.default.removeItem(at: written) }
            (isMaking, isStopping, learning) = (false, false, nil)
            madeOrNot()
        }
        let span = HubPerf.begin("voices.learn", awaits: true)
        defer { span.end() }
        do {
            let path: String
            var from: String?
            var isFromMicrophone = false
            switch take {
            case .library(let recording):
                path = recording.path
                from = recording.id
            case .file(let file, _): path = file.path
            case .recorded(let wav, _):
                isFromMicrophone = true
                let file = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).wav")
                written = file
                guard FileManager.default.createFile(atPath: file.path, contents: wav, attributes: [.posixPermissions: 0o600]) else {
                    throw AreaAnswer.Refusal(message: "The recording could not be handed over: the folder for temporary files cannot be written.")
                }
                path = file.path
            }
            let made = try await client.learn(.init(
                recording: path, name: title, language: language, ways: chosen, consent: consent, from: from,
                isFromMicrophone: isFromMicrophone, readAloud: isFromMicrophone && readAloud))
            await read()
            let failed = made.failed.map(\.why).joined(separator: " ")
            guard let first = made.voices.first else {
                newNote = failed.isEmpty ? Note(words: "No voice was made.", isProblem: true) : self.failed(failed, Self.notMade, Self.making)
                return
            }
            (self.take, self.consent, name) = (nil, nil, "")
            go(.voice(first.id))
            if !failed.isEmpty { voiceNote = self.failed(failed, "Another way did not work", Self.making) }
        } catch {
            newNote = isStopping ? Note(words: "You stopped it. No voice was made.") : failed(error, Self.notMade, Self.making)
        }
    }

    /// False: a yes is asked first, or it could not be asked. A take that this window recorded is new, so nothing asks about it.
    private func mayMake(_ take: Take, named title: String, consent: VoiceConsent) async -> Bool {
        let path: String
        var from: String?
        switch take {
        case .recorded: return true
        case .file(let file, _): path = file.path
        case .library(let recording): (path, from) = (recording.path, recording.id)
        }
        guard chosen.contains(where: { $0.sendsTo != nil }) else { return true }
        let turn = taking
        do {
            let questions = try await client.sendQuestions(for: .init(
                recording: path, name: title, language: language, ways: chosen, consent: consent, from: from))
            guard turn == taking else { return false }
            guard !questions.isEmpty else { return true }
            (sendAsk, newNote) = (.init(questions: questions, after: .make), nil)
        } catch {
            newNote = failed(error, Self.notMade, Self.making)
        }
        return false
    }

    // MARK: - The yes before something goes

    /// "Send it to …": the yes is stored, and the action that waited goes on.
    func sendIt() async {
        guard let ask = sendAsk, let question = ask.questions.first, !isAnswering else { return }
        isAnswering = true
        defer { isAnswering = false }
        do {
            try await client.allowSend(question)
        } catch {
            let note = failed(error, "Your yes was not saved", "Allow a recording to go to a service")
            if ask.after == .make { newNote = note } else { voiceNote = note }
            return
        }
        guard sendAsk == ask else { return }
        var rest = ask
        rest.questions.removeFirst()
        if !rest.questions.isEmpty {
            sendAsk = rest
            return
        }
        sendAsk = nil
        switch ask.after {
        case .make: await make()
        case .play(let id, let wake):
            if let voice, voice.id == id { await playRented(voice, wake: wake) }
        }
    }

    /// "Keep it here": nothing leaves, and the recording stays chosen.
    func keepItHere() { sendAsk = nil }

    func takeBack(_ send: VoicesState.Send, subject: String, id: String) async {
        await act("The yes was not taken back", "Take back where a recording may go") { try await self.client.takeBack(send, subject: subject, id: id) }
    }

    static let notMade = "The voice was not made", making = "Make a voice from a recording"

    /// For the end of the app. False: it did not stop, or not in the time that an app may take to end, so the recording that
    /// was handed over is still on the disk.
    func endMaking(within limit: Duration = .seconds(10)) async -> Bool {
        let end = ContinuousClock.now + limit
        // The service may answer the stop late too, so nobody waits for that answer by itself.
        Task { if isLoading { await stopLoading() } else { await stopMaking() } }
        repeat { try? await Task.sleep(for: .milliseconds(50)) } while (isMaking || isLoading) && isStopping && ContinuousClock.now < end
        // Of a load nothing is left behind, so it never keeps the app.
        return !isMaking
    }

    func stopMaking() async {
        guard learning != nil || isMaking, !isStopping else { return }
        isStopping = true
        do { try await client.stop() } catch {
            isStopping = false
            newNote = failed(error, "It did not stop", "Stop making the voice")
        }
    }

    // MARK: - The parts of a model

    func load(_ part: VoicesState.Model.Part, of owner: VoicesState.Model) async {
        guard loading == nil, learning == nil, !isLoading, !isMaking else { return }
        (isLoading, isStopping, voiceNote) = (true, false, nil)
        loading = .init(model: owner.id, part: part.id, title: part.title, words: "Loading", share: nil)
        defer {
            (isLoading, isStopping, loading) = (false, false, nil)
            madeOrNot()
        }
        let span = HubPerf.begin("voices.load", awaits: true)
        defer { span.end() }
        do { try await client.load(part, of: owner) } catch {
            voiceNote = isStopping ? Note(words: "You stopped it. Nothing was loaded.") : failed(error, "“\(part.title)” was not loaded", "Load a part of a voice model")
        }
        await read()
    }

    func stopLoading() async {
        guard loading != nil, !isStopping else { return }
        isStopping = true
        do { try await client.stop() } catch {
            isStopping = false
            voiceNote = failed(error, "It did not stop", "Stop loading a part of a voice model")
        }
    }

    func remove(_ part: VoicesState.Model.Part, of owner: VoicesState.Model) async {
        await act("“\(part.title)” was not removed", "Remove a part of a voice model") { try await self.client.remove(part, of: owner) }
    }

    func choose(_ part: VoicesState.Model.Part, of owner: VoicesState.Model, on: Bool) async {
        await act("The voices speak as before", "Choose the sound of the voices") { try await self.client.choose(part, of: owner, on: on) }
    }

    // MARK: - A voice that is there

    func listen() async {
        guard let voice, !isSpeaking else { return }
        guard player.playing != voice.id else { return player.stop() }
        (isSpeaking, voiceNote) = (true, nil)
        defer { isSpeaking = false }
        let span = HubPerf.begin("voices.sample", awaits: true)
        defer { span.end() }
        do {
            let text = sentence.trimmingCharacters(in: .whitespacesAndNewlines)
            let sample = try await client.sample(id: voice.id, text: text.isEmpty ? nil : text, language: spokenLanguage)
            guard self.voice?.id == voice.id else { return }
            if let note = sample.note { voiceNote = Note(words: note) }
            player.play(URL(fileURLWithPath: sample.path), as: voice.id)
        } catch {
            if self.voice?.id == voice.id { voiceNote = failed(error, "The voice did not speak", "Listen to a learned voice") }
        }
    }

    /// A sentence that he typed stays. Only the ready one changes with the language.
    func speak(in next: VoicesState.Language) {
        if sentence == state?.reading(in: spokenLanguage)?.sample, let ready = state?.reading(in: next)?.sample { sentence = ready }
        spokenLanguage = next
    }

    func use(_ voice: VoicesState.Voice, for profile: VoicesState.Profile, on: Bool) async {
        guard busyProfiles.insert(profile.app).inserted else { return }
        defer { busyProfiles.remove(profile.app) }
        await act("The profile keeps its voice", "Choose who speaks for \(profile.app)") { try await self.client.use(on ? voice.id : nil, for: profile.app) }
    }

    func forget(_ voice: VoicesState.Voice) async {
        player.stop()
        await act("The voice was not forgotten", "Forget a learned voice") { try await self.client.forget(voice.id) }
    }

    func set(_ service: VoicesState.Service, on: Bool) async {
        await act("The service was not changed", "Turn a voice service on or off") { try await self.client.set(service, on: on) }
    }

    /// The page shows what the service holds, so a refused change goes back by itself.
    private func act(_ outcome: String, _ action: String, _ change: @escaping () async throws -> Void) async {
        let note: ReferenceWritableKeyPath<VoicesModel, Note?> = place == .new ? \.newNote : \.voiceNote
        isBusy = true
        defer { isBusy = false }
        do {
            try await change()
            self[keyPath: note] = nil
        } catch {
            self[keyPath: note] = failed(error, outcome, action)
        }
        await read()
    }

    private func failed(_ error: Error, _ outcome: String, _ action: String) -> Note { failed(error.localizedDescription, outcome, action) }

    func failed(_ why: String, _ outcome: String, _ action: String) -> Note {
        let report = FailureReport.unexpected(why, outcome: outcome, action: action, area: "voices", app: .launch)
        return Note(words: report.headline, isProblem: true, failure: report)
    }

    private func report(_ error: Error, outcome: String, action: String) -> FailureReport {
        .unexpected(error.localizedDescription, outcome: outcome, action: action, area: "voices")
    }

    // MARK: - A copy for a rented GPU

    func askCopy(_ voice: VoicesState.Voice) async {
        guard asksCopy == nil else { return }
        (asksCopy, copyNote) = (voice.id, nil)
        defer { asksCopy = nil }
        do {
            let plan = try await client.gpuCopyPlan(voice.id)
            guard self.voice?.id == voice.id else { return }
            copySheet = CopySheet(id: voice.id, plan: plan, name: plan.name)
        } catch {
            guard self.voice?.id == voice.id else { return }
            copyNote = failed(error, "The voice cannot be copied", "Copy a voice to a rented GPU")
        }
    }

    /// The press of a person: the service refuses an agent.
    func makeCopy() async {
        guard let sheet = copySheet, !sheet.isMaking else { return }
        let name = sheet.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        copySheet?.isMaking = true
        copySheet?.note = nil
        do {
            if let send = sheet.plan.send { try await client.allowSend(send) }
            let made = try await client.copyToGpu(sheet.id, name: name, sendsTo: sheet.plan.site)
            copySheet = nil
            await read()
            go(.voice(made.id))
        } catch {
            copySheet?.isMaking = false
            copySheet?.note = failed(error, "The copy was not made", "Copy a voice to a rented GPU")
        }
    }

    /// Without `wake` nothing starts: a sleeping GPU leaves the voice of this Mac to speak.
    func playRented(_ voice: VoicesState.Voice, wake: Bool) async {
        guard playingRented == nil else { return }
        guard wake || player.playing != voice.id else { return player.stop() }
        player.stop()
        (playingRented, voiceNote, sendAsk) = (voice.id, nil, nil)
        defer { (playingRented, waking) = (nil, nil) }
        do {
            let questions = try await client.sendQuestions(voice: voice.id)
            if !questions.isEmpty {
                if self.voice?.id == voice.id { sendAsk = .init(questions: questions, after: .play(voice: voice.id, wake: wake)) }
                return
            }
            let text = sentence.trimmingCharacters(in: .whitespacesAndNewlines)
            let played = try await client.playRented(voice.id, wake: wake, text: text.isEmpty ? nil : text, language: spokenLanguage)
            await read()
            guard self.voice?.id == voice.id else { return }
            let words = [played.line, played.note].compactMap(\.self).joined(separator: " ")
            if !words.isEmpty { voiceNote = Note(words: words) }
            player.play(URL(fileURLWithPath: played.path), as: voice.id)
        } catch {
            if self.voice?.id == voice.id { voiceNote = failed(error, wake ? "The rented GPU did not speak" : "The voice did not speak", "Play a copy on a rented GPU") }
            await read()
        }
    }

    func stopRented() async {
        do { try await client.stopRented() } catch { voiceNote = failed(error, "It was not stopped", "Stop a rented GPU") }
    }

    /// An awake GPU falls asleep by itself and the service says nothing then, so the window reads again at that time.
    private func watchSleep(_ voices: [VoicesState.Voice]) {
        sleepWatch?.cancel()
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let next = voices.compactMap({ $0.rented?.awakeUntil.flatMap(format.date(from:)) }).min() else { return }
        let seconds = max(next.timeIntervalSinceNow, 0) + 1
        sleepWatch = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            // A window that nobody sees reads when it is seen again.
            while !Task.isCancelled, self?.isSeen == false { try? await Task.sleep(for: .seconds(1)) }
            if !Task.isCancelled { await self?.read() }
        }
    }

    // MARK: - Pictures

    func pretend(waking now: VoicesState.Learning) { (waking, playingRented) = (now, now.name) }

    func pretend(take: Take?, making: VoicesState.Learning? = nil, note: Note? = nil) {
        (self.take, newNote) = (take, note)
        if let making { (learning, isMaking) = (making, true) }
    }

    func pretend(loading now: VoicesState.Loading) { (loading, isLoading) = (now, true) }
}
