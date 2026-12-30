// For both.test.mjs: takes the place of the earlier desktop. It has a window,
// keeps to what the launcher expects of that desktop, and writes down what it
// was given.
import AppKit

func program(_ process: pid_t) -> String? {
  var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
  guard proc_pidpath(process, &path, UInt32(path.count)) > 0, let real = realpath(path, nil) else { return nil }
  defer { free(real) }
  return String(cString: real)
}
let place = URL(fileURLWithPath: program(getpid())!).deletingLastPathComponent().deletingLastPathComponent()
  .deletingLastPathComponent()
/// What it is in, if it was made to be in another app. Otherwise it stands for one installed by itself.
let isInside = Bundle(url: place)!.object(forInfoDictionaryKey: "ApplianceInside") as? Bool == true
let package = place.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
let isOurs = { program(getppid()) == package.path + "/Contents/MacOS/appliance-desktop" }
let variables = ProcessInfo.processInfo.environment
let home = variables["HOME"]!

if isInside {
  guard isOurs() else {
    let open = Process()
    open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    // Only a test sets the home folder for one app.
    open.arguments = ["--env", "HOME=\(home)", package.path]
    try! open.run()
    open.waitUntilExit()
    exit(0)
  }
  _ = fcntl(3, F_SETFD, FD_CLOEXEC)
  var given = stat()
  var there = stat()
  guard fstat(3, &given) == 0, lstat(home + "/.appliance/desktop.lock", &there) == 0, given.st_ino == there.st_ino,
    given.st_dev == there.st_dev, flock(3, LOCK_EX | LOCK_NB) == 0
  else { exit(4) }
  let choice = try? String(contentsOfFile: home + "/.appliance/desktop-choice.json", encoding: .utf8)
  guard choice?.contains("\"classic\"") == true else { exit(5) }
}
if FileManager.default.fileExists(atPath: home + "/stand-in-fails") { exit(6) }

typealias Responsible = @convention(c) (pid_t) -> pid_t
let responsible = unsafeBitCast(
  dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid")!, to: Responsible.self)
let given: [String: Any] = [
  "pid": getpid(), "variables": variables, "arguments": Array(CommandLine.arguments.dropFirst()),
  "itself": responsible(getpid()) == getpid(),
]
try! JSONSerialization.data(withJSONObject: given).write(to: URL(fileURLWithPath: home + "/stand-in.json"))

final class Delegate: NSObject, NSApplicationDelegate {
  let window = NSWindow(
    contentRect: NSRect(x: 200, y: 200, width: 700, height: 450), styleMask: [.titled, .closable], backing: .buffered,
    defer: false)
  var button: DispatchSourceSignal?
  func applicationDidFinishLaunching(_: Notification) {
    window.title = "Appliance Classic (stand-in)"
    window.makeKeyAndOrderFront(nil)
    // A test sends this for its button in Settings.
    signal(SIGUSR1, SIG_IGN)
    button = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
    button!.setEventHandler { if isOurs() { kill(getppid(), SIGUSR2) } }
    button!.resume()
  }
}
let delegate = Delegate()
NSApplication.shared.delegate = delegate
NSApplication.shared.setActivationPolicy(.regular)
NSApplication.shared.run()
