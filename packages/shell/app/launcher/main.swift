// What macOS starts when a packaged Appliance is opened. It starts the bundled
// Node with bin/appliance-shell.mjs, which opens the windows, each in a process
// of its own. This stays with no window and no icon in the Dock: macOS sends
// what is meant for the app here, and it is passed on to the windows.
//
// A package can have the earlier desktop in it too, whole. Then this opens one
// of the two, and never both. Only a person changes which, in a question that
// this shows itself.
import AppKit
import os

let app = NSApplication.shared

/// By where this program really is. Nothing that it is told names a program.
let own = program(of: getpid())!
let place = URL(fileURLWithPath: own).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
let bundle = Bundle(url: place)!
let name = bundle.object(forInfoDictionaryKey: "CFBundleName") as! String
let contents = place.path + "/Contents"

/// The earlier desktop has the released programs in it. Without it they are beside this.
let earlier = contents + "/Helpers/Appliance.app"
let hasBoth = FileManager.default.fileExists(atPath: earlier)
let released = hasBoth ? earlier + "/Contents" : contents
let engine = released + "/Resources/vm-bin/appliance-vm"
let newRunsHere = ProcessInfo.processInfo.isOperatingSystemAtLeast(.init(majorVersion: 13, minorVersion: 5, patchVersion: 0))

let variables = ProcessInfo.processInfo.environment
/// A test of the app with only the new desktop gives it one of its own.
let home = hasBoth ? homeOfPerson() : variables["HOME"] ?? homeOfPerson()
var arguments = CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-psn_") }
var bb: [String: String] = [:]
if hasBoth {
  arguments = arguments.filter { ["catalogue", "workspace", "--demo"].contains($0) }
} else {
  // What it can be told about bb, which is otherwise looked for on the PATH. Not
  // by variables: any program can set those for all apps that are opened later.
  for (option, variable) in ["--bb": "BB_CLI", "--bb-server": "BB_SERVER_URL"] {
    guard let at = arguments.firstIndex(of: option), at + 1 < arguments.count else { continue }
    let value = arguments[at + 1]
    if isGood(value, for: option) { bb[variable] = value }
    arguments.removeSubrange(at...at + 1)
  }
}

/// A program by its full path, and a server on this computer or reached safely.
func isGood(_ value: String, for option: String) -> Bool {
  if option == "--bb" {
    var isFolder: ObjCBool = false
    let files = FileManager.default
    return value.hasPrefix("/") && files.fileExists(atPath: value, isDirectory: &isFolder) && !isFolder.boolValue
      && files.isExecutableFile(atPath: value)
  }
  guard let url = URLComponents(string: value), let host = url.host, !host.isEmpty else { return false }
  return url.scheme == "https" || url.scheme == "http" && ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host)
}

/// Also while a question is open, when nothing else on the main queue runs.
func soon(after seconds: Double = 0, _ what: @escaping () -> Void) {
  RunLoop.main.add(Timer(timeInterval: seconds, repeats: false) { _ in what() }, forMode: .common)
}

/// What people know each as.
func called(_ desktop: Desktop) -> String { desktop == .new ? name : "\(name) Classic" }

final class Launcher: NSObject, NSApplicationDelegate {
  /// The desktop that is open, or opening.
  private struct Open {
    let desktop: Desktop
    let process: pid_t
    let began = Date()
    var hasShown = false
    let end: DispatchSourceProcess
  }
  private var open: Open?
  private var folder: Folder?
  private var lock: Int32?
  /// What opens once the desktop that is open has ended.
  private var next: Desktop?
  /// The earlier desktop said that it may not start. It is not started again by this program.
  private var isRefused = false
  private var isAsking = false
  private var leaving = false
  private var signals: [DispatchSourceSignal] = []

  /// Without a window for this long, or an end this early, it did not open.
  private let patience = 60.0
  private let early = 15.0
  /// How the earlier desktop ends if it reads another choice than this did.
  private static let refusal: Int32 = 83

  func applicationDidFinishLaunching(_: Notification) {
    let asked = hasBoth && newRunsHere && NSEvent.modifierFlags.contains(.option)
    for number in [SIGTERM, SIGINT, SIGHUP, SIGUSR2] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
      // A desktop sends the last one for its button in Settings.
      source.setEventHandler { number == SIGUSR2 ? soon(self.askToSwitch) : app.terminate(nil) }
      source.resume()
      signals.append(source)
    }
    guard hasBoth else { return soon { self.start(.new) } }
    do {
      folder = try Folder(in: home)
    } catch let failure as Failure where isFull(failure) {
      // Nothing was chosen then, and the earlier desktop does not open.
    } catch {
      // Appliance Classic would not open with such a folder either.
      return soon {
        self.tell("\(name) can’t open", (error as? Failure)?.why ?? "")
        exit(1)
      }
    }
    soon {
      self.takeTurn(until: Date() + 10) {
        guard asked else { return self.start(self.chosen()) }
        guard let picked = self.askWhich(), self.keep(picked) else { exit(0) }
        self.start(picked)
      }
    }
  }

  /// Nothing can be written there, by nobody.
  private func isFull(_ failure: Failure) -> Bool { [ENOSPC, EDQUOT, EROFS].contains(failure.number) }

  private func chosen() -> Desktop { Desktop.opens(folder?.read() ?? .new, newRunsHere: newRunsHere) }

  /// Go on once no desktop is open. One that is just ending gets some time, also
  /// one from before there was a lock, whose updater put this in its place.
  private func takeTurn(until end: Date, _ then: @escaping () -> Void) {
    if let lock { close(lock) }
    lock = nil
    let listed = processes(of: classicIdentifier).map(\.processIdentifier)
    var isFree = isNoneOpen(listed: listed)
    if isFree, let folder {
      do {
        lock = try folder.lock()
        isFree = lock != nil
      } catch let failure as Failure where isFull(failure) {
        // Nobody can have it then. The new desktop opens without, the earlier one not.
      } catch let failure as Failure {
        tell("\(name) can’t open", failure.why)
        exit(1)
      } catch {}
    }
    if isFree { return then() }
    if Date() < end { return soon(after: 0.2) { self.takeTurn(until: end, then) } }
    // One that was installed by itself knows nothing of the lock.
    let apart = Set(((try? earlierDesktops()) ?? []) + listed).filter { !isInHere($0) }
    if !apart.isEmpty { tell("Another Appliance is open", "Quit it first, then open this one again.") }
    let all = apart.isEmpty
      ? ours() + processes(of: classicIdentifier) : apart.compactMap { NSRunningApplication(processIdentifier: $0) }
    let there = all.filter { $0.activationPolicy == .regular }
    if !there.isEmpty || !apart.isEmpty {
      there.forEach(bringForward)
      exit(0)
    }
    let again = ask("\(name) is still open", "It may be closing.", ["Try Again", "Close"]) == 0
    if again { soon { self.takeTurn(until: Date() + 10, then) } } else { exit(0) }
  }

  // MARK: Opening and ending

  private func start(_ desktop: Desktop) {
    placeEngine()
    var its = environment(from: variables, home: home)
    let process: pid_t
    do {
      if desktop == .new {
        its.merge(bb) { $1 }
        its["APPLIANCE_SHELL_LAUNCHER"] = String(getpid())
        if lock != nil { its["APPLIANCE_SHELL_LOCK"] = String(LOCK) }
        let command = try JSONSerialization.data(withJSONObject: [released + "/MacOS/appliance"])
        its["APPLIANCE_CLI"] = String(decoding: command, as: UTF8.self)
        its["APPLIANCE_VM"] = engine
        let node = bundle.object(forInfoDictionaryKey: "ApplianceNode") as! String
        // Without the first, any program could have Node open a port for a debugger.
        let words = ["--disable-sigusr1", contents + "/Resources/shell/bin/appliance-shell.mjs"] + arguments
        process = try run(contents + "/MacOS/" + node, words, its, lock: lock, itself: false)
      } else {
        guard lock != nil else { throw Failure(".appliance", EPERM) }
        process = try run(earlier + "/Contents/MacOS/appliance-desktop", [], its, lock: lock, itself: true)
      }
    } catch {
      return failed(desktop, (error as? Failure)?.why)
    }
    let end = DispatchSource.makeProcessSource(identifier: process, eventMask: .exit, queue: .main)
    end.setEventHandler { soon { self.ended(process) } }
    end.resume()
    open = Open(desktop: desktop, process: process, end: end)
    watch(process)
  }

  /// For an `appliance` command that was installed by itself. Whatever goes wrong
  /// with it, the desktop opens. Without the lock another Appliance could do the same now.
  private func placeEngine() {
    guard let folder, lock != nil else { return }
    do {
      try Engine.place(from: engine, in: folder, requirement: Engine.released)
    } catch {
      let why = (error as? Failure)?.why ?? "\(error)"
      Logger(subsystem: bundle.bundleIdentifier!, category: "engine")
        .error("The engine was not put in .appliance/bin. \(why, privacy: .public)")
    }
  }

  /// Until it has a window, which then comes to the front.
  private func watch(_ process: pid_t) {
    guard let open, open.process == process, !open.hasShown else { return }
    if !windows(of: open).isEmpty {
      self.open!.hasShown = true
      // It was only late: the question is no longer one.
      if isAsking { stopAsking() }
      return show()
    }
    // First, as it goes on looking while the question is there.
    soon(after: 0.3) { self.watch(process) }
    if hasBoth, next == nil, !leaving, !isAsking, Date() > open.began + patience { failed(open.desktop, nil) }
  }

  private func ended(_ process: pid_t) {
    guard let open, open.process == process else { return }
    // It is only said once that it ended, so this has to go on asking.
    guard let status = result(of: process) else { return soon(after: 0.05) { self.ended(process) } }
    self.open = nil
    open.end.cancel()
    if leaving { return app.reply(toApplicationShouldTerminate: true) }
    if let next {
      self.next = nil
      return takeTurn(until: Date() + 10) { self.start(next) }
    }
    // It was about what is no longer open.
    if isAsking { stopAsking() }
    let isRefusal = open.desktop == .classic && status & 0x7f == 0 && status >> 8 & 0xff == Launcher.refusal
    if isRefusal {
      isRefused = true
      if newRunsHere { return again(.new) }
    }
    if status == 0 && (open.hasShown || !hasBoth) { exit(0) }
    let isEarly = !open.hasShown || Date() < open.began + early
    soon { hasBoth && isEarly ? self.failed(open.desktop, nil) : self.endedLater(open.desktop, status) }
  }

  /// It was open, and nobody closed it.
  private func endedLater(_ desktop: Desktop, _ status: Int32) {
    let what = "Your apps and projects are not affected."
    guard ask("\(called(desktop)) ended unexpectedly", what, ["Open Again", "Close"]) == 0 else { exit(1) }
    again(desktop)
  }

  /// Start once the windows of the last time are gone. They close by themselves
  /// within two seconds: see bin/keeper-gone.mjs.
  private func again(_ desktop: Desktop) {
    if hasBoth { return takeTurn(until: Date() + 10) { self.start(desktop) } }
    if ours().isEmpty { return start(desktop) }
    soon(after: 0.2) { self.again(desktop) }
  }

  /// End what is open, if anything is, and then open this.
  private func change(to desktop: Desktop) {
    guard let open else { return again(desktop) }
    next = desktop
    end(open)
  }

  private func end(_ open: Open) {
    let isThere = { self.open?.process == open.process }
    let after = { (seconds: Double, number: Int32) in
      soon(after: seconds) { if isThere() { kill(open.process, number) } }
    }
    if open.desktop == .new {
      kill(open.process, SIGTERM)
      // It gives the windows three seconds, and then the server for browsers three.
      after(8, SIGKILL)
    } else {
      // As when a person quits it.
      let isAsked = NSRunningApplication(processIdentifier: open.process)?.terminate() ?? false
      after(isAsked ? 10 : 0, SIGTERM)
      after(15, SIGKILL)
    }
  }

  // MARK: Questions

  /// It has no window, or ended at once. What a person answers here stays.
  private func failed(_ desktop: Desktop, _ why: String?) {
    let what = why ?? "Your apps and projects are not affected."
    if leaving { return }
    guard hasBoth, newRunsHere, !isRefused else {
      return ask("\(called(desktop)) didn’t open", what, ["Try Again", "Close"]) == 0 ? change(to: desktop) : giveUp()
    }
    let picked = ask("\(called(desktop)) didn’t open", what, ["Try Again", "Open \(called(desktop.other))", "Close"])
    // It has a window by now, or it ended and that is asked about next.
    if picked == nil { return }
    if picked == 2 { return giveUp() }
    let wanted = picked == 0 ? desktop : desktop.other
    if keep(wanted) { change(to: wanted) } else { failed(desktop, why) }
  }

  private func askWhich() -> Desktop? {
    let now = chosen()
    let picked = ask("Which one do you want to open?", "It opens from now on, until you change it.",
      [called(now), called(now.other), "Cancel"])
    return picked == 0 ? now : picked == 1 ? now.other : nil
  }

  private func askToSwitch() {
    guard hasBoth, newRunsHere, let open, open.hasShown, !isAsking, next == nil, !leaving else { return }
    if isRefused { return tell("\(called(.classic)) can’t open now", "Quit \(name) and open it again.") }
    let other = open.desktop.other
    let what = "This closes \(called(open.desktop)). Your apps and projects keep running."
    guard ask("Switch to \(called(other))?", what, ["Switch", "Cancel"]) == 0, self.open?.process == open.process,
      keep(other)
    else { return }
    change(to: other)
  }

  /// Write down what a person chose just now.
  private func keep(_ desktop: Desktop) -> Bool {
    if chosen() == desktop { return true }
    do {
      guard let folder else { throw Failure(".appliance", EPERM) }
      try folder.write(desktop)
      return true
    } catch {
      tell("Your choice can’t be saved", (error as? Failure)?.why ?? "")
      return false
    }
  }

  private func tell(_ title: String, _ text: String) { _ = ask(title, text, ["OK"]) }

  /// The number of the button that a person pressed, or nil if the question went
  /// away by itself.
  private func ask(_ title: String, _ text: String, _ buttons: [String]) -> Int? {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = text
    buttons.forEach { alert.addButton(withTitle: $0) }
    // This is not the app in front, and there its question would be behind.
    alert.window.level = .modalPanel
    app.activate(ignoringOtherApps: true)
    isAsking = true
    // macOS may not let an app come to the front by itself, and then keys don't
    // reach the question. When it is opened, as a person does, it does.
    soon(after: 0.2) {
      guard self.isAsking, !app.isActive else { return }
      let how = NSWorkspace.OpenConfiguration()
      how.addsToRecentItems = false
      NSWorkspace.shared.openApplication(at: place, configuration: how)
    }
    defer { isAsking = false }
    let answer = alert.runModal()
    alert.window.orderOut(nil)
    return answer == .abort ? nil : answer.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
  }

  /// A question ends by itself only with the next thing that happens.
  private func stopAsking() {
    app.stopModal(withCode: .abort)
    let event = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: 0,
      windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0)
    app.postEvent(event!, atStart: true)
  }

  /// Nobody wants it open.
  private func giveUp() {
    if open == nil { exit(1) }
    app.terminate(nil)
  }

  // MARK: Windows

  /// What runs from this package, without this program.
  private func ours() -> [NSRunningApplication] {
    processes(of: bundle.bundleIdentifier!).filter {
      $0.processIdentifier != getpid() && isInHere($0.processIdentifier)
    }
  }

  private func isInHere(_ process: pid_t) -> Bool {
    program(of: process)?.hasPrefix(contents + "/") == true
  }

  /// As macOS lists them. It can be empty by mistake: see earlierDesktops.
  private func processes(of identifier: String) -> [NSRunningApplication] {
    NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
  }

  private func processes(of open: Open) -> [NSRunningApplication] {
    open.desktop == .new ? ours() : [NSRunningApplication(processIdentifier: open.process)].compactMap { $0 }
  }

  /// Its windows on the screen. Not what macOS draws for it in the menu bar, for example.
  private func windows(of open: Open) -> [[String: Any]] {
    let its = Set(processes(of: open).map(\.processIdentifier))
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    return (all as? [[String: Any]] ?? []).filter { window in
      guard let owner = window[kCGWindowOwnerPID as String] as? pid_t, its.contains(owner),
        window[kCGWindowLayer as String] as? Int == 0, let bounds = window[kCGWindowBounds as String],
        let frame = CGRect(dictionaryRepresentation: bounds as! CFDictionary)
      else { return false }
      return frame.width * frame.height > 50_000
    }
  }

  private func bringForward(_ window: NSRunningApplication) {
    if #available(macOS 14, *) {
      app.yieldActivation(to: window)
      window.activate(from: .current, options: .activateAllWindows)
    } else {
      window.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
    }
  }

  private func show() {
    guard let open else { return }
    processes(of: open).filter { $0.activationPolicy == .regular }.forEach(bringForward)
  }

  func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
    if !isAsking { show() }
    return false
  }

  /// Quitting, also when the computer shuts down: the windows first.
  func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
    guard let open else { return .terminateNow }
    leaving = true
    end(open)
    return .terminateLater
  }
}

let launcher = Launcher()
app.delegate = launcher
app.setActivationPolicy(.accessory)
app.run()
