//! The guest's admin kubeconfig: read through the engine's own channel, and
//! accepted only when it is complete.

use anyhow::{bail, Result};
use base64::Engine;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use yaml_rust2::{Yaml, YamlLoader};

const LIMIT: Duration = Duration::from_secs(30);
/// One attempt, so that a single silent one leaves time for another.
const ATTEMPT_LIMIT: Duration = Duration::from_secs(10);
const PAUSE: Duration = Duration::from_millis(500);

/// What k3s writes. Our forward has the same address, only the port can differ.
const GUEST_SERVER: &str = "https://127.0.0.1:6443";

/// Read the file for use on the host. `stop` is set when the VM is stopping:
/// on Windows, one more command would start it again.
pub(crate) fn read(name: &str, api_port: u16, stop: &AtomicBool) -> Result<String> {
    read_with(LIMIT, stop, |limit| {
        let text = crate::guest_exec::run_wrapped_within(name, "cat /etc/rancher/k3s/k3s.yaml", limit).ok()?;
        for_host(&text, api_port)
    })
}

fn read_with(
    limit: Duration,
    stop: &AtomicBool,
    mut attempt: impl FnMut(Duration) -> Option<String>,
) -> Result<String> {
    let deadline = Instant::now() + limit;
    loop {
        if stop.load(Ordering::Acquire) {
            bail!("the VM is stopping");
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            // Not what the guest said: it could have the key in it.
            bail!("could not read the guest's kubeconfig within {}s", limit.as_secs());
        }
        if let Some(kubeconfig) = attempt(left.min(ATTEMPT_LIMIT)) {
            return Ok(kubeconfig);
        }
        std::thread::sleep(PAUSE.min(deadline.saturating_duration_since(Instant::now())));
    }
}

/// The same file with the port the host forwards, or None while it is
/// incomplete: k3s does not write it in one step.
fn for_host(text: &str, api_port: u16) -> Option<String> {
    is_complete(text, GUEST_SERVER)?;
    let server = format!("https://127.0.0.1:{api_port}");
    let host = text.replace(&format!("server: {GUEST_SERVER}"), &format!("server: {server}"));
    let host = format!("{}\n", host.trim_end());
    // Written in another way, the address would not have been found above.
    is_complete(&host, &server)?;
    Some(host)
}

fn is_complete(text: &str, server: &str) -> Option<()> {
    let files = YamlLoader::load_from_str(text).ok()?;
    let [file] = files.as_slice() else { return None };
    let context = named(file, "contexts", "context", &file["current-context"])?;
    let cluster = named(file, "clusters", "cluster", &context["cluster"])?;
    let user = named(file, "users", "user", &context["user"])?;
    let complete = cluster["server"].as_str() == Some(server)
        && is_pem(&cluster["certificate-authority-data"], "CERTIFICATE")
        && is_pem(&user["client-certificate-data"], "CERTIFICATE")
        && is_pem(&user["client-key-data"], "PRIVATE KEY");
    complete.then_some(())
}

/// The entry of `list` that has this name.
fn named<'a>(file: &'a Yaml, list: &str, entry: &str, name: &Yaml) -> Option<&'a Yaml> {
    let name = name.as_str()?;
    let found = file[list].as_vec()?.iter().find(|item| item["name"].as_str() == Some(name))?;
    Some(&found[entry])
}

/// Base64 cut at the right place still decodes, so look for the last line too.
fn is_pem(value: &Yaml, kind: &str) -> bool {
    let decoded = value.as_str().and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok());
    let text = decoded.and_then(|bytes| String::from_utf8(bytes).ok()).unwrap_or_default();
    text.starts_with("-----BEGIN ") && text.trim_end().ends_with(&format!("{kind}-----")) && text.contains("-----END ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pem(kind: &str) -> String {
        let body = "MHcCAQEEIA".repeat(12);
        base64::engine::general_purpose::STANDARD.encode(format!("-----BEGIN {kind}-----\n{body}\n-----END {kind}-----\n"))
    }

    /// The shape of the file k3s v1.31 writes.
    fn file() -> String {
        format!(
            "apiVersion: v1\nclusters:\n- cluster:\n    certificate-authority-data: {cert}\n    server: https://127.0.0.1:6443\n  name: default\ncontexts:\n- context:\n    cluster: default\n    user: default\n  name: default\ncurrent-context: default\nkind: Config\npreferences: {{}}\nusers:\n- name: default\n  user:\n    client-certificate-data: {cert}\n    client-key-data: {key}\n",
            cert = pem("CERTIFICATE"),
            key = pem("EC PRIVATE KEY"),
        )
    }

    #[test]
    fn only_the_port_changes() {
        let changed = for_host(&file(), 16443).unwrap();
        assert_eq!(changed, file().replace("127.0.0.1:6443", "127.0.0.1:16443"));
        assert_eq!(for_host(file().trim_end(), 6443).unwrap(), file());
    }

    #[test]
    fn a_file_cut_anywhere_is_not_complete() {
        let whole = file();
        // The last four characters are only the newline after the key.
        let end = whole.trim_end().len() - 4;
        assert!(whole[..end - 8].contains("client-key-data: "), "some cuts are inside the key");
        for cut in 0..end {
            assert_eq!(for_host(&whole[..cut], 6443), None, "cut at {cut} of {end}");
        }
    }

    #[test]
    fn every_part_has_to_be_there_and_fit() {
        for (part, instead) in [
            ("current-context: default", "current-context: other"),
            ("    cluster: default", "    cluster: other"),
            ("    user: default", "    user: other"),
            ("server: https://127.0.0.1:6443", "server: https://10.0.0.1:6443"),
            ("client-key-data: ", "client-key-data: !"),
            ("kind: Config", "kind: ["),
        ] {
            let broken = file().replacen(part, instead, 1);
            assert_ne!(broken, file(), "{part}");
            assert_eq!(for_host(&broken, 6443), None, "{instead}");
        }
    }

    #[test]
    fn a_file_whose_port_would_not_change_is_refused() {
        for other in ["server: \"https://127.0.0.1:6443\"", "server:  https://127.0.0.1:6443"] {
            let file = file().replace("server: https://127.0.0.1:6443", other);
            assert!(for_host(&file, 6443).is_some(), "{other} is the right address");
            assert_eq!(for_host(&file, 16443), None, "{other}");
        }
    }

    #[test]
    fn more_than_one_document_is_refused() {
        assert_eq!(for_host(&format!("{0}---\n{0}", file()), 6443), None);
    }

    #[test]
    fn it_tries_again_until_the_file_is_complete() {
        let mut answers = [None, Some("file".to_string())].into_iter();
        let read = read_with(LIMIT, &AtomicBool::new(false), |_| answers.next().unwrap());
        assert_eq!(read.unwrap(), "file");
    }

    #[test]
    fn it_gives_up_at_the_limit() {
        let start = Instant::now();
        let read = read_with(Duration::from_millis(200), &AtomicBool::new(false), |limit| {
            assert!(limit <= Duration::from_millis(200));
            std::thread::sleep(limit);
            None
        });
        assert!(read.is_err() && start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn it_sends_no_command_once_the_vm_is_stopping() {
        let stop = AtomicBool::new(false);
        let mut attempts = 0;
        let read = read_with(LIMIT, &stop, |_| {
            attempts += 1;
            stop.store(true, Ordering::Release);
            None
        });
        assert!(read.unwrap_err().to_string().contains("stopping"));
        assert_eq!(attempts, 1);
    }
}
