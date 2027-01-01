use super::*;
use std::fs;
use std::net::TcpListener;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::time::Instant;

/// Long ago, so that a window, which goes by the real clock, never takes it for one that was wrong.
const NOW: u64 = 1_700_000_000_000;

/// A home folder of its own, which is gone at the end.
struct Home(PathBuf);

impl Home {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("appliance-newer-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(path.join(".appliance")).unwrap();
        let home = Self(path.canonicalize().unwrap());
        home.allow(0o700);
        home
    }
    fn allow(&self, mode: u32) {
        let folder = self.0.join(".appliance");
        fs::set_permissions(folder, fs::Permissions::from_mode(mode)).unwrap();
    }
    fn file(&self) -> PathBuf {
        self.0.join(".appliance/shell-version.json")
    }
    fn written(&self) -> String {
        fs::read_to_string(self.file()).unwrap()
    }
    fn newest(&self) -> Option<String> {
        known_in(&self.written()).unwrap().newest
    }
    /// The new desktop writes this down.
    fn theirs(&self, looked_at: u64, newest: &str) {
        let newest = Some(newest.into());
        write(&self.0, &Known { looked_at, newest }).unwrap();
    }
    /// What this app has to say as 1.76.0.
    fn known(&self) -> Option<String> {
        newer_than("1.76.0", &self.0)
    }
    /// Nothing can be written down until that is removed.
    fn taken(&self) -> PathBuf {
        let made = format!(".appliance/shell-version.json.{}", std::process::id());
        let made = self.0.join(made);
        fs::create_dir(&made).unwrap();
        made
    }
    /// Whether it asks at that time, when it gets this answer.
    fn asks(&self, now: u64, answer: Option<&str>) -> bool {
        let mut asked = false;
        let ask = || {
            asked = true;
            // It has the time by then.
            assert_eq!(read(&self.0).unwrap().unwrap().looked_at, now);
            answer.map(String::from)
        };
        let answered = look(&self.0, || now, false, ask);
        assert_eq!(answered, asked && answer.is_some());
        asked
    }
    /// A person asks for it, and gets this answer.
    fn press(&self, now: u64, answer: Option<&str>) {
        let answered = look(&self.0, || now, true, || answer.map(String::from));
        assert_eq!(answered, answer.is_some());
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn both_desktops_read_the_same_from_the_same_text() {
    // The other one reads the same list.
    let list = include_str!("../../testdata/newer-version.json");
    let list: serde_json::Value = serde_json::from_str(list).unwrap();
    let all = |name: &str| list[name].as_array().unwrap().clone();
    for case in all("answers") {
        let text = case["text"].as_str().unwrap();
        assert_eq!(version_in(text), case["version"].as_str(), "{text}");
    }
    for case in all("newer") {
        let [one, than] = ["one", "than"].map(|name| case[name].as_str().unwrap());
        assert_eq!(is_newer(one, than), case["is"] == true, "{one} {than}");
    }
    for case in all("later") {
        let known = |name: &str| {
            let is = case[name].as_object()?;
            Some(Known {
                looked_at: is["lookedAt"].as_u64().unwrap(),
                newest: is["newest"].as_str().map(String::from),
            })
        };
        let (file, look) = (known("file"), known("look").unwrap());
        let now = case["now"].as_u64().unwrap();
        let counts = match file {
            Some(file) if !is_later(&file, &look, now) => file,
            _ => look,
        };
        assert_eq!(counts.newest.as_deref(), case["is"].as_str(), "{case}");
    }
    for case in all("written") {
        let text = case["text"].as_str().unwrap();
        let says = case["says"].as_object().map(|says| Known {
            looked_at: says["lookedAt"].as_u64().unwrap(),
            newest: says["newest"].as_str().map(String::from),
        });
        assert_eq!(known_in(text), says, "{text}");
        let home = Home::new();
        fs::write(home.file(), text).unwrap();
        assert_eq!(read(&home.0).unwrap(), says, "{text}");
        // And it writes what the other one reads.
        if let Some(says) = says {
            write(&home.0, &says).unwrap();
            assert_eq!(home.written(), text);
        }
    }
}

#[test]
fn it_asks_once_a_day_also_after_a_failure() {
    let home = Home::new();
    assert!(home.asks(NOW, None));
    assert_eq!(newer_than("1.76.0", &home.0), None);
    assert!(!home.asks(NOW + DAY - 1, Some("1.77.0")));
    assert!(home.asks(NOW + DAY, Some("1.77.0")));
    assert_eq!(newer_than("1.76.0", &home.0).as_deref(), Some("1.77.0"));
    assert_eq!(newer_than("1.77.0", &home.0), None);
    // What it knew stays when it can't be asked.
    assert!(home.asks(NOW + 2 * DAY, None));
    assert_eq!(newer_than("1.76.0", &home.0).as_deref(), Some("1.77.0"));
    // The clock was ahead once.
    assert!(home.asks(NOW, None));
    let mode = fs::metadata(home.file()).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    assert_eq!(
        fs::read_dir(home.0.join(".appliance")).unwrap().count(),
        1,
        "nothing else is left"
    );
}

#[test]
fn it_does_not_ask_where_the_time_can_not_be_written_down() {
    let home = Home::new();
    home.allow(0o777);
    assert!(!home.asks(NOW, Some("1.77.0")));
    home.allow(0o700);
    assert!(!home.file().exists());
    // Nothing is written through a link, nor read.
    let other = home.0.join("other");
    let good = "{\"version\":1,\"lookedAt\":1700000000000,\"newest\":\"1.99.0\"}\n";
    fs::write(&other, good).unwrap();
    symlink(&other, home.file()).unwrap();
    assert_eq!(newer_than("1.76.0", &home.0), None);
    assert!(home.asks(NOW, Some("1.77.0")));
    assert_eq!(fs::read_to_string(&other).unwrap(), good);
    assert!(fs::symlink_metadata(home.file()).unwrap().is_file());
    fs::write(home.file(), format!("{good}{}", " ".repeat(2000))).unwrap();
    assert_eq!(read(&home.0).unwrap(), None);
}

#[test]
fn a_person_who_asks_gets_a_look_now_which_is_that_day_s() {
    let home = Home::new();
    assert!(home.asks(NOW, Some("1.77.0")));
    home.press(NOW + 1, Some("1.78.0"));
    assert_eq!(home.known().as_deref(), Some("1.78.0"));
    assert!(!home.asks(NOW + DAY, None));
    // One that fails changes nothing, leaves nothing behind, and is not that day's.
    let before = home.written();
    home.press(NOW + DAY, None);
    assert_eq!(home.written(), before);
    assert_eq!(home.known().as_deref(), Some("1.78.0"));
    assert!(home.asks(NOW + DAY + 1, None));
    // It asks for a person also where nothing can be written down.
    let home = Home::new();
    home.allow(0o777);
    home.press(NOW, Some("1.77.0"));
    assert!(!home.file().exists());
    assert_eq!(home.known().as_deref(), Some("1.77.0"));
    home.allow(0o700);
}

#[test]
fn the_answer_to_the_later_look_counts_higher_or_lower() {
    let home = Home::new();
    // It was a wrong number, and is taken back: by a press here, and by the new desktop.
    home.press(NOW, Some("9.0.0"));
    assert_eq!(home.known().as_deref(), Some("9.0.0"));
    home.press(NOW + 1, Some("1.77.0"));
    assert_eq!(home.newest().as_deref(), Some("1.77.0"));
    assert_eq!(home.known().as_deref(), Some("1.77.0"));
    home.theirs(NOW + 2, "9.0.0");
    assert_eq!(home.known().as_deref(), Some("9.0.0"));
    home.theirs(NOW + 3, "1.76.0");
    assert_eq!(home.known(), None);
}

/// Both the time before and the answer have the time of that look.
#[test]
fn what_is_read_while_the_new_desktop_waits_gives_way_to_its_answer() {
    let home = Home::new();
    home.theirs(NOW, "1.80.0");
    assert_eq!(home.known().as_deref(), Some("1.80.0"));
    home.theirs(NOW, "1.76.0");
    assert_eq!(home.known(), None);
    home.theirs(NOW, "1.81.0");
    assert_eq!(home.known().as_deref(), Some("1.81.0"));
}

#[test]
fn a_slow_answer_does_not_take_the_place_of_a_later_one() {
    for (slow, read_meanwhile, gone) in [
        ("1.80.0", false, false),
        ("1.78.0", true, false),
        // Also where the later one was read, and then it is gone.
        ("1.80.0", true, true),
    ] {
        let home = Home::new();
        home.press(NOW, Some("1.77.0"));
        let begun = std::cell::Cell::new(false);
        let now = || NOW + if begun.replace(true) { 30 } else { 10 };
        assert!(look(&home.0, now, true, || {
            home.theirs(NOW + 20, "1.79.0");
            if read_meanwhile {
                assert_eq!(home.known().as_deref(), Some("1.79.0"));
            }
            if gone {
                fs::remove_file(home.file()).unwrap();
            }
            Some(slow.into())
        }));
        assert_eq!(home.file().exists(), !gone);
        if !gone {
            assert_eq!(home.newest().as_deref(), Some("1.79.0"));
            // What only this look has read is known, too.
            fs::remove_file(home.file()).unwrap();
        }
        assert_eq!(home.known().as_deref(), Some("1.79.0"), "{slow}");
    }
}

#[test]
fn a_file_that_can_not_be_read_is_not_written_over_and_counts_once_it_can() {
    if unsafe { libc::getuid() } == 0 {
        return;
    }
    let home = Home::new();
    let allow = |mode| fs::set_permissions(home.file(), fs::Permissions::from_mode(mode)).unwrap();
    home.theirs(NOW, "1.80.0");
    allow(0);
    assert!(!home.asks(NOW + DAY, None));
    home.press(NOW + 1, Some("1.77.0"));
    allow(0o600);
    assert_eq!(home.newest().as_deref(), Some("1.80.0"));
    // That was before this look, and what is after it is not.
    assert_eq!(home.known().as_deref(), Some("1.77.0"));
    home.theirs(NOW + 2, "1.80.0");
    // What the look of the day reads is known from then on, also if it does not ask.
    assert!(!home.asks(NOW + 3, None));
    allow(0);
    assert_eq!(home.known().as_deref(), Some("1.80.0"));
}

#[test]
fn what_can_not_be_written_down_is_known_here_and_is_the_next_time() {
    let home = Home::new();
    home.press(NOW, Some("1.77.0"));
    let taken = home.taken();
    home.press(NOW + 1, Some("1.78.0"));
    assert_eq!(home.newest().as_deref(), Some("1.77.0"));
    for _ in 0..2 {
        assert_eq!(home.known().as_deref(), Some("1.78.0"));
    }
    fs::remove_dir(taken).unwrap();
    assert!(home.asks(NOW + DAY, None));
    assert_eq!(home.newest().as_deref(), Some("1.78.0"));
}

#[test]
fn it_makes_one_look_at_a_time() {
    let home = Home::new();
    let going = std::sync::atomic::AtomicUsize::new(0);
    let one = |asked| {
        look(&home.0, now, asked, || {
            use std::sync::atomic::Ordering::SeqCst;
            assert_eq!(going.fetch_add(1, SeqCst), 0);
            std::thread::sleep(Duration::from_millis(30));
            going.fetch_sub(1, SeqCst);
            Some("1.77.0".into())
        })
    };
    std::thread::scope(|scope| {
        let all: Vec<_> = (0..3).map(|_| scope.spawn(|| one(true))).collect();
        assert!(all.into_iter().all(|each| each.join().unwrap()));
    });
    // The day's look sees that they looked.
    assert!(!one(false));
}

#[test]
fn a_look_of_a_person_says_what_it_found_or_that_there_was_no_answer() {
    let home = Home::new();
    let now = |own: &str, ask: fn() -> Option<String>| {
        tauri::async_runtime::block_on(look_now(home.0.clone(), own.into(), ask))
    };
    let found = Ok(Some("1.77.0".into()));
    assert_eq!(now("1.76.0", || Some("1.77.0".into())), found);
    assert_eq!(now("1.77.0", || Some("1.77.0".into())), Ok(None));
    assert!(now("1.76.0", || None).is_err());
    assert!(now("1.76.0", || panic!("as a request can")).is_err());
    // The next one is not held up by that, and takes back what was found.
    assert_eq!(now("1.76.0", || Some("1.76.0".into())), Ok(None));
}

/// As the request itself does: it has a runtime of its own, which may not end in one of ours.
#[test]
fn a_request_can_be_made_from_the_window() {
    let home = Home::new();
    let ask = || ask("http://127.0.0.1:1/desktop/version.json", "1.76.0");
    let looked = tauri::async_runtime::block_on(look_now(home.0.clone(), "1.76.0".into(), ask));
    assert_eq!(looked, Err("there was no answer".into()));
}

/// Answers once with this, and gives back what was asked.
fn answers(answer: String) -> (Option<String>, String) {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!(
        "http://{}/desktop/version.json",
        server.local_addr().unwrap()
    );
    let asked = std::thread::spawn(move || {
        // Neither the connection nor the request is waited for without an end.
        let until = Instant::now() + Duration::from_secs(20);
        server.set_nonblocking(true).unwrap();
        let mut stream = loop {
            match server.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => panic!("{error}"),
            }
            assert!(Instant::now() < until, "nobody asked");
            std::thread::sleep(Duration::from_millis(5));
        };
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        let mut text = Vec::new();
        let mut part = [0; 1024];
        while !text.ends_with(b"\r\n\r\n") {
            let more = stream.read(&mut part).unwrap();
            assert_ne!(more, 0, "it ended before the whole request");
            text.extend_from_slice(&part[..more]);
        }
        let _ = stream.write_all(answer.as_bytes());
        // A second request would never be answered, so it would be noticed.
        String::from_utf8(text).unwrap()
    });
    (ask(&address, "1.76.0"), asked.join().unwrap())
}

#[test]
fn it_says_only_its_own_version_and_takes_only_the_right_answer() {
    let good = "{\"version\":\"1.77.0\"}";
    let whole = |status: &str, more: &str, text: &str| {
        let length = text.len();
        format!("HTTP/1.1 {status}\r\n{more}Content-Length: {length}\r\nConnection: close\r\n\r\n{text}")
    };
    let (version, asked) = answers(whole("200 OK", "", good));
    assert_eq!(version.as_deref(), Some("1.77.0"));
    let mut lines: Vec<_> = asked.trim_end().lines().map(str::to_lowercase).collect();
    lines.retain(|line| !line.starts_with("host: 127.0.0.1:"));
    lines.sort();
    assert_eq!(
        lines,
        [
            "accept: */*",
            "get /desktop/version.json http/1.1",
            "user-agent: appliance/1.76.0"
        ]
    );
    for answer in [
        whole("404 Not Found", "", good),
        whole("302 Found", "Location: http://127.0.0.1:1/other\r\n", good),
        whole("200 OK", "", "1.77.0"),
        whole("200 OK", "", &format!("{good}{}", " ".repeat(1024))),
        // It says that more is to come, and then ends.
        whole("200 OK", "", &format!("{good} ")).trim_end().into(),
    ] {
        assert_eq!(answers(answer.clone()).0, None, "{answer}");
    }
    assert!(VERSION.starts_with("https://www.appliance.sh/"));
    assert!(DOWNLOAD.starts_with("https://www.appliance.sh/"));
}
