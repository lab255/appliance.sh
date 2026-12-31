use super::*;
use std::fs;
use std::net::TcpListener;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::PathBuf;
use std::time::Instant;

const NOW: u64 = 1_800_000_000_000;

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
    /// Whether it asks at that time, when it gets this answer.
    fn asks(&self, now: u64, answer: Option<&str>) -> bool {
        let mut asked = false;
        let _ = look(&self.0, now, || {
            asked = true;
            // It has the time by then.
            assert_eq!(read(&self.0).unwrap().looked_at, now);
            answer.map(String::from)
        });
        asked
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
    for case in all("written") {
        let text = case["text"].as_str().unwrap();
        let says = case["says"].as_object().map(|says| Known {
            looked_at: says["lookedAt"].as_u64().unwrap(),
            newest: says["newest"].as_str().map(String::from),
        });
        assert_eq!(known_in(text), says, "{text}");
        let home = Home::new();
        fs::write(home.file(), text).unwrap();
        assert_eq!(read(&home.0), says, "{text}");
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
    let good = "{\"version\":1,\"lookedAt\":1800000000000,\"newest\":\"1.99.0\"}\n";
    fs::write(&other, good).unwrap();
    symlink(&other, home.file()).unwrap();
    assert_eq!(newer_than("1.76.0", &home.0), None);
    assert!(home.asks(NOW, Some("1.77.0")));
    assert_eq!(fs::read_to_string(&other).unwrap(), good);
    assert!(fs::symlink_metadata(home.file()).unwrap().is_file());
    fs::write(home.file(), format!("{good}{}", " ".repeat(2000))).unwrap();
    assert_eq!(read(&home.0), None);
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
