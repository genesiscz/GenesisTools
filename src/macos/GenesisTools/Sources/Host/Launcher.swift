// Launcher face of GenesisTools.app: makes this signed bundle the macOS TCC "responsible
// process" for everything `tools` runs, so Calendar, Reminders, Contacts, Full Disk Access,
// Accessibility and Automation grants attach to GenesisTools instead of to whichever terminal
// (or launchd job) happened to start the command.
//
// Two stages, because responsibility is decided at spawn time by the parent:
//   stage A (started by the terminal)  -> re-spawns itself with the disclaim attribute
//   stage B (disclaimed, = GenesisTools) -> spawns the real program; its children inherit B
// Both stages stay alive only to proxy exit status, signals and parent death.

import Darwin
import Carbon
import Foundation

/// Private libSystem API (used by Chromium, kitty, WezTerm): the spawned child stops being
/// attributed to us and becomes its own responsible process.
@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(_ attrs: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

let stageMarker = "GENESIS_TOOLS_APP_STAGE"
let bundleIdVariable = "GENESIS_TOOLS_APP_BUNDLE_ID"
let inodeVariable = "GENESIS_TOOLS_APP_INODE"
let fallbackBundleId = "com.genesiscz.genesistools"

var childPid: pid_t = 0
/// Set when the launcher stopped its child because its own parent died: cleanup after a dead shell, not a failed run.
var stoppedForParentDeath = false

func bundleVersion() -> String {
    Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
}

func warn(_ message: String) {
    FileHandle.standardError.write(Data("GenesisTools: \(message)\n".utf8))
}

func launcherUsage() -> Never {
    FileHandle.standardError.write(Data("""
    GenesisTools launcher \(bundleVersion())
    usage: GenesisTools <program> [args...]
    Runs <program> with this app bundle as the TCC responsible process.
    With no arguments, opens the GenesisTools settings window.
      --rpc <json>  run one request as this bundle ("-" reads stdin), reply on stdout
      --mic [--rate <hz>] [--device <name>] [--list]  stream microphone PCM (s16le mono) on stdout
      --wake-file <audio file> [--phrase <words>] [--language <id>]  the wake word on a recorded file
      --capsule [--theme dark|light] [--screen main|<n>] [--position bottom|top]  floating voice
                    capsule; reads one JSON event per line on stdin, exits when stdin closes
      --window      open the settings window without waiting for a notification click
      --version     print the bundle version

    """.utf8))
    exit(64)
}

/// `replace: true` turns this process into the program (POSIX_SPAWN_SETEXEC, same pid) instead of
/// starting a child; it returns only when that failed.
func spawnChild(path: String, arguments: [String], environment: [String: String], disclaim: Bool, replace: Bool = false) -> pid_t {
    var attrs: posix_spawnattr_t? = nil
    guard posix_spawnattr_init(&attrs) == 0 else {
        warn("posix_spawnattr_init failed: \(String(cString: strerror(errno)))")
        exit(70)
    }
    defer { posix_spawnattr_destroy(&attrs) }

    if disclaim {
        let rc = responsibility_spawnattrs_setdisclaim(&attrs, 1)
        if rc != 0 {
            warn("responsibility_spawnattrs_setdisclaim failed (\(rc)); permissions will follow the terminal")
        }
    }

    if replace {
        let rc = posix_spawnattr_setflags(&attrs, Int16(POSIX_SPAWN_SETEXEC))
        if rc != 0 {
            warn("posix_spawnattr_setflags(SETEXEC) failed: \(String(cString: strerror(rc)))")
            exit(70)
        }
    }

    var argv: [UnsafeMutablePointer<CChar>?] = arguments.map { strdup($0) }
    argv.append(nil)
    var envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") }
    envp.append(nil)
    defer {
        argv.forEach { free($0) }
        envp.forEach { free($0) }
    }

    var pid: pid_t = 0
    let rc = path.contains("/")
        ? posix_spawn(&pid, path, nil, &attrs, argv, envp)
        : posix_spawnp(&pid, path, nil, &attrs, argv, envp)
    if rc != 0 {
        warn("cannot run \(path): \(String(cString: strerror(rc)))")
        exit(rc == ENOENT ? 127 : 126)
    }

    return pid
}

func forwardSignals() {
    for sig in [SIGINT, SIGTERM, SIGHUP, SIGQUIT] {
        signal(sig) { received in
            if childPid > 0 {
                kill(childPid, received)
            }
        }
    }
}

/// macOS has no PR_SET_PDEATHSIG. If our parent dies (terminal closed, `tools` killed),
/// terminate the child instead of leaving a headless tool running for days.
func watchParentDeath() {
    let parent = getppid()
    DispatchQueue.global(qos: .utility).async {
        let kq = kqueue()
        if kq == -1 {
            return
        }

        var change = kevent(
            ident: UInt(parent), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD | EV_ONESHOT),
            fflags: UInt32(NOTE_EXIT), data: 0, udata: nil
        )
        var event = kevent()
        if kevent(kq, &change, 1, &event, 1, nil) > 0, childPid > 0 {
            stoppedForParentDeath = true
            kill(childPid, SIGTERM)
        }
    }
}

/// With `run` (a tool run `tools` handed over), a signal death is written to the failures log before the exit.
func waitAndExit(_ pid: pid_t, run: LauncherFailures.Run? = nil) -> Never {
    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1 {
        if errno != EINTR {
            warn("waitpid failed: \(String(cString: strerror(errno)))")
            exit(70)
        }
    }

    let signalNumber = status & 0x7f
    if signalNumber != 0 {
        if let run, !stoppedForParentDeath {
            if let record = LauncherFailures.recordSignalDeath(run: run, signal: signalNumber) {
                LauncherFailures.prepareContext(run: run, record: record)
            }
        }
        exit(128 + signalNumber)
    }

    exit((status >> 8) & 0xff)
}

/// Only a helper face (`--rpc`, `--mic`, `--capsule`, the permission faces) marks itself a background helper, so it
/// does not compete with a window in System Events. A launcher run (`GenesisTools <program>`) never does:
/// TransformProcessType checks the process in with Launch Services as an instance of the bundle, and Launch Services
/// hands every link, banner click and Dock reopen to the OLDEST instance (LinkRelay.swift). From 2026-11-13 to
/// 2026-11-17 every `tools` run checked in; Claude sessions' launchers outlived a rebuild's new link relay, and each
/// click ended in "The application GenesisTools.app is not open anymore" (-600, procNotFound: a launcher has no
/// event loop). A window face, a link relay and a link router (`GenesisTools https://…`) set their own type.
func marksBackgroundHelper(_ arguments: [String]) -> Bool {
    guard let first = arguments.first, first.hasPrefix("--"), first != "--window" else { return false }
    // A face with a window of its own (the request window, `--requests`) is a real app face, not a helper.
    return AppParts.partOfFace[first] == nil && AppFaces.face(firstArgument: first)?.window != true
}

@MainActor
func markBackgroundHelper() {
    var serial = ProcessSerialNumber(highLongOfPSN: 0, lowLongOfPSN: UInt32(kCurrentProcess))
    let status = TransformProcessType(&serial, ProcessApplicationTransformState(kProcessTransformToBackgroundApplication))
    if status != noErr { warn("cannot mark background helper (\(status))") }
    ProcessInfo.processInfo.processName = "GenesisTools Helper"
}

func runLauncher(_ arguments: [String]) -> Never {
    var environment = ProcessInfo.processInfo.environment
    var run: LauncherFailures.Run?
    let bundleId = Bundle.main.bundleIdentifier ?? fallbackBundleId

    // Handlers go in before the spawn: a child inherits SIG_IGN but resets handlers to SIG_DFL,
    // so this is what keeps Ctrl-C working for a tool started from a shell that ignored SIGINT.
    forwardSignals()

    if environment[stageMarker] != "responsible" {
        let me = Bundle.main.executablePath ?? CommandLine.arguments[0]
        environment[stageMarker] = "responsible"
        // Stage A becomes stage B in place (same pid), so no process stays behind to proxy for it.
        _ = spawnChild(path: me, arguments: CommandLine.arguments, environment: environment, disclaim: true, replace: true)
        warn("cannot re-enter as the responsible process")
        exit(70)
    } else {
        environment.removeValue(forKey: stageMarker)
        environment[bundleIdVariable] = bundleId
        // Lets `tools` in this tree notice when a rebuild replaced the binary: macOS cannot resolve
        // a responsible process whose binary is gone, so the tree must re-enter the new launcher.
        var info = stat()
        if let me = Bundle.main.executablePath, stat(me, &info) == 0 {
            environment[inodeVariable] = String(info.st_ino)
        }
        run = LauncherFailures.prepare(&environment)
        childPid = spawnChild(path: arguments[0], arguments: arguments, environment: environment, disclaim: false)
        run?.childPid = childPid
    }

    watchParentDeath()
    waitAndExit(childPid, run: run)
}
