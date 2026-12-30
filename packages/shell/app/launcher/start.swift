// Starting one of the two desktops. Nothing here shows anything:
// ../launcher-check runs it for the tests.
import Foundation

/// The program of a process, by where it really is.
func program(of process: pid_t) -> String? {
  var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
  guard proc_pidpath(process, &path, UInt32(path.count)) > 0, let real = realpath(path, nil) else { return nil }
  defer { free(real) }
  return String(cString: real)
}

/// Which variables both desktops get: only those that say who and where the
/// person is. Others could name code to load, programs to run or servers to go
/// through, and any program can set them for all apps that are opened later.
func environment(from all: [String: String], home: String) -> [String: String] {
  let kept = ["USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING"]
  var these = all.filter { kept.contains($0.key) || $0.key.hasPrefix("LC_") }
  these["HOME"] = home
  // The system's own, and those a terminal would look in.
  var path = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
  for folder in ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", home + "/.local/bin"]
  where FileManager.default.fileExists(atPath: folder) {
    path.append(folder)
  }
  these["PATH"] = path.joined(separator: ":")
  return these
}

/// The home folder of the person, as the computer knows it. A variable can be set to another.
func homeOfPerson() -> String { String(cString: getpwuid(getuid()).pointee.pw_dir) }

/// The number of the lock in what is started, after the three that every program has.
let LOCK: Int32 = 3

/// Start it with these variables and no others, and of what is open here with
/// only the lock. `itself`: macOS asks for its permissions in its own name, as
/// if a person had opened it, and not in the name of this program.
func run(_ program: String, _ arguments: [String], _ variables: [String: String], lock: Int32?, itself: Bool) throws
  -> pid_t
{
  var attributes: posix_spawnattr_t?
  var files: posix_spawn_file_actions_t?
  posix_spawnattr_init(&attributes)
  posix_spawn_file_actions_init(&files)
  defer {
    posix_spawnattr_destroy(&attributes)
    posix_spawn_file_actions_destroy(&files)
  }
  func must(_ number: Int32, _ what: String) throws { if number != 0 { throw Failure(what, number) } }

  // This program leaves some signals to be handled later. That is not for others.
  var none = sigset_t()
  var all = sigset_t()
  sigemptyset(&none)
  sigfillset(&all)
  try must(posix_spawnattr_setsigmask(&attributes, &none), "signals")
  try must(posix_spawnattr_setsigdefault(&attributes, &all), "signals")
  let flags = POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF
  try must(posix_spawnattr_setflags(&attributes, Int16(flags)), "flags")
  for file in 0...2 as ClosedRange<Int32> { try must(posix_spawn_file_actions_addinherit_np(&files, file), "files") }
  if let lock { try must(posix_spawn_file_actions_adddup2(&files, lock, LOCK), "files") }

  if itself {
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    // Apple describes it nowhere. Without it nothing is started: the permissions
    // that a person gave the one app would then be asked for, or used, by the other.
    guard let found = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else {
      throw Failure("responsibility", ENOTSUP)
    }
    try must(unsafeBitCast(found, to: Disclaim.self)(&attributes, 1), "responsibility")
  }

  let words = ([program] + arguments).map { strdup($0) } + [nil]
  let named = variables.map { strdup("\($0.key)=\($0.value)") } + [nil]
  defer { (words + named).forEach { free($0) } }
  var process: pid_t = 0
  try must(posix_spawn(&process, program, &files, &attributes, words, named), program)
  return process
}

/// How a program that this started ended, or nil as long as that is not known.
/// macOS can say that it has ended a moment before it says how.
func result(of process: pid_t) -> Int32? {
  var status: Int32 = 0
  let found = waitpid(process, &status, WNOHANG)
  if found == process { return status }
  // Nobody else asks for it. If it was lost all the same, it did not end well.
  return found < 0 && errno != EINTR ? 1 << 8 : nil
}
