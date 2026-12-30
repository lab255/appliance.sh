use super::inside::{self, Stop};
use super::{alone, folder, window};
use std::ffi::CString;
use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const CLASSIC: &str = r#"{"version":1,"desktop":"classic"}"#;

/// A home folder of its own, which is gone at the end.
struct Home(PathBuf);

impl Home {
    fn empty() -> Self {
        let path = std::env::temp_dir().join(format!("appliance-start-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
    fn new(choice: &str) -> Self {
        let home = Self::empty();
        let folder = home.0.join(".appliance");
        fs::create_dir(&folder).unwrap();
        // Whatever this computer gives a new folder.
        fs::set_permissions(folder, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(home.file("desktop-choice.json"), choice).unwrap();
        fs::write(home.file("desktop.lock"), "").unwrap();
        home
    }
    fn file(&self, name: &str) -> PathBuf {
        self.0.join(".appliance").join(name)
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn pipe(path: &Path) {
    let path = CString::new(path.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
}

fn take(home: &Home) -> io::Result<File> {
    alone::take_lock(&home.0, Duration::ZERO)
}

fn has_open(pid: u32, file: &Path) -> bool {
    let about = file.metadata().unwrap();
    window::has_open(pid as libc::pid_t, about.dev(), about.ino())
}

#[test]
fn only_one_app_has_the_lock() {
    let home = Home::empty();
    let first = take(&home).unwrap();
    assert_eq!(take(&home).unwrap_err().kind(), io::ErrorKind::WouldBlock);
    drop(first);
    // Not at once: while another test starts a program, that has a copy for a moment.
    let again = alone::take_lock(&home.0, Duration::from_secs(20)).unwrap();

    // The app that an update starts waits for the end of the old one.
    let old = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        drop(again);
    });
    alone::take_lock(&home.0, Duration::from_secs(20)).unwrap();
    old.join().unwrap();
}

#[test]
fn a_lock_that_is_not_the_users_own_file_is_refused() {
    let elsewhere = Home::new(CLASSIC);
    let things: [fn(&Path, &Path); 3] = [
        |lock, other| symlink(other, lock).unwrap(),
        |lock, _| fs::create_dir(lock).unwrap(),
        |lock, _| pipe(lock),
    ];
    for put in things {
        let home = Home::new(CLASSIC);
        fs::remove_file(home.file("desktop.lock")).unwrap();
        put(&home.file("desktop.lock"), &elsewhere.file("desktop.lock"));
        let error = take(&home).unwrap_err();
        assert!(!alone::cannot_be_made(&error), "{error}");
        assert_ne!(error.kind(), io::ErrorKind::WouldBlock);
    }
    let full = io::Error::from_raw_os_error(libc::ENOSPC);
    assert!(alone::cannot_be_made(&full));
    let denied = io::Error::from_raw_os_error(libc::EACCES);
    assert!(!alone::cannot_be_made(&denied));
}

#[test]
fn the_folder_may_be_elsewhere_but_only_the_user_may_change_it() {
    let elsewhere = Home::new(CLASSIC);
    let linked = Home::empty();
    symlink(elsewhere.0.join(".appliance"), linked.0.join(".appliance")).unwrap();
    let lock = take(&linked).unwrap();
    let there = take(&elsewhere).unwrap_err();
    assert_eq!(there.kind(), io::ErrorKind::WouldBlock);
    drop(lock);

    for (mode, right) in [(0o700, true), (0o755, true), (0o775, false), (0o757, false)] {
        let mode = fs::Permissions::from_mode(mode);
        fs::set_permissions(elsewhere.0.join(".appliance"), mode).unwrap();
        assert_eq!(folder(&linked.0).is_ok(), right);
    }
    // Where root's folder is, for example.
    fs::remove_file(linked.0.join(".appliance")).unwrap();
    symlink("/usr/lib", linked.0.join(".appliance")).unwrap();
    assert!(folder(&linked.0).is_err());
}

#[test]
fn only_a_whole_choice_counts() {
    let chosen = |home: &Home| inside::is_chosen(&folder(&home.0).unwrap());
    // The program that starts this app reads the same list.
    let list = include_str!("../../testdata/desktop-choice.json");
    let list: serde_json::Value = serde_json::from_str(list).unwrap();
    for case in list["cases"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(
            chosen(&Home::new(text)),
            case["means"] == "classic",
            "{text}"
        );
    }
    let padded = |length: usize| format!("{CLASSIC:<length$}");
    assert!(chosen(&Home::new(&padded(4096))));
    assert!(!chosen(&Home::new(&padded(4097))));

    let home = Home::new(CLASSIC);
    let choice = home.file("desktop-choice.json");
    fs::rename(&choice, home.file("other.json")).unwrap();
    assert!(!chosen(&home));
    symlink(home.file("other.json"), &choice).unwrap();
    assert!(!chosen(&home));
    fs::remove_file(&choice).unwrap();
    pipe(&choice);
    assert!(!chosen(&home));
}

#[test]
fn the_place_of_the_app_is_compared_as_a_whole() {
    let package = |path: &str| inside::package(Path::new(path));
    let own = "/Contents/Helpers/Appliance.app/Contents/MacOS/appliance-desktop";
    assert_eq!(
        package(&format!("/Applications/Appliance.app{own}")),
        Some("/Applications/Appliance.app".into())
    );
    for other in [
        own.to_string(),
        format!("Appliance.app{own}"),
        format!("/Applications/Appliance{own}"),
        format!("/Applications/Appliance.app{own}2"),
        "/Applications/Appliance.app/Contents/MacOS/appliance-desktop".into(),
    ] {
        assert_eq!(package(&other), None, "{other}");
    }
}

#[test]
fn the_package_can_tell_that_the_app_was_not_chosen() {
    assert_eq!(inside::status(&Stop::NotChosen), 83);
    for other in [
        Stop::End("no lock".into()),
        Stop::OpenPackage("/a.app".into()),
    ] {
        assert_eq!(inside::status(&other), 1);
    }
}

#[test]
fn an_old_macos_needs_no_choice() {
    for (version, any) in [
        ((11, 0), true),
        ((13, 4), true),
        ((13, 5), false),
        ((14, 0), false),
    ] {
        assert_eq!(inside::needs_no_choice(Some(version)), any, "{version:?}");
    }
    assert!(!inside::needs_no_choice(None));
    assert!(inside::version().unwrap() >= (11, 0));
}

#[test]
fn no_program_that_the_app_starts_has_the_lock() {
    use tauri_plugin_shell::ShellExt;
    let home = Home::empty();
    let lock = take(&home).unwrap();
    let file = home.file("desktop.lock");
    // As a starter hands it over. Not vacuous: a program does get it like this.
    let handed = unsafe { libc::fcntl(lock.as_raw_fd(), libc::F_DUPFD, 3) };
    let mut with_lock = Command::new("/bin/sleep").arg("60").spawn().unwrap();
    let got_it = has_open(with_lock.id(), &file);
    inside::close_in_programs(handed);

    let mut own = Command::new("/bin/sleep").arg("60").spawn().unwrap();
    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_shell::init())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let (_events, plugin) = app.shell().command("/bin/sleep").arg("60").spawn().unwrap();
    let terminal = portable_pty::native_pty_system()
        .openpty(portable_pty::PtySize::default())
        .unwrap();
    let mut sleep = portable_pty::CommandBuilder::new("/bin/sleep");
    sleep.arg("60");
    let mut in_terminal = terminal.slave.spawn_command(sleep).unwrap();

    let started = [own.id(), plugin.pid(), in_terminal.process_id().unwrap()];
    let found = started.map(|pid| {
        // The terminal's one may still be on its way there.
        let runs = (0..200).any(|_| {
            std::thread::sleep(Duration::from_millis(10));
            super::program(pid as libc::pid_t).is_ok_and(|path| path.ends_with("sleep"))
        });
        (runs, has_open(pid, &file))
    });
    for child in [&mut own, &mut with_lock] {
        child.kill().unwrap();
        child.wait().unwrap();
    }
    plugin.kill().unwrap();
    in_terminal.kill().unwrap();
    in_terminal.wait().unwrap();
    assert_eq!(found, [(true, false); 3]);
    assert!(got_it);
    assert!(has_open(std::process::id(), &file));
}

/// In the process that starts the app: the app asked for the other one.
static ASKED: AtomicBool = AtomicBool::new(false);

/// A package with copies of this test program, where the first starts the second.
struct Package {
    home: Home,
    app: PathBuf,
}

const STARTER: &str = "Contents/MacOS/appliance-desktop";
const INNER: &str = "Contents/Helpers/Appliance.app/Contents/MacOS/appliance-desktop";

impl Package {
    fn new(choice: &str) -> Self {
        let home = Home::new(choice);
        let app = home.0.join("Some Package.app");
        for program in [STARTER, INNER] {
            let program = app.join(program);
            fs::create_dir_all(program.parent().unwrap()).unwrap();
            fs::copy(std::env::current_exe().unwrap(), program).unwrap();
        }
        Self { home, app }
    }
    /// Runs one of the two roles at the end of this file.
    fn run(&self, program: &str, role: &str, handed: &str) -> String {
        let Output { stdout, status, .. } = Command::new(self.app.join(program))
            .args(["--ignored", "--exact", "--nocapture"])
            .arg(format!("start::tests::{role}"))
            .env("START_HOME", &self.home.0)
            .env("START_HANDED", handed)
            .env("START_INNER", self.app.join(INNER))
            .env("LC_TIME", "C")
            .env("PATH", "/tmp/evil")
            .stderr(Stdio::inherit())
            .output()
            .unwrap();
        let said = String::from_utf8(stdout).unwrap();
        assert!(status.success(), "{said}");
        let said = said.lines().find_map(|line| line.split_once("SAID "));
        said.expect("the app says what it does").1.to_string()
    }
}

#[test]
fn the_app_inside_starts_only_from_its_package_and_with_the_lock() {
    let package = Package::new(CLASSIC);
    let home = &package.home;
    let open = format!("{:?}", Stop::OpenPackage(package.app.clone()));

    let started = package.run(STARTER, "as_starter", "locked");
    let path = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
    let own = home.0.display();
    assert!(started.starts_with("starts, "), "{started}");
    for expected in [
        format!(r#""HOME={own}""#),
        format!(r#""PATH={path}:{own}/.local/bin""#),
        r#""LC_TIME=C""#.into(),
    ] {
        assert!(started.contains(&expected), "{started}");
    }
    assert!(!started.contains("START_"), "{started}");

    // Not from the program of the package, as when the user opens it: without a lock.
    assert_eq!(package.run(INNER, "as_app", "nothing"), open);

    // From the program of the package, but without the lock.
    for handed in ["nothing", "copy", "link", "other file"] {
        let said = package.run(STARTER, "as_starter", handed);
        assert!(said.starts_with("End("), "{handed}: {said}");
    }
    // Another app has it. The file is the right one, opened anew.
    let other = alone::take_lock(&home.0, Duration::from_secs(20)).unwrap();
    let said = package.run(STARTER, "as_starter", "lock");
    assert!(said.starts_with("End("), "{said}");
    drop(other);

    // The user chose the other one.
    let new = r#"{"version":1,"desktop":"new"}"#;
    fs::write(home.file("desktop-choice.json"), new).unwrap();
    let not_chosen = format!("{:?}", Stop::NotChosen);
    assert_eq!(package.run(STARTER, "as_starter", "lock"), not_chosen);
}

#[test]
#[ignore = "a role in the test above, in a process of its own"]
fn as_starter() {
    let home = PathBuf::from(std::env::var_os("START_HOME").unwrap());
    let file = |name: &str| home.join(".appliance").join(name);
    let handed = match std::env::var("START_HANDED").unwrap().as_str() {
        "lock" => Some(File::open(file("desktop.lock")).unwrap()),
        // As the package does it: the app has to use this very file, not open it anew.
        "locked" => Some(alone::take_lock(&home, Duration::ZERO).unwrap()),
        "copy" => {
            fs::copy(file("desktop.lock"), file("copy")).unwrap();
            Some(File::open(file("copy")).unwrap())
        }
        // The right name, but it is a link to a file that is handed over.
        "link" => {
            fs::rename(file("desktop.lock"), file("real")).unwrap();
            symlink(file("real"), file("desktop.lock")).unwrap();
            Some(File::open(file("real")).unwrap())
        }
        "other file" => Some(File::open("/etc/hosts").unwrap()),
        _ => None,
    };
    let fd = handed.as_ref().map(|file| file.as_raw_fd());
    let mut app = Command::new(std::env::var_os("START_INNER").unwrap());
    app.args([
        "--ignored",
        "--exact",
        "--nocapture",
        "start::tests::as_app",
    ]);
    unsafe {
        app.pre_exec(move || {
            // The file itself may be 3 here, so it moves out of the way first.
            let high = fd.map(|fd| libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10));
            libc::close(3);
            match high {
                Some(high) if libc::dup2(high, 3) == -1 => Err(io::Error::last_os_error()),
                _ => Ok(()),
            }
        });
    }
    extern "C" fn asked(_: libc::c_int) {
        ASKED.store(true, Ordering::SeqCst);
    }
    unsafe { libc::signal(libc::SIGUSR2, asked as *const () as libc::sighandler_t) };
    let app = app.output().unwrap();
    let said = String::from_utf8(app.stdout).unwrap();
    println!("{said}");
    assert!(app.status.success());
    // An app that started has asked for the other one.
    let started = said.contains("SAID starts");
    assert_eq!(ASKED.load(Ordering::SeqCst), started);
    if file("real").exists() {
        fs::rename(file("real"), file("desktop.lock")).unwrap();
    }
}

#[test]
#[ignore = "a role in the test above, in a process of its own"]
fn as_app() {
    let home = PathBuf::from(std::env::var_os("START_HOME").unwrap());
    match inside::may_start(&home, 3, false) {
        Err(stop) => println!("\nSAID {stop:?}"),
        Ok(lock) => {
            let another = alone::take_lock(&home, Duration::ZERO).unwrap_err();
            assert_eq!(another.kind(), io::ErrorKind::WouldBlock);
            inside::clear_environment(&home);
            let all: Vec<_> = std::env::vars_os()
                .map(|(name, value)| format!("{}={}", name.display(), value.display()))
                .collect();
            inside::ask_starter().unwrap();
            println!("\nSAID starts, {all:?}");
            drop(lock);
        }
    }
}
