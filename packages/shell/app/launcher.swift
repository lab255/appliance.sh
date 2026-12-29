// What macOS starts when a packaged Appliance is opened. It starts the bundled
// Node with bin/appliance-shell.mjs, which opens the windows, each in a process
// of its own. This stays with no window and no icon in the Dock: macOS sends
// what is meant for the app here, and it is passed on to the windows.
import AppKit

let app = NSApplication.shared
let bundle = Bundle.main
let name = bundle.object(forInfoDictionaryKey: "CFBundleName") as! String
let programs = bundle.executableURL!.deletingLastPathComponent()

/// What it can be told about bb, which is otherwise looked for on the PATH. Not
/// by variables: any program can set those for all apps that are opened later.
let told = ["--bb": "BB_CLI", "--bb-server": "BB_SERVER_URL"]
var arguments = CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-psn_") }
var bb: [String: String] = [:]
for (option, variable) in told {
  guard let at = arguments.firstIndex(of: option), at + 1 < arguments.count else { continue }
  let value = arguments[at + 1]
  if isGood(value, for: option) { bb[variable] = value }
  arguments.removeSubrange(at...at + 1)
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

/// The same however it was opened: of the variables it gets, only those that say
/// who and where the person is. Others could name code to load, programs to run
/// or servers to go through.
func environment() -> [String: String] {
  let kept = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING"]
  var all = ProcessInfo.processInfo.environment.filter { kept.contains($0.key) || $0.key.hasPrefix("LC_") }
  all.merge(bb) { $1 }
  all["APPLIANCE_SHELL_LAUNCHER"] = String(getpid())
  let command = try! JSONSerialization.data(withJSONObject: [programs.appendingPathComponent("appliance").path])
  all["APPLIANCE_CLI"] = String(decoding: command, as: UTF8.self)
  all["APPLIANCE_VM"] = bundle.resourceURL!.appendingPathComponent("vm-bin/appliance-vm").path

  // The system's own, and those a terminal would look in.
  var path = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
  for folder in ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", NSHomeDirectory() + "/.local/bin"]
  where FileManager.default.fileExists(atPath: folder) {
    path.append(folder)
  }
  all["PATH"] = path.joined(separator: ":")
  return all
}

final class Launcher: NSObject, NSApplicationDelegate {
  private var windows: Process?
  private var leaving = false
  private var signals: [DispatchSourceSignal] = []

  func applicationDidFinishLaunching(_: Notification) {
    for number in [SIGTERM, SIGINT, SIGHUP] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
      source.setEventHandler { app.terminate(nil) }
      source.resume()
      signals.append(source)
    }
    start()
  }

  private func start() {
    let node = Process()
    node.executableURL = programs.appendingPathComponent(bundle.object(forInfoDictionaryKey: "ApplianceNode") as! String)
    let shell = bundle.resourceURL!.appendingPathComponent("shell/bin/appliance-shell.mjs").path
    // Without it, any program could have Node open a port for a debugger.
    node.arguments = ["--disable-sigusr1", shell] + arguments
    node.environment = environment()
    node.terminationHandler = { ended in DispatchQueue.main.async { self.ended(ended.terminationStatus) } }
    do {
      try node.run()
      windows = node
      show(until: Date() + 30)
    } catch {
      ended(1)
    }
  }

  private func ended(_ status: Int32) {
    windows = nil
    if leaving { return app.reply(toApplicationShouldTerminate: true) }
    if status == 0 { exit(0) }
    let alert = NSAlert()
    alert.messageText = "\(name) ended unexpectedly"
    alert.informativeText = "Your apps and projects are not affected."
    alert.addButton(withTitle: "Open Again")
    alert.addButton(withTitle: "Close")
    app.activate(ignoringOtherApps: true)
    if alert.runModal() == .alertFirstButtonReturn { startAgain(status, from: Date() + 2) } else { exit(status) }
  }

  /// Start once the windows of the last time are gone. They close by themselves
  /// within two seconds: see bin/keeper-gone.mjs.
  private func startAgain(_ status: Int32, from begin: Date) {
    if Date() >= begin {
      if others().isEmpty { return start() }
      if Date() > begin + 10 { return ended(status) }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.startAgain(status, from: begin) }
  }

  private func others() -> [NSRunningApplication] {
    NSRunningApplication.runningApplications(withBundleIdentifier: bundle.bundleIdentifier!)
      .filter { $0.processIdentifier != getpid() }
  }

  /// Bring the windows to the front, as soon as there are any.
  private func show(until end: Date = Date()) {
    let open = others().filter { $0.activationPolicy == .regular }
    for window in open {
      if #available(macOS 14, *) {
        app.yieldActivation(to: window)
        window.activate(from: .current, options: .activateAllWindows)
      } else {
        window.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
      }
    }
    if open.isEmpty && Date() < end {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.show(until: end) }
    }
  }

  func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
    show()
    return false
  }

  /// Quitting, also when the computer shuts down: the windows first.
  func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
    guard let windows else { return .terminateNow }
    leaving = true
    windows.terminate()
    // It gives the windows three seconds. They close without it too.
    DispatchQueue.main.asyncAfter(deadline: .now() + 6) { kill(windows.processIdentifier, SIGKILL) }
    return .terminateLater
  }
}

let launcher = Launcher()
app.delegate = launcher
app.setActivationPolicy(.accessory)
app.run()
