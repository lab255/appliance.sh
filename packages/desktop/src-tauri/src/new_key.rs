//! Most servers give a key out once, so the desktop asks for one only when it
//! can save it, and puts it in a file of its own until it is saved.
//! Mirrors new-key.ts in the CLI.
use crate::{
    cluster_keychain_account, cluster_store_key, home_dir, put_key, stored_key, write_secret_file, ApiKey,
    CredentialStore, HostError, StoreError, SHARED_PROFILES_DIR,
};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// It is an error when the credential store or one of these files would not take
/// a new key now. No login is touched. Read what the files have before this.
pub fn check_it_can_be_saved(
    store: &impl CredentialStore,
    files: &[&Path],
) -> Result<(), HostError> {
    for file in files {
        // Not a file that is only read-only for its owner: a new one can take its
        // place. macOS has a flag against that, and on Windows read-only is one.
        match fs::OpenOptions::new().write(true).open(file) {
            Err(error)
                if error.kind() == io::ErrorKind::PermissionDenied
                    && (cfg!(windows) || error.raw_os_error() == Some(1)) =>
            {
                return Err(error.into());
            }
            _ => {}
        }
        // In the way that a new key is kept.
        let folder = file.parent().unwrap_or(Path::new("."));
        fs::remove_file(new_secret_file(folder, "appliance-test", b"test")?)?;
    }
    let account = cluster_keychain_account(&format!("appliance-test-{}", uuid::Uuid::new_v4()));
    let key = ApiKey {
        id: "test".into(),
        secret: "test".into(),
    };
    let kept = put_key(store, &account, &key, false).and_then(|()| stored_key(store, &account));
    // It can be there also after an error, and that one is the one that counts.
    let removed = store.delete(&cluster_store_key(&account)?);
    let kept = kept?;
    removed?;
    if kept != Some(key) {
        let error = "the credential store did not keep a test entry";
        return Err(StoreError::Internal(error.into()).into());
    }
    Ok(())
}

/// A new key in a file of its own, from the moment that it is there until it is
/// saved. The file stays when this is dropped.
pub struct KeptKey {
    api_url: String,
    key_id: String,
    /// None when no folder took one.
    file: Option<PathBuf>,
}

/// Put a new key in a file that only this user can read, before anything else is
/// done with it.
pub fn keep_key(api_url: &str, key: &ApiKey) -> KeptKey {
    let home = home_dir();
    let folders = [
        home.as_ref().map(|home| home.join(SHARED_PROFILES_DIR)),
        home,
        Some(std::env::temp_dir()),
    ];
    keep_key_in(folders.into_iter().flatten(), api_url, key)
}

fn keep_key_in(mut folders: impl Iterator<Item = PathBuf>, api_url: &str, key: &ApiKey) -> KeptKey {
    let value = serde_json::json!({
        "type": "appliance-unsaved-key", "version": 1,
        "apiUrl": api_url, "keyId": key.id, "secret": key.secret,
    });
    let value = format!("{value:#}");
    KeptKey {
        api_url: api_url.to_string(),
        key_id: key.id.clone(),
        file: folders
            .find_map(|folder| new_secret_file(&folder, "unsaved-key", value.as_bytes()).ok()),
    }
}

impl KeptKey {
    /// Remove the file: the key is saved, and was read back.
    pub fn remove(self) {
        if let Some(Err(error)) = self.file.as_ref().map(fs::remove_file) {
            eprintln!(
                "warn: the file with the key {} could not be deleted: {error}",
                self.key_id
            );
        }
    }

    /// What to tell the user: never the key. `profile` is the name to save it as.
    pub fn how_to_save(&self, profile: &str) -> String {
        let (id, address) = (&self.key_id, shown_address(&self.api_url));
        let Some(file) = &self.file else {
            return format!(
                "The new key {id} for {address} could not be kept in a file either: it is lost, so \
                 remove it on the server."
            );
        };
        let file = file.display().to_string();
        format!(
            "The new key {id} for {address} is in {file}. To save it, run: appliance login \
             --profile {} --key-file {}\nThat also deletes the file, when the login worked.",
            argument(profile),
            argument(&file)
        )
    }
}

/// Only the origin: a password or a key can be in the rest.
fn shown_address(url: &str) -> String {
    let parsed = tauri::Url::parse(url).ok();
    let origin = parsed.map(|url| url.origin().ascii_serialization());
    origin.unwrap_or_else(|| "a server".to_string())
}

/// For a command that a person copies.
fn argument(value: &str) -> String {
    let is_plain = |c: char| {
        c.is_ascii_alphanumeric() || "_./:-".contains(c) || (cfg!(windows) && "\\~".contains(c))
    };
    if value.chars().all(is_plain) {
        value.to_string()
    } else if cfg!(windows) {
        format!("\"{value}\"")
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

/// Write a new file `<name>-<number>.json`. It is there with all its content or
/// not at all, and never takes the place of another.
fn new_secret_file(folder: &Path, name: &str, value: &[u8]) -> Result<PathBuf, HostError> {
    let complete = folder.join(format!("{name}.{}.new", uuid::Uuid::new_v4()));
    write_secret_file(&complete, value)?;
    let mut number = 1;
    let result = loop {
        let file = folder.join(format!("{name}-{number}.json"));
        match fs::hard_link(&complete, &file) {
            Ok(()) => break Ok(file),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => number += 1,
            Err(error) => break Err(error.into()),
        }
    };
    let _ = fs::remove_file(complete);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_key_goes_to_a_new_private_file_until_it_is_saved() {
        let folder = std::env::temp_dir().join(format!("appliance-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("unsaved-key-1.json"), "another one").unwrap();
        let key = ApiKey {
            id: "k".into(),
            secret: "s3cret".into(),
        };
        let url = "https://example.test/?key=hidden";
        let folders = [folder.join("missing"), folder.clone()];
        let kept = keep_key_in(folders.into_iter(), url, &key);

        let file = folder.join("unsaved-key-2.json");
        let text = kept.how_to_save("my cluster");
        let command = format!("--key-file {}\n", file.display());
        assert!(text.contains(&command), "{text}");
        assert!(text.contains("appliance login --profile"), "{text}");
        assert!(text.contains("https://example.test is in"), "{text}");
        assert!(
            !text.contains("s3cret") && !text.contains("hidden"),
            "{text}"
        );
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        let expected = serde_json::json!({
            "type": "appliance-unsaved-key", "version": 1,
            "apiUrl": url, "keyId": "k", "secret": "s3cret",
        });
        assert_eq!(value, expected);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        kept.remove();
        let left: Vec<_> = fs::read_dir(&folder).unwrap().flatten().collect();
        assert_eq!(left.len(), 1);
        assert_eq!(fs::read_to_string(left[0].path()).unwrap(), "another one");

        let text = keep_key_in(std::iter::empty(), url, &key).how_to_save("work");
        assert!(text.contains("lost") && !text.contains("s3cret"), "{text}");
        fs::remove_dir_all(&folder).unwrap();
    }
}
