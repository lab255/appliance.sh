// Which of the two desktops opens, and that only one of them is open. Nothing
// here shows anything: ../launcher-check runs it for the tests.
import Foundation

enum Desktop: String {
  case new, classic
  var other: Desktop { self == .new ? .classic : .new }

  /// The new one needs a macOS that the earlier one does not.
  static func opens(_ choice: Desktop, newRunsHere: Bool) -> Desktop { newRunsHere ? choice : .classic }
}

struct Failure: Error {
  let why: String
  let number: Int32
  init(_ what: String, _ number: Int32 = errno) {
    why = "\(what): \(String(cString: strerror(number)))"
    self.number = number
  }
  init(saying why: String, _ number: Int32) {
    self.why = why
    self.number = number
  }
}

/// The folder `.appliance` of the person, which can be a link, to another disk for
/// example. It is found and opened once, and all else is reached from there. It
/// may not belong to someone else, or be open to others for writing. A file in it
/// may not be a link either.
final class Folder {
  static let choice = "desktop-choice.json"
  static let lock = "desktop.lock"
  /// More than any choice has.
  static let most = 4096
  private let folder: Int32
  private let path: String

  /// Nothing in it, and nothing that it is, is changed if it does not pass.
  private init(opened folder: Int32, at path: String) throws {
    var its = stat()
    guard fstat(folder, &its) == 0, its.st_uid == getuid(), its.st_mode & (S_IWGRP | S_IWOTH) == 0 else {
      close(folder)
      throw Failure(saying: "Other people can change the folder \(path).", EPERM)
    }
    self.folder = folder
    self.path = path
  }

  convenience init(in home: String) throws {
    let path = home + "/.appliance"
    if mkdir(path, 0o700) != 0 && errno != EEXIST { throw Failure(path) }
    guard let real = realpath(path, nil) else { throw Failure(path) }
    defer { free(real) }
    let folder = open(real, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard folder >= 0 else { throw Failure(path) }
    try self.init(opened: folder, at: String(cString: real))
  }

  /// A folder in it, which may not be a link. It is made if it is not there.
  func inner(_ name: String) throws -> Folder {
    if mkdirat(folder, name, 0o700) != 0 && errno != EEXIST { throw Failure(name) }
    let inner = openat(folder, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard inner >= 0 else { throw Failure(name) }
    return try Folder(opened: inner, at: "\(path)/\(name)")
  }
  deinit { close(folder) }

  /// A regular file of this person, or nothing.
  private func file(_ name: String, _ how: Int32) -> (Int32, stat)? {
    // One that is no regular file could keep this waiting.
    let file = openat(folder, name, how | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
    guard file >= 0 else { return nil }
    var its = stat()
    if fstat(file, &its) == 0, its.st_mode & S_IFMT == S_IFREG, its.st_uid == getuid() { return (file, its) }
    close(file)
    return nil
  }

  /// What was chosen. Whatever is not exactly a choice is none, and then it is the
  /// new one. The earlier desktop reads it too before it starts, by the same cases:
  /// see packages/desktop/testdata. What is read as `classic` here has to be that there.
  func read() -> Desktop {
    guard let (file, its) = file(Folder.choice, O_RDONLY) else { return .new }
    defer { close(file) }
    guard its.st_size <= Folder.most else { return .new }
    var bytes = [UInt8](repeating: 0, count: Folder.most + 1)
    var count = 0
    while count < bytes.count {
      let more = bytes.withUnsafeMutableBytes { Darwin.read(file, $0.baseAddress! + count, $0.count - count) }
      if more < 0 { return .new }
      if more == 0 { break }
      count += more
    }
    guard count <= Folder.most else { return .new }
    // As it is. What is not text becomes a sign that no choice has.
    let text = String(decoding: bytes[..<count], as: UTF8.self)
    let version = #""version"\s*:\s*1"#
    let desktop = #""desktop"\s*:\s*"(?:new|classic)""#
    let whole = #"\A\s*\{\s*(?:\#(version)\s*,\s*\#(desktop)|\#(desktop)\s*,\s*\#(version))\s*\}\s*\z"#
      .replacingOccurrences(of: #"\s"#, with: #"[ \t\r\n]"#)
    let all = NSRange(location: 0, length: text.utf16.count)
    guard try! NSRegularExpression(pattern: whole).firstMatch(in: text, range: all) != nil else { return .new }
    return text.contains(#""classic""#) ? .classic : .new
  }

  func write(_ desktop: Desktop) throws {
    let text = "{\"version\":1,\"desktop\":\"\(desktop.rawValue)\"}\n"
    try replace(Folder.choice, with: Array(text.utf8), mode: 0o600)
  }

  /// In a new file that then takes the name, so that nothing is ever written through
  /// what is there. Who has that open keeps it. `check` gets the path of the new file
  /// before it takes the name.
  func replace(_ name: String, with bytes: [UInt8], mode: mode_t, check: (String) throws -> Void = { _ in }) throws {
    let made = ".\(name).\(UUID().uuidString)"
    let file = openat(folder, made, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode)
    guard file >= 0 else { throw Failure(name) }
    var isPlaced = false
    defer { if !isPlaced { unlinkat(folder, made, 0) } }
    do {
      defer { close(file) }
      var count = 0
      while count < bytes.count {
        let more = bytes.withUnsafeBytes { Darwin.write(file, $0.baseAddress! + count, $0.count - count) }
        guard more > 0 else { throw Failure(name) }
        count += more
      }
      guard fsync(file) == 0 else { throw Failure(name) }
    }
    try check("\(path)/\(made)")
    guard renameat(folder, made, folder, name) == 0 else { throw Failure(name) }
    isPlaced = true
  }

  /// Whether this is a regular file of this person with just these bytes, which they
  /// can run and nobody else can change.
  func has(_ name: String, with bytes: [UInt8]) -> Bool {
    guard let (file, its) = file(name, O_RDONLY) else { return false }
    defer { close(file) }
    guard its.st_mode & (S_IXUSR | S_IWGRP | S_IWOTH) == S_IXUSR, its.st_size == bytes.count else { return false }
    return (try? contents(of: file, name)) == bytes
  }

  /// The lock that says one of the desktops is open, or nil while another has it.
  /// It holds until all that were given this descriptor have closed it or ended,
  /// however they ended. The file stays: a new one would be another lock.
  func lock() throws -> Int32? {
    guard let (file, _) = file(Folder.lock, O_RDWR | O_CREAT) else { throw Failure(Folder.lock) }
    if flock(file, LOCK_EX | LOCK_NB) == 0 { return file }
    let number = errno
    close(file)
    if number == EWOULDBLOCK { return nil }
    throw Failure(Folder.lock, number)
  }
}

/// All of an open file.
func contents(of file: Int32, _ name: String) throws -> [UInt8] {
  var all: [UInt8] = []
  var part = [UInt8](repeating: 0, count: 1 << 20)
  while true {
    let more = read(file, &part, part.count)
    if more < 0 { throw Failure(name) }
    if more == 0 { return all }
    all += part[..<more]
  }
}

/// The processes of the earlier desktop that this person has open, wherever it is
/// installed. By what the system itself knows of all processes, and it throws when
/// that can't be read. The list of apps that AppKit asks for can't say that it
/// failed, and is empty for some milliseconds now and then, while others start.
func earlierDesktops() throws -> [pid_t] {
  let all = try processesOfPerson()
  // It has this one in it, or it is not that list.
  guard all.contains(where: { $0.p_pid == getpid() }) else { throw Failure("processes", ESRCH) }
  return all.filter(isEarlierDesktop).map(\.p_pid)
}

/// Whether no earlier desktop is open, by both lists. `listed` is what AppKit's has.
/// If it is not known, that is a no: then the launcher goes on looking.
func isNoneOpen(listed: [pid_t]) -> Bool {
  guard let found = try? earlierDesktops() else { return false }
  return found.isEmpty && listed.isEmpty
}

private func processesOfPerson() throws -> [extern_proc] {
  var what = [CTL_KERN, KERN_PROC, KERN_PROC_UID, Int32(bitPattern: getuid())]
  let one = MemoryLayout<kinfo_proc>.stride
  // More can start between asking how many there are and getting them.
  for _ in 0..<10 {
    var size = 0
    guard sysctl(&what, 4, nil, &size, nil, 0) == 0 else { throw Failure("processes") }
    var all = [kinfo_proc](repeating: kinfo_proc(), count: size / one + 64)
    size = all.count * one
    if sysctl(&what, 4, &all, &size, nil, 0) == 0 { return all.prefix(size / one).map(\.kp_proc) }
    guard errno == ENOMEM else { throw Failure("processes") }
  }
  throw Failure("processes", ENOMEM)
}

/// Apple describes it nowhere. The system knows the name that a program was signed
/// with as long as it runs, also when an update has just taken its files away.
@_silgen_name("csops")
private func csops(_ process: pid_t, _ what: UInt32, _ into: UnsafeMutableRawPointer, _ size: Int) -> Int32

private func isEarlierDesktop(_ process: extern_proc) -> Bool {
  guard process.p_pid != getpid(), Int32(process.p_stat) != SZOMB else { return false }
  // Eight bytes about it are before the name.
  var signed = [UInt8](repeating: 0, count: 1024)
  if csops(process.p_pid, 11, &signed, signed.count) == 0 {
    return String(decoding: signed[8...].prefix { $0 != 0 }, as: UTF8.self) == classicIdentifier
  }
  // Not known: then it is one if its program is called the same, and it has not
  // ended by now. The system keeps the first 16 letters.
  let name = withUnsafeBytes(of: process.p_comm) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
  return name == "appliance-deskto" && kill(process.p_pid, 0) == 0
}

/// Every one that was released for a Mac is signed with it.
let classicIdentifier = "sh.appliance.desktop"
