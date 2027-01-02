import AppKit
import Carbon.HIToolbox
import Combine
import CoreAudio
import CoreGraphics
import Foundation
import UserNotifications
import os

@MainActor
public final class ClickyModel: ObservableObject {
    @Published public var preferences: ClickyPreferences { didSet { savePreferences(previous: oldValue) } }
    public let appearance: NativeSettingsAppearance
    let soundLibrary: ClickySoundLibrary
    private var librarySubscription: AnyCancellable?
    public var selectedSoundName: String { soundLibrary.active?.entry.name ?? preferences.selectedSwitch.name }
    public var selectedSoundDetail: String {
        soundLibrary.active.map { "\($0.entry.author) · \($0.entry.licence)" } ?? preferences.selectedSwitch.detail
    }
    @Published public private(set) var enabled = false
    @Published public private(set) var status = "Clicky is off"
    public private(set) var statistics: ClickyStatistics
    @Published public private(set) var statisticsLoadError: String?
    public let analytics = ClickyAnalyticsStore()
    @Published public private(set) var sleepingUntil: Date?
    @Published public private(set) var pulse = 0
    @Published public private(set) var lastPan: Float = 0
    @Published public private(set) var notificationAuthorization: UNAuthorizationStatus = .notDetermined
    @Published public private(set) var notificationBusy = false
    /// Bumped by each permission request, so a status read that started before it cannot overwrite its answer.
    private var notificationGeneration = 0
    public var notificationStatus: String {
        switch notificationAuthorization {
        case .authorized, .provisional, .ephemeral: return "Allowed"
        case .denied: return "Blocked in System Settings"
        case .notDetermined: return "Not requested"
        @unknown default: return "Unknown"
        }
    }
    public var notificationActionTitle: String {
        notificationAuthorization == .notDetermined ? "Allow notifications" : "Open Notification Settings"
    }
    public var notificationHelp: String {
        if notificationAuthorization == .denied {
            return "macOS is blocking notifications for \(applicationName). Open Notification Settings and turn on Allow notifications. Your activation preference is saved separately."
        }
        return "Activation notifications are sent when you enable Clicky. Banner style and sound are controlled in System Settings."
    }
    @Published public private(set) var error: String?
    public var stateDidChange: (() -> Void)?
    private static let recoveryCopiesKept = 3
    private let defaults: UserDefaults
    var settingsDefaults: UserDefaults { defaults }
    /// The dictation session of the host, which owns or reaches the wake word's listener. Nil draws the row without it.
    public var wakeSession: FlowSession?
    private var appearanceSubscription: AnyCancellable?
    private var syncingAppearance = false
    private let log = Logger(subsystem: "dev.genesis.tools", category: "Clicky")
    private var audio: ClickyAudio?
    /// The connected outputs and where Clicky plays, refreshed when the system output or the device list changes.
    @Published public private(set) var outputs: [AudioOutputDevice] = []
    @Published public private(set) var output: ClickyOutputResolution?
    private var outputMonitor: AudioOutputMonitor?
    /// Late outputs already offered an alternative in this run: the prompt shows once per output and launch.
    private var delayPrompted: Set<String> = []
    private var previewGeneration = 0
    private let inputMonitor: any ClickyInputMonitoring
    private var observers: [NSObjectProtocol] = []
    private var boundaryTimer: Timer?
    private var inputState = ClickyInputState()
    private var systemSleeping = false
    private var excluded = false
    private var pendingStats = false
    private var persistenceWork: DispatchWorkItem?
    private let previewOnly: Bool
    private let notificationClient: NativeNotificationClient
    private let presentPermission: @MainActor (PermissionNeed) -> Void
    private let permissionAccess: PermissionAccess

    public init(
        defaults: UserDefaults = .standard, previewOnly: Bool = false, appearance: NativeSettingsAppearance? = nil,
        inputMonitor: (any ClickyInputMonitoring)? = nil, observeSystemEvents: Bool = true,
        notificationClient: NativeNotificationClient? = nil,
        presentPermission: (@MainActor (PermissionNeed) -> Void)? = nil,
        permissionAccess: PermissionAccess = .live
    ) {
        self.defaults = defaults
        self.presentPermission = presentPermission ?? { PermissionCenter.shared.require($0) }
        self.permissionAccess = permissionAccess
        soundLibrary = ClickySoundLibrary(defaults: defaults)
        self.previewOnly = previewOnly
        self.notificationClient = notificationClient ?? .system
        self.inputMonitor = inputMonitor ?? SystemClickyInputMonitor(access: permissionAccess)
        self.appearance =
            appearance ?? NativeSettingsAppearance(defaults: defaults, observeExternalChanges: !previewOnly)
        if let data = defaults.data(forKey: "clicky.preferences.v1") {
            do {
                var saved = try JSONDecoder().decode(ClickyPreferences.self, from: data)
                saved.normalize()
                preferences = saved
            } catch {
                // The next save writes defaults over this key, so the stored bytes get a key of their own first.
                let recoveryKey = "clicky.preferences.v1.undecodable.\(Int(Date().timeIntervalSince1970))"
                defaults.set(data, forKey: recoveryKey)
                Logger(subsystem: "dev.genesis.tools", category: "Clicky").error(
                    "Saved preferences could not be decoded; kept them as \(recoveryKey, privacy: .public): \(error.localizedDescription, privacy: .public)"
                )
                preferences = ClickyPreferences()
            }
        } else {
            preferences = ClickyPreferences()
        }
        statistics = ClickyStatistics()
        loadStatistics()
        if defaults.data(forKey: "clicky.preferences.v1") != nil {
            self.appearance.migrateIfNeeded(
                reduceMotion: preferences.reduceMotion,
                reduceTransparency: preferences.reduceTransparency)
        }
        syncAppearance()
        appearanceSubscription = self.appearance.objectWillChange.sink { [weak self] _ in
            Task { @MainActor in self?.syncAppearance() }
        }
        soundLibrary.install = { [weak self] reference, pack in
            guard let self else { throw ClickyPackError.invalid("Clicky is no longer available.") }
            if self.audio == nil { self.makeAudio() }
            try self.audio?.install(reference: reference, pack: pack)
            self.previewGeneration &+= 1
            self.inputState.clear()
            self.preferences.selectedPack = reference
        }
        librarySubscription = soundLibrary.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
        soundLibrary.restore(preferences.selectedPack)
        guard !previewOnly && observeSystemEvents else { return }
        outputMonitor = AudioOutputMonitor { [weak self] in self?.refreshOutputInBackground() }
        refreshOutput()
        let workspace = NSWorkspace.shared.notificationCenter
        for name in [
            NSWorkspace.didActivateApplicationNotification, NSWorkspace.willSleepNotification,
            NSWorkspace.didWakeNotification, NSWorkspace.screensDidSleepNotification,
            NSWorkspace.screensDidWakeNotification,
        ] {
            observers.append(
                workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                    MainActor.assumeIsolated { self?.workspaceChanged(note) }
                })
        }
        observers.append(
            NotificationCenter.default.addObserver(
                forName: NSApplication.willTerminateNotification,
                object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.shutdown() }
            })
        observers.append(NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in await self?.refreshNotificationPermission() }
        })
        Task { [weak self] in await self?.refreshNotificationPermission() }
        refreshContext()
    }

    public var applicationName: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
            ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String
            ?? ProcessInfo.processInfo.processName
    }

    public var hasInputPermission: Bool { inputMonitor.hasPermission }
    /// The System Settings pane that lists the key-press grant: Accessibility when that is what allows it.
    public var inputPermissionPane: PermissionKind? { inputMonitor.grantPane }

    /// Names the pane that lists the grant: Accessibility allows key presses too, and then Input Monitoring has no row.
    public static func inputPermissionTitle(_ pane: PermissionKind?) -> String {
        switch pane {
        case nil: return "Input Monitoring is required"
        case .accessibility: return "Key presses are allowed through Accessibility"
        case .some(let pane): return "\(pane.title) is allowed"
        }
    }

    /// Whether key counts are recorded now, and if not, the first reason to fix.
    public var recordingStatus: ClickyRecordingStatus {
        if !preferences.collectStats { return .statisticsOff }
        guard enabled else { return inputMonitor.hasPermission ? .clickyOff : .inputMonitoringMissing }
        return ClickyRecordingStatus.pause(systemSleeping: systemSleeping,
            takingBreak: sleepingUntil.map { $0 > Date() } ?? false,
            quiet: preferences.isQuiet(at: Date()), excluded: excluded) ?? .recording
    }

    /// The fix the statistics pages offer for `recordingStatus`: turn statistics on, or turn Clicky on (which asks
    /// for Input Monitoring through the permission dialog when it is missing).
    public func fixRecording() {
        switch recordingStatus {
        case .recording: break
        case .statisticsOff: preferences.collectStats = true
        case .clickyOff, .inputMonitoringMissing: activate()
        case .takingBreak: resume()
        case .quietHours: preferences.quietHours = false
        case .excludedApplication, .macSleeping: break
        }
    }
    public var isPaused: Bool {
        systemSleeping || preferences.isQuiet(at: Date()) || excluded || (sleepingUntil.map { $0 > Date() } ?? false)
    }
    public var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
    }

    /// Whether the user last turned Clicky on. Every rebuild of GenesisTools closes the Clicky face and opens it again,
    /// and Clicky came back off each time (Martin, 2026-10-13: "i heard the clicking sounds and now i dont").
    static let enabledKey = "clicky.enabled.v1"

    /// The user turns Clicky on: remembered for the next launch.
    public func activate() {
        activate(restoring: false)
    }

    /// On launch: turns Clicky back on when the user left it on. Silent: no notification, and no permission dialog
    /// when Input Monitoring is missing (the status says so instead).
    public func restoreEnabled() {
        guard !previewOnly, defaults.bool(forKey: Self.enabledKey) else { return }
        activate(restoring: true)
    }

    private func activate(restoring: Bool) {
        guard !previewOnly else {
            error = "Live input is disabled during snapshot capture. Sound previews still work."
            return
        }
        guard !enabled else { return }
        error = nil
        // The permission dialog asks macOS and opens System Settings, so no second prompt comes from here.
        guard inputMonitor.hasPermission else {
            restoring ? restoreNeedsPermission() : permissionNeeded()
            return
        }
        switch inputMonitor.start(handler: { [weak self] type, event in self?.receive(type: type, event: event) }) {
        case .permissionRequired:
            restoring ? restoreNeedsPermission() : permissionNeeded()
            return
        case .unavailable:
            status = "Input Monitoring could not start"
            error = "macOS could not start Input Monitoring for \(applicationName). Check the permission and try again."
            stateDidChange?()
            log.error("Listen-only event tap creation failed")
            return
        case .started: break
        }
        if audio == nil { makeAudio() }
        enabled = true
        if !restoring { defaults.set(true, forKey: Self.enabledKey) }
        if preferences.collectStats && statisticsLoadError == nil {
            statistics.sessions += 1
            analytics.flush(statistics)
            pendingStats = true
        }
        refreshContext()
        offerFasterOutputIfLate()
        if !restoring { notify("Clicky enabled", body: "Your selected switch is \(selectedSoundName).") }
        log.notice("Input feedback activated\(restoring ? " (restored at launch)" : ""); no input content is retained")
    }

    private func restoreNeedsPermission() {
        status = "Input Monitoring permission needed"
        stateDidChange?()
        log.notice("Clicky was on, but Input Monitoring is not granted; it stays off until the user enables it")
    }

    private func permissionNeeded() {
        status = "Input Monitoring permission needed"
        error = "Allow Input Monitoring for \(applicationName) in System Settings, then enable Clicky again."
        stateDidChange?()
        log.notice("Activation needs Input Monitoring permission")
        presentPermission(inputMonitoringNeed(activatesWhenGranted: true))
    }

    /// `activatesWhenGranted`: only after the user turned Clicky on. Reviewing the permission from the privacy note
    /// must not turn it on when the grant arrives; Clicky starts off until the user enables it.
    private func inputMonitoringNeed(activatesWhenGranted: Bool) -> PermissionNeed {
        var retry: (@MainActor () -> Void)?
        if activatesWhenGranted { retry = { [weak self] in self?.activate() } }
        return PermissionNeed(
            .inputMonitoring,
            reason: "Clicky plays a sound for each key you press. It uses key positions only and never reads what you type.",
            onGranted: retry)
    }

    /// The user turns Clicky off: remembered for the next launch.
    public func deactivate() {
        deactivate(remember: true)
    }

    /// `remember: false` for a shutdown: the app quitting is not the user turning Clicky off.
    public func deactivate(remember: Bool) {
        if remember && !previewOnly { defaults.set(false, forKey: Self.enabledKey) }
        previewGeneration &+= 1
        inputMonitor.stop()
        inputState.clear()
        statistics.breakTypingBurst()
        enabled = false
        audio?.stop()
        flushStatistics()
        refreshContext()
        log.notice("Input feedback deactivated")
    }

    public func shutdown() {
        outputMonitor?.stop()
        outputMonitor = nil
        soundLibrary.stop()
        deactivate(remember: false)
        boundaryTimer?.invalidate()
        persistenceWork?.cancel()
        for observer in observers {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            NotificationCenter.default.removeObserver(observer)
        }
        observers.removeAll()
    }

    public func selectBuiltIn(_ profile: ClickySwitch) {
        soundLibrary.useBuiltIn()
        audio?.useBuiltIn()
        previewGeneration &+= 1
        inputState.clear()
        statistics.breakTypingBurst()
        preferences.selectedPack = nil
        preferences.selectedSwitch = profile
    }

    func removeSoundLibrary(_ id: String) {
        if preferences.selectedPack?.libraryID == id { selectBuiltIn(preferences.selectedSwitch) }
        soundLibrary.remove(id)
    }

    public func preview(_ profile: ClickySwitch? = nil, release: Bool = false, position: Float = 0) {
        if let profile {
            play(profile: profile, release: release, pan: position)
        } else {
            playSelected(keyCode: 0, release: release, preview: true, pan: position)
        }
    }

    public func previewStroke(_ profile: ClickySwitch? = nil, position: Float = 0) {
        preview(profile, position: position)
        let generation = previewGeneration
        Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .milliseconds(85)) } catch { return }
            guard let self, self.previewGeneration == generation else { return }
            if profile == nil || self.preferences.releaseSounds {
                self.preview(profile, release: true, position: position)
            }
        }
    }

    public func snooze(minutes: Int) {
        sleepingUntil = Date().addingTimeInterval(Double(minutes) * 60)
        audio?.stop()
        inputState.clear()
        statistics.breakTypingBurst()
        refreshContext()
    }

    public func resume() {
        sleepingUntil = nil
        refreshContext()
    }

    public func dismissError() { error = nil }

    public func retryStatisticsLoad() {
        guard statisticsLoadError != nil else { return }
        loadStatistics()
    }

    private func loadStatistics() {
        do {
            if let data = defaults.data(forKey: "clicky.statistics.v1") {
                statistics = try JSONDecoder().decode(ClickyStatistics.self, from: data)
            }
            statisticsLoadError = nil
            analytics.flush(statistics)
        } catch {
            statisticsLoadError = "Your saved typing history could not be read. It remains untouched. New statistics are paused until the history is restored or reset."
            log.error("Saved typing history could not be decoded; collection paused: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Recovery copies are numbered, and a copy with no number (an older build used a UUID) counts as the oldest.
    private func storeRecoveryCopy(_ original: Data) {
        let prefix = "clicky.statistics.recovery."
        let existing = defaults.dictionaryRepresentation().keys.filter { $0.hasPrefix(prefix) }
            .map { (key: $0, number: Int($0.dropFirst(prefix.count)) ?? 0) }
            .sorted { ($0.number, $0.key) < ($1.number, $1.key) }
        defaults.set(original, forKey: prefix + String((existing.last?.number ?? 0) + 1))
        for stale in existing.dropLast(Self.recoveryCopiesKept - 1) { defaults.removeObject(forKey: stale.key) }
    }

    public func resetStatistics() {
        if statisticsLoadError != nil, let original = defaults.data(forKey: "clicky.statistics.v1") {
            storeRecoveryCopy(original)
        }
        statisticsLoadError = nil
        statistics = ClickyStatistics()
        analytics.flush(statistics)
        pendingStats = true
        flushStatistics()
    }

    public func refreshNotificationPermission() async {
        guard !previewOnly, !notificationBusy else { return }
        let generation = notificationGeneration
        let status = await notificationClient.status()
        // A request that started and finished while this read was suspended has the newer answer.
        guard generation == notificationGeneration, !notificationBusy else { return }
        notificationAuthorization = status
    }

    public func setActivationNotifications(_ enabled: Bool) {
        preferences.notifications = enabled
        if enabled && notificationAuthorization == .notDetermined { requestNotifications() }
    }

    public func requestNotifications() {
        Task { await performNotificationAction() }
    }

    public func performNotificationAction() async {
        guard !previewOnly, !notificationBusy else { return }
        notificationGeneration &+= 1
        notificationBusy = true
        defer { notificationBusy = false }
        error = nil
        notificationAuthorization = await notificationClient.status()
        if notificationAuthorization == .notDetermined {
            do {
                let granted = try await notificationClient.request()
                notificationAuthorization = granted ? .authorized : .denied
                if !granted { error = "Notifications are blocked. You can enable them in Notification Settings." }
            } catch {
                self.error = "Could not request notifications: \(error.localizedDescription)"
                log.error("Notification permission failed: \(error.localizedDescription, privacy: .public)")
            }
        } else if !notificationClient.openSettings() {
            error = "Could not open Notification Settings. Open System Settings → Notifications → \(applicationName)."
        }
    }

    /// The permission dialog while Input Monitoring is missing; the System Settings pane that lists the grant once it
    /// is allowed.
    public func openInputSettings() {
        if let pane = inputMonitor.grantPane {
            permissionAccess.openSettings(pane)
        } else {
            presentPermission(inputMonitoringNeed(activatesWhenGranted: false))
        }
    }

    public func excludeApplication() {
        let panel = NSOpenPanel()
        panel.title = "Mute Clicky in an application"
        panel.directoryURL = URL(fileURLWithPath: "/Applications", isDirectory: true)
        panel.canChooseDirectories = false
        panel.allowedContentTypes = [.applicationBundle]
        panel.begin { [weak self] response in
            MainActor.assumeIsolated {
                guard response == .OK, let url = panel.url, let bundleID = Bundle(url: url)?.bundleIdentifier,
                    let self, !self.preferences.excludedApplications.contains(bundleID)
                else {
                    return
                }
                self.preferences.excludedApplications.append(bundleID)
            }
        }
    }

    private func syncAppearance() {
        var updated = preferences
        updated.reduceMotion = appearance.reduceMotion
        updated.reduceTransparency = appearance.reduceTransparency
        guard updated != preferences else { return }
        syncingAppearance = true
        preferences = updated
        syncingAppearance = false
    }

    private func savePreferences(previous: ClickyPreferences) {
        if previous.collectStats != preferences.collectStats { statistics.breakTypingBurst() }
        if previous.wakeWord != preferences.wakeWord { wakeSession?.reloadWake(preferences.wakeWord) }
        if !syncingAppearance {
            if previous.reduceMotion != preferences.reduceMotion { appearance.reduceMotion = preferences.reduceMotion }
            if previous.reduceTransparency != preferences.reduceTransparency {
                appearance.reduceTransparency = preferences.reduceTransparency
            }
        }
        if let data = try? JSONEncoder().encode(preferences) { defaults.set(data, forKey: "clicky.preferences.v1") }
        if previous.outputDeviceUID != preferences.outputDeviceUID || previous.outputRules != preferences.outputRules
            || previous.delayWarning != preferences.delayWarning
            || previous.delayWarningMilliseconds != preferences.delayWarningMilliseconds {
            refreshOutputInBackground()
        }
        applyAudioPreferences()
        if preferences.muteOnBluetooth, !previous.muteOnBluetooth, silencedByBluetooth {
            audio?.stop()
        }
        refreshContext()
    }

    // MARK: - Output

    /// Keys make no sound while the output is Bluetooth and the setting says so; a preview in Settings still plays.
    var silencedByBluetooth: Bool {
        preferences.muteOnBluetooth && output?.effective?.isBluetooth == true
    }

    private func makeAudio() {
        audio = ClickyAudio()
        applyAudioPreferences()
        audio?.setOutput(output?.effective?.id)
    }

    /// The engine timings the preferences set: how long it runs, then pauses, then gives the output back.
    private func applyAudioPreferences() {
        audio?.idleRelease = TimeInterval(preferences.releaseOutputSeconds)
        audio?.pauseAfter = TimeInterval(preferences.pauseAfterSeconds)
    }

    /// Reads the outputs again, decides where Clicky plays, and offers a faster output when that one is late.
    public func refreshOutput() {
        applyOutputs(AudioOutputs.outputs(), systemID: AudioOutputs.systemDefaultID())
    }

    /// The Core Audio reads behind `refreshOutput`, off the main thread. They held it 1.4 to 2.5 s per device change
    /// while coreaudiod was busy (2026-10-27); a change that lands during a read runs one more read after it.
    private static let outputQueue = DispatchQueue(label: "clicky.outputs", qos: .userInitiated)
    private var outputReadRunning = false
    private var outputReadAgain = false

    func refreshOutputInBackground() {
        guard !outputReadRunning else {
            outputReadAgain = true
            return
        }
        outputReadRunning = true
        Self.outputQueue.async { [weak self] in
            let outputs = AudioOutputs.outputs()
            let systemID = AudioOutputs.systemDefaultID()
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.applyOutputs(outputs, systemID: systemID)
                    self.outputReadRunning = false
                    if self.outputReadAgain {
                        self.outputReadAgain = false
                        self.refreshOutputInBackground()
                    }
                }
            }
        }
    }

    private func applyOutputs(_ outputs: [AudioOutputDevice], systemID: AudioDeviceID?) {
        self.outputs = outputs
        let resolved = ClickyOutputRouting.resolve(preferences: preferences, outputs: outputs, systemID: systemID)
        if resolved != output, let effective = resolved.effective {
            log.notice("Output \(effective.name, privacy: .public), \(effective.delayText, privacy: .public): \(resolved.reason, privacy: .public)")
        }
        output = resolved
        audio?.setOutput(resolved.effective?.id)
        offerFasterOutputIfLate()
    }

    private var delayLimit: TimeInterval { Double(preferences.delayWarningMilliseconds) / 1000 }

    private func offerFasterOutputIfLate() {
        guard enabled, !previewOnly, preferences.delayWarning, let late = output?.effective, late.delay > delayLimit,
              !preferences.delayAcceptedUIDs.contains(late.uid), !delayPrompted.contains(late.uid),
              let faster = AudioOutputs.suggestion(instead: late, outputs: outputs, limit: delayLimit)
        else { return }
        delayPrompted.insert(late.uid)
        ClickyDelayPrompt.shared.show(
            late: late, suggestion: faster, reduceMotion: appearance.reduceMotion,
            holdSeconds: TimeInterval(preferences.delayPromptSeconds),
            onSwitch: { [weak self] in self?.playLateOutputOn(faster) },
            onKeep: { [weak self] in self?.preferences.delayAcceptedUIDs.append(late.uid) })
    }

    /// Replace an explicit pick, including a disconnected one; otherwise update the current system output's rule.
    private func playLateOutputOn(_ faster: AudioOutputDevice) {
        preferences = ClickyOutputRouting.acceptingFasterOutput(faster, preferences: preferences, resolution: output)
    }

    /// nil follows the system output.
    public func pickOutput(_ device: AudioOutputDevice?) {
        preferences.outputDeviceUID = device?.uid
        preferences.outputDeviceName = device?.name
    }

    public func setRule(when system: AudioOutputDevice, playOn target: AudioOutputDevice) {
        var rules = preferences.outputRules.filter { $0.whenUID != system.uid }
        rules.append(ClickyOutputRule(whenUID: system.uid, whenName: system.name, playOnUID: target.uid,
                                      playOnName: target.name))
        preferences.outputRules = rules
    }

    public func removeRule(_ id: ClickyOutputRule.ID) {
        preferences.outputRules.removeAll { $0.id == id }
    }

    /// Late outputs the user kept are offered an alternative again.
    public func askAgainAboutLateOutputs() {
        preferences.delayAcceptedUIDs = []
        delayPrompted = []
        offerFasterOutputIfLate()
    }

    private func flushStatistics() {
        analytics.flush(statistics)
        guard statisticsLoadError == nil, pendingStats else { return }
        if let data = try? JSONEncoder().encode(statistics) { defaults.set(data, forKey: "clicky.statistics.v1") }
        pendingStats = false
    }

    private func workspaceChanged(_ note: Notification) {
        if note.name == NSWorkspace.willSleepNotification || note.name == NSWorkspace.screensDidSleepNotification {
            systemSleeping = true
            inputState.clear()
            statistics.breakTypingBurst()
            audio?.stop()
            flushStatistics()
        } else if note.name == NSWorkspace.didWakeNotification || note.name == NSWorkspace.screensDidWakeNotification {
            systemSleeping = false
        }
        refreshContext()
    }

    private func refreshContext() {
        let frontmost = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
        excluded = preferences.excludedApplications.contains(frontmost)
        if let until = sleepingUntil, until <= Date() { sleepingUntil = nil }
        if !enabled {
            status = "Clicky is off"
        } else if systemSleeping {
            status = "Paused while your Mac sleeps"
        } else if sleepingUntil != nil {
            status = "Taking a break"
        } else if preferences.isQuiet(at: Date()) {
            status = "Quiet hours"
        } else if excluded {
            status = "Muted for this application"
        } else {
            status = "Listening for key presses"
        }
        if isPaused {
            inputState.clear()
            statistics.breakTypingBurst()
            audio?.stop()
        }
        boundaryTimer?.invalidate()
        let dates = [preferences.nextQuietBoundary(after: Date()), sleepingUntil].compactMap { $0 }
        if let next = dates.min() {
            boundaryTimer = Timer(fire: next, interval: 0, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated { self?.refreshContext() }
            }
            RunLoop.main.add(boundaryTimer!, forMode: .common)
        }
        stateDidChange?()
    }

    private func receive(type: CGEventType, event: CGEvent) {
        let diagnosticStart = ClickyInputDiagnostics.enabled ? PerfLog.now() : nil
        let diagnosticSource = event.getIntegerValueField(.eventSourceUnixProcessID) == 0 ? "device" : "posted"
        defer { PerfLog.since("clicky.receive.\(diagnosticSource).\(type.rawValue)", diagnosticStart) }
        if type == .tapDisabledByTimeout {
            inputState.clear()
            inputMonitor.reenable()
            return
        }
        if type == .tapDisabledByUserInput {
            // macOS paused the tap, the user did not turn Clicky off: the next launch turns it back on.
            deactivate(remember: false)
            error = "macOS paused input monitoring. Click Enable Clicky to restart it."
            return
        }
        guard !IsSecureEventInputEnabled() else {
            inputState.clear()
            statistics.breakTypingBurst()
            audio?.clearHeldKeys()
            return
        }
        let repeated = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        guard
            ClickyEventPolicy.accepts(
                enabled: enabled, secureInput: false, sleeping: isPaused,
                quiet: false, excluded: excluded, repeated: false,
                repeatSounds: preferences.repeatSounds)
        else {
            inputState.clear()
            statistics.breakTypingBurst()
            audio?.clearHeldKeys()
            return
        }
        let code = UInt16(clamping: event.getIntegerValueField(.keyboardEventKeycode))
        // A shortcut or dictation key, not typing: no sound, no visualizer pulse, no statistics.
        if preferences.ignoreFunctionKeys && ClickyEventPolicy.isFunctionKey(code) {
            return
        }
        let release: Bool
        if type == .flagsChanged {
            release = !CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(code))
        } else {
            release = type == .keyUp
        }
        guard
            let transition = inputState.transition(
                keyCode: code, release: release, repeated: repeated,
                repeatSounds: preferences.repeatSounds)
        else {
            if ClickyInputDiagnostics.enabled {
                PerfLog.mark("clicky.transition.\(diagnosticSource).\(type.rawValue).ignored")
            }
            return
        }
        if ClickyInputDiagnostics.enabled {
            PerfLog.mark("clicky.transition.\(diagnosticSource).\(type.rawValue).accepted")
        }
        if preferences.collectStats && statisticsLoadError == nil && (transition.countsPress || transition.release) {
            statistics.record(keyCode: code, release: transition.release,
                at: ClickyInputTime.date(timestampNanoseconds: event.timestamp),
                shortcut: event.flags.contains(.maskCommand) || event.flags.contains(.maskControl))
            analytics.stage { [weak self] in self?.statistics }
            pendingStats = true
            if persistenceWork == nil {
                let work = DispatchWorkItem { [weak self] in
                    MainActor.assumeIsolated {
                        self?.flushStatistics()
                        self?.persistenceWork = nil
                    }
                }
                persistenceWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 30, execute: work)
            }
        }
        playSelected(keyCode: code, release: release, preview: false, pan: ClickyEventPolicy.pan(keyCode: code))
    }

    private func playSelected(keyCode: UInt16, release: Bool, preview: Bool, pan: Float) {
        if !preview, silencedByBluetooth {
            if preferences.visualizer && (!release || preferences.releaseSounds) {
                lastPan = pan
                pulse &+= 1
            }
            return
        }
        if audio == nil { makeAudio() }
        do {
            let imported = try audio?.playSelected(keyCode: keyCode, release: release, preview: preview,
                                                   preferences: preferences, pan: pan) ?? false
            if !imported && (!release || preferences.releaseSounds) {
                try audio?.play(profile: preferences.selectedSwitch, release: release, preferences: preferences, pan: pan)
            }
            if preferences.visualizer && (!release || preferences.releaseSounds) {
                lastPan = pan
                pulse &+= 1
            }
        } catch {
            self.error = "Audio could not start: \(error.localizedDescription)"
            log.error("Audio output failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func play(profile: ClickySwitch, release: Bool, pan: Float) {
        if audio == nil { makeAudio() }
        do {
            try audio?.play(profile: profile, release: release, preferences: preferences, pan: pan)
            if preferences.visualizer {
                lastPan = pan
                pulse &+= 1
            }
        } catch {
            self.error = "Audio could not start: \(error.localizedDescription)"
            log.error("Audio output failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func notify(_ title: String, body: String) {
        guard preferences.notifications, !previewOnly else { return }
        NotificationEngine.shared.post(EngineNotification(
            source: "clicky", title: title, body: body, identifier: "clicky.status"
        )) { [weak self] error in
            if let error {
                Task { @MainActor in
                    self?.log.error("Notification failed: \(error.localizedDescription, privacy: .public)")
                }
            }
        }
    }
}
