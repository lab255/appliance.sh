// For launcher.test.mjs: runs one part of the launcher, and shows nothing.
import Foundation

let words = Array(CommandLine.arguments.dropFirst())
func say(_ what: Any) { print(what) }
do {
  switch words[0] {
  case "read": say(try Folder(in: words[1]).read().rawValue)
  case "write": try Folder(in: words[1]).write(Desktop(rawValue: words[2])!)
  case "engine":
    // The launcher itself has only the one requirement. Here it can be another.
    let requirement = words.count > 3 ? words[3] : Engine.released
    try Engine.place(from: words[2], in: Folder(in: words[1]), requirement: requirement)
  case "opens": say(Desktop.opens(Desktop(rawValue: words[1])!, newRunsHere: words[2] == "yes").rawValue)
  case "lock":
    guard let _ = try Folder(in: words[1]).lock() else { say("busy"); break }
    say("held")
    fflush(stdout)
    // Until what started it lets go.
    _ = readLine()
  case "start":
    // Starts the rest of the words with the lock, ends, and leaves it with that.
    guard let lock = try Folder(in: words[1]).lock() else { say("busy"); break }
    // Such as the system's own libraries leave open: nothing says that it is only for here.
    // Not with the number of the lock, which would hide it.
    guard fcntl(open("/etc/hosts", O_RDONLY), F_DUPFD, 20) >= 20 else { exit(65) }
    let variables = environment(from: ProcessInfo.processInfo.environment, home: words[1])
    let itself = words[2] == "itself"
    let started = try run(words[3], Array(words.dropFirst(4)), variables, lock: lock, itself: itself)
    if words[2] == "leave" { break }
    var status: Int32 = 0
    waitpid(started, &status, 0)
    exit(status == 0 ? 0 : 1)
  case "ends":
    // What is known of the rest of the words, a program, before it ended and after.
    let started = try run(words[1], Array(words.dropFirst(2)), [:], lock: nil, itself: false)
    say(result(of: started).map(String.init) ?? "not yet")
    var status: Int32?
    while status == nil { status = result(of: started) }
    say(status!)
    say(result(of: started)!)
  case "earlier": say(try earlierDesktops().map(String.init).joined(separator: " "))
  case "none-open":
    // Until none is open, as the launcher looks, or for a second.
    let end = Date() + 1
    var isFree = false
    while !isFree, Date() < end {
      isFree = isNoneOpen(listed: words.dropFirst().compactMap { pid_t($0) })
      if !isFree { usleep(50_000) }
    }
    say(isFree ? "none" : "goes on looking")
  case "home": say(homeOfPerson())
  case "responsible":
    // Who macOS asks for permissions for: this process, or what started it.
    typealias Responsible = @convention(c) (pid_t) -> pid_t
    let found = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid")!
    say(unsafeBitCast(found, to: Responsible.self)(getpid()) == getpid() ? "itself" : "another")
  default: exit(64)
  }
} catch let failure as Failure {
  FileHandle.standardError.write(Data("\(failure.why)\n".utf8))
  exit(1)
}
