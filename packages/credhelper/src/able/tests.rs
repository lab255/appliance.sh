use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::sync::Mutex;

// The transport is replaced at compile time in tests. No test can call live able.
// This server implements the registered public client's wire contract and signs real JWTs.
#[derive(Default, Clone)]
struct Server {
    nonce: String,
    challenge: String,
    redirect: String,
    tamper: String,
    refresh: usize,
    code_used: bool,
    family_dead: bool,
    calls: Vec<String>,
}
thread_local! { static SERVER: RefCell<Server> = RefCell::new(Server::default()); }
static PORTS: Mutex<()> = Mutex::new(());
fn ports() -> std::sync::MutexGuard<'static, ()> {
    // This mutex guards port exclusivity, not mutable state. Unwinding drops
    // listeners before releasing it; a failed test must not poison later tests.
    PORTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[test]
fn port_serialization_survives_a_failed_test() {
    let failure = std::panic::catch_unwind(|| {
        let _ports = ports();
        panic!("simulated assertion failure while holding the port guard");
    });
    assert!(failure.is_err());
    let _ports = ports();
}

fn reply(status: u16, value: Value) -> openidconnect::HttpResponse {
    openidconnect::http::Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&value).unwrap())
        .unwrap()
}
fn jwt(server: &Server) -> String {
    let key = SigningKey::from_bytes(&[7; 32]);
    let header = B64.encode(br#"{"alg":"EdDSA","kid":"test-key"}"#);
    let mut claims = json!({"iss": ISSUER, "aud": CLIENT_ID, "sub": "able-user", "iat": now(), "exp": now()+3600, "nonce": server.nonce, "email": "User@Example.com", "email_verified": true});
    match server.tamper.as_str() {
        "issuer" => claims["iss"] = json!("https://account.able.online"),
        "aud" => claims["aud"] = json!("appliance"),
        "nonce" => claims["nonce"] = json!("wrong"),
        "expired" => claims["exp"] = json!(now() - 3600),
        "email" => claims["email_verified"] = json!(false),
        "subject" => claims["sub"] = json!("another-user"),
        _ => (),
    }
    let body = format!(
        "{header}.{}",
        B64.encode(serde_json::to_vec(&claims).unwrap())
    );
    let key = if server.tamper == "signature" {
        SigningKey::from_bytes(&[8; 32])
    } else {
        key
    };
    format!(
        "{body}.{}",
        B64.encode(key.sign(body.as_bytes()).to_bytes())
    )
}
pub(super) fn request(
    request: openidconnect::HttpRequest,
) -> std::result::Result<openidconnect::HttpResponse, std::io::Error> {
    SERVER.with(|state| {
        let mut server = state.borrow_mut();
        let path = request.uri().path().to_owned();
        server.calls.push(path.clone());
        assert!(!path.contains("introspect"));
        if !path.ends_with("/userinfo") { assert!(request.headers().get("authorization").is_none()); }
        let body = String::from_utf8(request.body().clone()).unwrap();
        assert!(!body.contains("client_secret"));
        let params = reqwest::Url::parse(&format!("http://localhost/?{body}")).unwrap().query_pairs().into_owned().collect::<std::collections::HashMap<_,_>>();
        Ok(match path.as_str() {
            "/.well-known/openid-configuration" => reply(200, json!({
                "issuer": if server.tamper == "discovery" { "https://evil.example" } else { ISSUER },
                "authorization_endpoint": format!("{ISSUER}/oauth2/authorize"), "token_endpoint": format!("{ISSUER}/oauth2/token"),
                "jwks_uri": format!("{ISSUER}/jwks"), "response_types_supported": ["code"], "subject_types_supported": ["public"],
                "id_token_signing_alg_values_supported": ["EdDSA"], "token_endpoint_auth_methods_supported": ["none"],
                "code_challenge_methods_supported": ["S256"]
            })),
            "/api/auth/jwks" => reply(200, json!({"keys": [{"kty": "OKP", "crv": "Ed25519", "alg":"EdDSA", "use":"sig", "kid": "test-key", "x": B64.encode(SigningKey::from_bytes(&[7;32]).verifying_key().to_bytes())}]})),
            "/api/auth/oauth2/token" => {
                assert_eq!(params.get("client_id").unwrap(), CLIENT_ID);
                if params["grant_type"] == "authorization_code" {
                    assert_eq!(params["redirect_uri"], server.redirect);
                    if server.code_used || server.tamper == "pkce" || B64.encode(Sha256::digest(params["code_verifier"].as_bytes())) != server.challenge {
                        return Ok(reply(400, json!({"error": "invalid_grant"})));
                    }
                    server.code_used = true;
                } else {
                    assert_eq!(params["grant_type"], "refresh_token");
                    if server.family_dead || params["refresh_token"] != format!("refresh-{}", server.refresh) {
                        server.family_dead = true;
                        return Ok(reply(400, json!({"error":"invalid_grant"})));
                    }
                    server.refresh += 1;
                }
                if server.tamper == "network" { return Err(std::io::Error::other("mock network failure")); }
                let mut response = json!({"access_token": "mock-access", "refresh_token": format!("refresh-{}", server.refresh), "token_type": "Bearer", "expires_in": 3600, "id_token": jwt(&server)});
                if server.tamper == "missing-refresh" { response.as_object_mut().unwrap().remove("refresh_token"); }
                if server.tamper == "empty-refresh" { response["refresh_token"] = json!(""); }
                if server.tamper == "missing-id" { response.as_object_mut().unwrap().remove("id_token"); }
                reply(200, response)
            }
            "/api/auth/oauth2/userinfo" => {
                assert_eq!(request.headers()["authorization"], "Bearer mock-access");
                reply(200, json!({"sub": if server.tamper == "userinfo" { "wrong" } else if server.tamper == "subject" { "another-user" } else { "able-user" }, "email": "User@Example.com", "email_verified": true}))
            }
            "/api/auth/oauth2/revoke" => {
                assert_eq!(params["client_id"], CLIENT_ID);
                assert_eq!(params["token_type_hint"], "refresh_token");
                if server.tamper == "revoke" { reply(503, json!({})) } else { server.family_dead = true; reply(200, json!({})) }
            }
            _ => panic!("unexpected endpoint {path}"),
        })
    })
}
fn browser(url: &str, tamper: &str, ipv6: bool) -> Result<()> {
    browser_response(url, tamper, ipv6).map(|_| ())
}
/// What the sign-in service takes from the address that the browser opens.
fn prepare(url: &str) -> Result<std::collections::HashMap<String, String>> {
    let url = reqwest::Url::parse(url).unwrap();
    assert_eq!(
        url.as_str().split('?').next().unwrap(),
        format!("{ISSUER}/oauth2/authorize")
    );
    let params = url
        .query_pairs()
        .into_owned()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(params["client_id"], CLIENT_ID);
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(params["scope"], SCOPES);
    assert_eq!(params["response_type"], "code");
    assert!(!params.contains_key("client_secret"));
    SERVER.with(|s| {
        let mut s = s.borrow_mut();
        s.nonce = params["nonce"].clone();
        s.challenge = params["code_challenge"].clone();
        s.redirect = params["redirect_uri"].clone();
    });
    Ok(params)
}
fn browser_response(
    url: &str,
    tamper: &str,
    ipv6: bool,
) -> Result<std::thread::JoinHandle<String>> {
    let params = prepare(url)?;
    let redirect = reqwest::Url::parse(&params["redirect_uri"]).unwrap();
    assert_eq!(redirect.host_str(), Some("localhost"));
    let state = if tamper == "state" {
        "wrong".into()
    } else {
        params["state"].clone()
    };
    let port = redirect.port().unwrap();
    let path = if tamper == "path" {
        "/oauth/callback/"
    } else {
        "/oauth/callback"
    };
    let query = if tamper == "denied" {
        format!("error=access_denied&error_description=untrusted-server-text&state={state}")
    } else {
        format!("code=code&state={state}")
    };
    let (sent, written) = std::sync::mpsc::sync_channel(1);
    let thread = std::thread::spawn(move || {
        let mut stream = std::net::TcpStream::connect(if ipv6 {
            format!("[::1]:{port}")
        } else {
            format!("127.0.0.1:{port}")
        })
        .unwrap();
        stream
            .write_all(
                format!("GET {path}?{query} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n").as_bytes(),
            )
            .unwrap();
        sent.send(()).unwrap();
        let mut body = String::new();
        let _ = stream.read_to_string(&mut body);
        body
    });
    // Keep a cancelled fixture from connecting to the following test's listener.
    written.recv().unwrap();
    Ok(thread)
}
fn account() -> (tempfile::TempDir, Account) {
    SERVER.with(|s| *s.borrow_mut() = Server::default());
    let home = tempfile::tempdir().unwrap();
    let account = Account {
        directory: home.path().join(".appliance"),
    };
    (home, account)
}
fn login(account: &Account, port: Port, tamper: &str) -> Result<Status> {
    SERVER.with(|s| {
        let mut s = s.borrow_mut();
        s.tamper = tamper.into();
        s.code_used = false;
    });
    account.login(port, false, Duration::from_secs(2), |url| {
        browser(url, tamper, matches!(port, Port::Desktop))
    })
}
fn expire(account: &Account) {
    let _lock = account.lock().unwrap();
    let mut v = account.read().unwrap();
    v["able"]["expires_at"] = json!(now());
    account.write(&v).unwrap();
}
#[test]
fn both_ports_pkce_signed_jwt_and_private_storage() {
    let _ports = ports();
    for port in [Port::Cli, Port::Desktop] {
        let (_home, account) = account();
        let status = login(&account, port, "").unwrap();
        assert!(status.signed_in);
        assert_eq!(status.email.as_deref(), Some("user@example.com"));
        secure(&account.directory, true).unwrap();
        secure(&account.directory.join("credentials.json"), false).unwrap();
        let encoded = serde_json::to_string(&status).unwrap();
        assert!(!encoded.contains("token"));
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port.number())).is_ok());
        assert!(TcpListener::bind((Ipv6Addr::LOCALHOST, port.number())).is_ok());
    }
}
#[test]
fn tampering_denial_missing_tokens_and_timeout_fail_closed() {
    let _ports = ports();
    for tamper in [
        "state",
        "pkce",
        "nonce",
        "issuer",
        "aud",
        "signature",
        "expired",
        "email",
        "missing-refresh",
        "missing-id",
        "userinfo",
        "denied",
        "discovery",
        "path",
    ] {
        let (_home, account) = account();
        assert!(login(&account, Port::Cli, tamper).is_err(), "{tamper}");
        assert!(!account.status().unwrap().signed_in, "{tamper}");
    }
    let (_home, account) = account();
    assert_eq!(
        account
            .login(Port::Cli, false, Duration::from_millis(20), |_| Ok(()))
            .err(),
        Some("Sign-in timed out; retry")
    );
}
#[test]
fn busy_ipv4_or_ipv6_rolls_back_and_can_retry() {
    let _ports = ports();
    for port in [Port::Cli, Port::Desktop] {
        for ipv6 in [false, true] {
            let (_home, account) = account();
            let address = if ipv6 {
                format!("[::1]:{}", port.number())
            } else {
                format!("127.0.0.1:{}", port.number())
            };
            let busy = TcpListener::bind(address).unwrap();
            let expected = format!(
                "Sign-in port {} is in use. Close the process using it and retry.",
                port.number()
            );
            assert_eq!(
                account
                    .login(port, false, Duration::from_millis(20), |_| panic!(
                        "browser must not open"
                    ))
                    .err(),
                Some(expected.as_str())
            );
            drop(busy);
            assert!(login(&account, port, "").unwrap().signed_in);
        }
    }
}
#[test]
fn rotation_reuse_invalidates_family_and_invalid_grant_erases() {
    let _ports = ports();
    let (_home, account) = account();
    login(&account, Port::Cli, "").unwrap();
    expire(&account);
    assert!(account.refresh().unwrap().signed_in);
    assert_eq!(
        account.read().unwrap()["able"]["refresh_token"],
        "refresh-1"
    );
    // A reused old token invalidates the family at the mocked provider.
    {
        let _lock = account.lock().unwrap();
        let mut v = account.read().unwrap();
        v["able"]["refresh_token"] = json!("refresh-0");
        account.write(&v).unwrap();
    }
    expire(&account);
    assert!(!account.refresh().unwrap().signed_in);
    assert!(account.read().unwrap().get("able").is_none());
    SERVER.with(|s| assert!(s.borrow().family_dead));
    let calls = SERVER.with(|s| s.borrow().calls.len());
    account.refresh().unwrap();
    assert_eq!(calls, SERVER.with(|s| s.borrow().calls.len()));
}
#[test]
fn revoke_failure_erases_and_preserves_cloud_credentials() {
    let _ports = ports();
    let (_home, account) = account();
    {
        let _lock = account.lock().unwrap();
        account.write(&json!({"apiUrl":"https://cluster.example", "keyId":"key", "secret":"cloud-secret"})).unwrap();
    }
    login(&account, Port::Cli, "").unwrap();
    SERVER.with(|s| s.borrow_mut().tamper = "revoke".into());
    let status = account.sign_out().unwrap();
    assert!(!status.signed_in);
    assert!(status.revocation_failed);
    let v = account.read().unwrap();
    assert!(v.get("able").is_none());
    assert_eq!(v["secret"], "cloud-secret");
}
#[test]
fn signout_cancels_pending_login_before_callback_commit() {
    let _ports = ports();
    let (_home, account) = account();
    // Freeze the deadline clock while filesystem ACL work and callback setup
    // run. This tests cancellation, independent of host scheduling/IO speed.
    let start = Instant::now();
    let result = account.login_with_clock(
        Port::Cli,
        false,
        Duration::from_secs(1),
        |url| {
            account.sign_out().unwrap();
            browser(url, "", false)
        },
        || start,
    );
    assert_eq!(result.err(), Some("Sign-in cancelled"));
    assert!(!account.status().unwrap().signed_in);
    SERVER.with(|s| assert!(!s.borrow().calls.iter().any(|p| p.ends_with("/token"))));
}

#[test]
fn login_deadline_expires_at_the_controlled_boundary() {
    let _ports = ports();
    let (_home, account) = account();
    let start = Instant::now();
    let clock = std::cell::Cell::new(start);
    let result = account.login_with_clock(
        Port::Cli,
        false,
        Duration::from_secs(1),
        |_| {
            clock.set(start + Duration::from_secs(1));
            Ok(())
        },
        || clock.get(),
    );
    assert_eq!(result.err(), Some("Sign-in timed out; retry"));
    assert!(!account.status().unwrap().signed_in);
}
#[cfg(unix)]
#[test]
fn refuses_symlinks_and_unsafe_permissions() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let (home, account) = account();
    account.status().unwrap();
    let target = home.path().join("target");
    fs::write(&target, b"{}").unwrap();
    symlink(&target, account.directory.join("credentials.json")).unwrap();
    assert!(account.status().is_err());
    fs::remove_file(account.directory.join("credentials.json")).unwrap();
    fs::set_permissions(&account.directory, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(account.status().is_err());
}

#[test]
fn concurrent_refresh_rereads_rotation_and_signout_stays_signed_out() {
    let _ports = ports();
    let (_home, account) = account();
    login(&account, Port::Cli, "").unwrap();
    expire(&account);
    let fixture = SERVER.with(|s| s.borrow().clone());
    let threads: Vec<_> = (0..2)
        .map(|_| {
            let directory = account.directory.clone();
            let fixture = fixture.clone();
            std::thread::spawn(move || {
                SERVER.with(|s| *s.borrow_mut() = fixture);
                Account { directory }.refresh().unwrap()
            })
        })
        .collect();
    for thread in threads {
        assert!(thread.join().unwrap().signed_in);
    }
    assert_eq!(
        account.read().unwrap()["able"]["refresh_token"],
        "refresh-1"
    );
    account.sign_out().unwrap();
    assert!(!account.refresh().unwrap().signed_in);
}
#[test]
fn account_switch_requires_explicit_confirmation_and_transient_refresh_retains() {
    let _ports = ports();
    let (_home, account) = account();
    login(&account, Port::Cli, "").unwrap();
    assert!(login(&account, Port::Desktop, "subject")
        .err()
        .unwrap()
        .contains("confirmation"));
    assert_eq!(
        account.status().unwrap().subject.as_deref(),
        Some("able-user")
    );
    SERVER.with(|s| s.borrow_mut().code_used = false);
    let switched = account
        .login(Port::Desktop, true, Duration::from_secs(1), |url| {
            browser(url, "", true)
        })
        .unwrap();
    assert_eq!(switched.subject.as_deref(), Some("another-user"));
    expire(&account);
    SERVER.with(|s| s.borrow_mut().tamper = "network".into());
    assert!(account.refresh().is_err());
    assert!(account.status().unwrap().signed_in);
}

#[test]
fn callback_failure_copy_is_static_and_success_copy_stays_distinct() {
    let _ports = ports();
    for tamper in ["", "state", "denied"] {
        let (_home, account) = account();
        let mut callback = None;
        let result = account.login(Port::Cli, false, Duration::from_secs(1), |url| {
            callback = Some(browser_response(url, tamper, false)?);
            Ok(())
        });
        assert_eq!(result.is_ok(), tamper.is_empty());
        let response = callback.unwrap().join().unwrap();
        let body = response.split_once("\r\n\r\n").unwrap().1;
        assert!(
            !body.is_empty(),
            "callback response: {response:?}, tamper: {tamper}"
        );
        assert_eq!(
            body,
            if tamper.is_empty() {
                "Return to Appliance to finish sign-in."
            } else {
                "Sign-in was not completed. Return to Appliance to try again."
            }
        );
        assert!(!response.contains("untrusted-server-text"));
    }
}
#[test]
fn refresh_retains_previous_token_when_replacement_is_missing_or_empty() {
    let _ports = ports();
    for tamper in ["missing-refresh", "empty-refresh"] {
        let (_home, account) = account();
        login(&account, Port::Cli, "").unwrap();
        expire(&account);
        SERVER.with(|s| s.borrow_mut().tamper = tamper.into());
        assert!(account.refresh().unwrap().signed_in);
        assert_eq!(
            account.read().unwrap()["able"]["refresh_token"],
            "refresh-0"
        );
    }
}

#[test]
fn each_sign_in_has_an_id_of_its_own_that_a_refresh_keeps() {
    let _ports = ports();
    let (_home, account) = account();
    let signed_out = serde_json::to_value(account.status().unwrap()).unwrap();
    assert!(signed_out.get("signIn").is_none());

    let first = login(&account, Port::Cli, "").unwrap().sign_in.unwrap();
    assert_eq!(first.len(), 64);
    assert!(first.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(account.status().unwrap().sign_in.as_ref(), Some(&first));
    expire(&account);
    assert_eq!(account.refresh().unwrap().sign_in.as_ref(), Some(&first));
    assert_eq!(account.status().unwrap().sign_in.as_ref(), Some(&first));

    let status = serde_json::to_value(account.status().unwrap()).unwrap();
    assert_eq!(status["signIn"], first.as_str());
    let status = status.to_string();
    let generation = account.read().unwrap()["able_generation"].clone();
    let generation = generation.as_str().unwrap();
    assert!(!status.contains(generation));
    // Nor its plain hash, which says something to whoever sees that elsewhere.
    let plain = Sha256::digest(generation);
    let plain: String = plain.iter().map(|b| format!("{b:02x}")).collect();
    assert_ne!(first, plain);

    let second = login(&account, Port::Cli, "").unwrap();
    assert_eq!(second.subject.as_deref(), Some("able-user"));
    let second = second.sign_in.unwrap();
    assert_ne!(second, first, "also without signing out in between");

    account.sign_out().unwrap();
    let signed_out = serde_json::to_value(account.status().unwrap()).unwrap();
    assert!(signed_out.get("signIn").is_none());
    let again = login(&account, Port::Cli, "").unwrap();
    assert_eq!(again.subject.as_deref(), Some("able-user"));
    let again = again.sign_in.unwrap();
    assert!(again != first && again != second);
}

/// What the browser says for a page at `[::1]`, as the preview of a project is on a Mac, and the answer.
fn ask(port: Port, target: &str, headers: &str) -> String {
    let mut stream = std::net::TcpStream::connect(("::1", port.number())).unwrap();
    write!(stream, "GET {target} HTTP/1.1\r\n{headers}\r\n").unwrap();
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer
}
#[test]
fn a_page_of_a_project_neither_finishes_nor_ends_a_sign_in() {
    let _ports = ports();
    for port in [Port::Cli, Port::Desktop] {
        let (_home, account) = account();
        let status = account
            .login(port, false, Duration::from_secs(10), |url| {
                let state = prepare(url)?["state"].clone();
                // One that fails in there never gets to the real answer, and the sign-in times out.
                std::thread::spawn(move || {
                    let host = format!("Host: localhost:{}\r\n", port.number());
                    let right = format!("/oauth/callback?code=code&state={state}");
                    let top = "Sec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\n";
                    // Even with the right state, which such a page can't know.
                    for headers in [
                        format!("Host: [::1]:{}\r\n", port.number()),
                        format!("Host: 127.0.0.1:{}\r\n", port.number()),
                        format!("Host: localhost:1\r\n{top}"),
                        format!("{host}{host}"),
                        String::new(),
                        format!("{host}Origin: http://[::1]:5173\r\n"),
                        format!("{host}origin: null\r\n{top}"),
                        format!("{host}Sec-Fetch-Mode: no-cors\r\nSec-Fetch-Dest: image\r\n"),
                        format!("{host}sec-fetch-mode: cors\r\n"),
                        format!("{host}Sec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: iframe\r\n"),
                    ] {
                        let answer = ask(port, &right, &headers);
                        assert!(answer.starts_with("HTTP/1.1 404 "), "{headers}: {answer}");
                    }
                    // A link of it can lead there, as the browser's own page, with a made-up answer.
                    for target in [
                        "/oauth/callback",
                        "/oauth/callback?code=x&state=wrong",
                        "/oauth/callback?error=access_denied",
                        "/oauth/callback?error=access_denied&state=wrong",
                    ] {
                        let answer = ask(port, target, &format!("{host}{top}"));
                        assert!(
                            answer.contains("Sign-in was not completed."),
                            "{target}: {answer}"
                        );
                    }
                    let answer = ask(port, &right, &format!("{host}{top}"));
                    assert!(answer.contains("Return to Appliance to finish"), "{answer}");
                });
                Ok(())
            })
            .unwrap();
        assert!(status.signed_in);
    }
}
