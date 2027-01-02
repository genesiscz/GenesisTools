import AppKit
import Foundation
import GenesisKitBase

/// `GenesisTools --link-relay`: a windowless face that never quits and is the OLDEST running instance of
/// the bundle. Launch Services hands a link, an `.html` file, a banner click and a Dock reopen to the
/// oldest registered instance and activates it before its handler runs (measured on macOS 26.3.1 in 14
/// runs; Apple does not document the rule). With the hub or a review window as the oldest, every
/// genesis.tools/md click raised that window over the app the click came from (2026-10-07). The relay
/// takes those deliveries instead: it has no window to raise, forwards each link to a fresh router
/// instance (BrowserURLForwarder.forward), and gives the focus back.
///
/// The relay is only older than a window face when it started first, so every window face makes sure it
/// runs before AppKit starts (`ensure`). A face that Launch Services itself started (`open -n`) is
/// registered from launch, so it is older than a relay it starts; it runs itself again as a plain child,
/// which registers only when its NSApplication starts.
enum LinkRelay {
    static let argument = "--link-relay"
    private nonisolated(unsafe) static var lockDescriptor: Int32 = -1
    private static let startDeadline: TimeInterval = 3

    private static var lockFile: URL {
        GenesisToolsHome.url("app/link-relay.lock")
    }

    /// The window faces that need a relay in front of them: every face `FaceRecord` reopens after a rebuild.
    static func shouldEnsure(_ arguments: [String]) -> Bool {
        FaceRecord.isWindowFace(arguments)
    }

    /// A bare launch may be macOS delivering a banner click to a fresh process, and that click is lost in a
    /// re-run, so only an explicit window request runs itself again: every declared window face named by its flag.
    /// Until 2026-12-15 this named four faces. A widget that started while a rebuild had the relay stopped then
    /// started a relay, stayed the older instance, and took every link with no handler for it. A scripted run
    /// keeps its own process (it ends by itself and its caller reads its output).
    static func mayRunAgain(_ arguments: [String]) -> Bool {
        guard let first = arguments.first, first.hasPrefix("--"), !arguments.contains("--headless") else { return false }
        return FaceRecord.isWindowFace(arguments)
    }

    /// Another process holds the relay lock. Asks the kernel, not a pid file.
    static var isRunning: Bool {
        guard lockDescriptor < 0 else { return true }
        let descriptor = open(lockFile.path, O_RDONLY | O_CLOEXEC)
        guard descriptor >= 0 else { return false }
        defer { close(descriptor) }
        if flock(descriptor, LOCK_SH | LOCK_NB) == 0 {
            flock(descriptor, LOCK_UN)
            return false
        }
        return true
    }

    /// For a window face, before NSApplication exists: start the relay when none runs, and when this
    /// process is already registered with Launch Services, run this face again as a new instance and exit.
    /// It runs again only once the relay holds its lock: the new instance is registered too and finds the relay
    /// running, so the chain ends there. A relay that never claims the lock (its folder is missing, it crashed)
    /// leaves this face to open its own window instead of starting copy after copy that each exit.
    static func ensure(_ arguments: [String]) {
        // Outside an app bundle Launch Services would open the folder of the program, and macOS tells the person that it is damaged.
        guard FaceLaunch.inBundle(), !isRunning else { return }
        let bundleId = Bundle.main.bundleIdentifier ?? ""
        let own = ProcessInfo.processInfo.processIdentifier
        let registered = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
            .contains { $0.processIdentifier == own }
        let relayRunning = start()
        guard registered, mayRunAgain(arguments) else {
            LinkRelay.note(
                registered
                    ? "started a relay and stays in this instance, which is older than that relay: macOS hands every link to this face until it is opened again"
                    : "started a relay before its own NSApplication exists, so the relay is the older instance"
            )
            return
        }
        guard relayRunning else {
            LinkRelay.note("\(arguments.first ?? "") stays in this instance: no relay holds the lock")
            return
        }
        runAgainAsNewInstance(arguments)
    }

    /// Whether a relay holds the lock once the start returns.
    @discardableResult
    private static func start() -> Bool {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.arguments = [argument]
        configuration.createsNewApplicationInstance = true
        configuration.activates = false
        // Launch Services does not pass this face's environment on. The relay must find its lock under the
        // same `GenesisToolsHome.home()` (GENESIS_TOOLS_HOME), or this face waits for a lock the relay never takes.
        configuration.environment = ProcessInfo.processInfo.environment
        let opened = DispatchSemaphore(value: 0)
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { _, error in
            if let error {
                LinkRelay.note("did not start: \(error)")
            }
            opened.signal()
        }
        _ = opened.wait(timeout: .now() + startDeadline)
        // The relay claims its lock right after Launch Services registers it; wait for that, with a deadline.
        let deadline = Date().addingTimeInterval(startDeadline)
        while !isRunning, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        guard isRunning else {
            LinkRelay.note("not running after \(Int(startDeadline)) s; links keep reaching the window faces")
            return false
        }
        return true
    }

    /// Through Launch Services (FaceLaunch.swift), never as a plain child: a child outlived the WindowServer crash of
    /// 2026-11-18 as a hub with no screen that kept the hub lock.
    private static func runAgainAsNewInstance(_ arguments: [String]) -> Never {
        // A launch that only makes sure the widget runs must not take the focus (WidgetLaunch.start).
        let activates: Bool? = arguments.contains("--ensure-running") ? false : nil
        switch FaceLaunch.startAndWait(arguments, activates: activates, timeout: startDeadline) {
        case .success(let pid):
            LinkRelay.note("\(arguments.first ?? "") runs again as pid \(pid), younger than the relay")
            exit(0)
        case .failure(let error):
            LinkRelay.note("running \(arguments.first ?? "") again failed: \(error.localizedDescription)")
            return runOn(arguments)
        }
    }

    /// Unreachable in practice; keeps the face running when it cannot run itself again.
    private static func runOn(_ arguments: [String]) -> Never {
        // The host's own resident face: the settings window would leave its requests with no renderer.
        if arguments.first == "--requests" {
            MainActor.assumeIsolated { runRequestFace(Array(arguments.dropFirst())) }
        }
        if let face = arguments.first, AppParts.has(face: face) {
            AppParts.run(face: face, Array(arguments.dropFirst()))
        }
        runWindowApp(showWindowImmediately: true)
    }

    /// One line in app-perf.log and in the relay's own journal (LinkRelayJournal.swift).
    static func note(_ text: String) {
        HubPerf.log("relay: \(text)")
        RelayJournal.write(text)
    }

    private static let heartbeatSeconds = 60.0
    private nonisolated(unsafe) static var ending = false // accessed only on stateWriter
    private nonisolated(unsafe) static var state: RelayJournal.State?
    private nonisolated(unsafe) static var heartbeat: DispatchSourceTimer?
    /// Every write of link-relay.json after the start, in order: a heartbeat never lands after the clean-exit write.
    private static let stateWriter = DispatchQueue(label: "genesis.link-relay.state", qos: .utility)
    private nonisolated(unsafe) static var terminationSources: [DispatchSourceSignal] = []

    /// The relay face itself. Exits at once when another relay holds the lock.
    static func run() -> Never {
        RelayJournal.role = "relay"
        guard claim() else {
            note("relay lock could not be claimed, exiting")
            exit(0)
        }
        if let previous = RelayJournal.previousEnd(
            RelayJournal.readState(),
            isAlive: { kill($0, 0) == 0 },
            crashReport: { RelayJournal.crashReport(since: $0) }
        ) {
            note(previous)
        }
        let now = Date()
        let started = RelayJournal.State(pid: getpid(), startedAt: now, heartbeatAt: now, cleanExit: false)
        state = started
        RelayJournal.writeState(started)
        endCleanlyOnSignals()
        UserDefaults.standard.register(defaults: ["NSTreatUnknownArgumentsAsOpen": "NO"])
        let app = NSApplication.shared
        app.delegate = relayDelegate
        app.setActivationPolicy(.accessory)
        installBrowserURLForwarder()
        installNotificationClicksForWindowFace()
        MainActor.assumeIsolated {
            // A hung relay holds every link: its stalls and samples land in app-perf.log and logs/hangs/.
            HangWatch.start()
            // The relay was found regular with a Dock tile of its own (2026-10-08): keep it an accessory.
            DockTile.keep(.windowless)
            // One process per machine that always runs: it names the program behind each Local Network dialog.
            LocalNetworkWatch.start()
        }
        startHeartbeat()
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { reportFront() }
        note("running as pid \(getpid()), version \(bundleVersion()), parent pid \(getppid())")
        app.run()
        exit(0)
    }

    /// The time is taken on the main queue, so a stale heartbeat in link-relay.json dates the moment the main thread
    /// stopped. The file is written on `stateWriter`: the atomic write held the main thread 0.8 to 2.4 s in 12 of about
    /// 377 heartbeats (2026-11-02 14:41 to 18:14), and every link arriving then waited.
    private static func startHeartbeat() {
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + heartbeatSeconds, repeating: heartbeatSeconds, leeway: .seconds(5))
        timer.setEventHandler {
            reportFront()
            guard var current = state else { return }
            current.heartbeatAt = Date()
            state = current
            let beat = current
            stateWriter.async {
                guard !ending else { return }
                RelayJournal.writeState(beat)
            }
        }
        timer.resume()
        heartbeat = timer
    }

    /// A rebuild's reap sends SIGTERM: recorded as a clean end, so only a crash or a SIGKILL reads as one.
    private static func endCleanlyOnSignals() {
        for number in [SIGTERM, SIGINT, SIGHUP] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
            source.setEventHandler {
                note("ending on signal \(number)")
                if var current = state {
                    current.cleanExit = true
                    stateWriter.sync {
                        ending = true
                        RelayJournal.writeState(current)
                    }
                }
                exit(0)
            }
            source.resume()
            terminationSources.append(source)
        }
    }

    /// The instances of the bundle that Launch Services started before `own`, oldest first. macOS hands every link
    /// to the oldest instance, so each of these takes the links instead of the relay until it exits. An instance
    /// with no launch date has no place in the order.
    static func olderInstances(than own: pid_t, among instances: [(pid: pid_t, launched: Date?)]) -> [pid_t] {
        guard let mine = instances.first(where: { $0.pid == own })?.launched else { return [] }
        return instances
            .compactMap { instance in instance.launched.map { (pid: instance.pid, launched: $0) } }
            .filter { $0.pid != own && $0.launched < mine }
            .sorted { $0.launched < $1.launched }
            .map(\.pid)
    }

    private nonisolated(unsafe) static var reportedOlder: [pid_t] = [] // main queue only

    /// On the main queue, 5 s after the start and with every heartbeat: one journal line when the set of older
    /// instances changes. Such a face forwards the links it gets (LinkFallback), and this line names it, so a link
    /// that raised a window or went nowhere can be traced to a process and a time.
    private static func reportFront() {
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
        let older = olderInstances(than: getpid(), among: apps.map { (pid: $0.processIdentifier, launched: $0.launchDate) })
        guard older != reportedOlder else { return }
        reportedOlder = older
        guard !older.isEmpty else {
            note("in front again: no older instance of the app runs")
            return
        }
        let named = older.map { pid in
            "pid \(pid) (\(FaceRecord.recordedArguments(of: pid)?.joined(separator: " ") ?? "no face record"))"
        }
        note("not in front: \(named.joined(separator: ", ")) checked in before this relay, and macOS hands every link to the oldest one")
    }

    /// A startup probe holds a shared lock briefly. Give it time to release without mistaking it for a relay.
    static func acquireLock(_ descriptor: Int32) -> Bool {
        for attempt in 0..<4 {
            if flock(descriptor, LOCK_EX | LOCK_NB) == 0 { return true }
            if attempt < 3 { Thread.sleep(forTimeInterval: 0.1) }
        }
        return false
    }

    /// A descriptor is returned only after the file opened and this process owns its exclusive lock.
    static func claimDescriptor(_ file: URL) -> Int32? {
        let descriptor = open(file.path, O_RDWR | O_CREAT | O_CLOEXEC, 0o644)
        guard descriptor >= 0 else { return nil }
        guard acquireLock(descriptor) else {
            close(descriptor)
            return nil
        }
        return descriptor
    }

    private static func claim() -> Bool {
        do {
            try FileManager.default.createDirectory(at: lockFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        } catch {
            note("lock directory could not be created: \(error)")
            return false
        }
        guard let descriptor = claimDescriptor(lockFile) else {
            note("lock file could not be claimed (errno \(errno))")
            return false
        }
        lockDescriptor = descriptor
        return true
    }
}

private let relayDelegate = LinkRelayDelegate()

private final class LinkRelayDelegate: NSObject, NSApplicationDelegate {
    /// A local `.html` file, or a link AppKit hands here instead of the URL event.
    func application(_ application: NSApplication, open urls: [URL]) {
        let files = urls.filter(\.isFileURL).map(\.lastPathComponent)
        if !files.isEmpty {
            LinkRelay.note("files handed over: \(files.joined(separator: ", "))")
        }
        LocalFileHandoff.deliver(urls)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func application(_ app: NSApplication, shouldRestoreSecureApplicationState coder: NSCoder) -> Bool { false }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    /// `open -a GenesisTools` and a Dock click reach the relay: the main window opens in its own face.
    @MainActor
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // A reopen turns the relay regular before this runs (App/DockTile.swift): back to accessory first.
        DockTile.enforce("reopen")
        // A notification click reaches the running relay as a reopen too; the click already did its action.
        if let since = secondsSinceNotificationClick(), since < 3 {
            LinkRelay.note("reopen \(String(format: "%.1f", since)) s after a notification click, no window")
            return false
        }

        let showSettings: @MainActor () -> Void = {
            FaceLaunch.start(["--window"]) { LinkRelay.note("settings launch failed: \($0.localizedDescription)") }
        }
        if (AppMainWindow.current == .hub || HubSingleInstance.isRunningElsewhere), AppDock.showHub(nil, onFailure: showSettings) {
            LinkRelay.note("reopen, showing the hub")
        } else {
            LinkRelay.note("reopen, opening the settings window")
            showSettings()
        }
        return false
    }

    @MainActor
    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        AppDock.menu()
    }
}
