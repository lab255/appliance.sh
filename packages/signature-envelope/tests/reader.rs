//! The reader in Node.js runs the same files
//! (packages/cli/src/utils/signature-envelope-v2.spec.ts).

use appliance_signature_envelope::{read_signed_document, KeyKind, PublicKeyPair, Refusal};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signer, Verifier};
use ml_dsa::MlDsa65;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::{collections::HashSet, fs, path::PathBuf};

const ALGS: &str = "ed25519+ml-dsa-65";

fn file(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("testdata")
        .join(name)
}

fn read(name: &str) -> Value {
    serde_json::from_slice(&fs::read(file(name)).unwrap()).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn hex(value: &Value) -> Vec<u8> {
    let text = text(value);
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

fn raw<const SIZE: usize>(value: &Value) -> [u8; SIZE] {
    let bytes = URL_SAFE_NO_PAD.decode(text(value)).unwrap();
    bytes.try_into().unwrap()
}

/// A pair of the vectors, with its private keys from the published seeds.
struct TestPair {
    ed25519: [u8; 32],
    ml_dsa_65: [u8; 1952],
    key_id: String,
    ed25519_key: ed25519_dalek::SigningKey,
    ml_dsa_65_key: ml_dsa::SigningKey<MlDsa65>,
}

impl TestPair {
    fn new(vectors: &Value, name: &str) -> Self {
        let pair = &vectors["keys"][name];
        let seed = |name: &str| -> [u8; 32] { hex(&pair[name]).try_into().unwrap() };
        Self {
            ed25519: raw(&pair["ed25519"]),
            ml_dsa_65: raw(&pair["ml-dsa-65"]),
            key_id: text(&pair["keyId"]).to_owned(),
            ed25519_key: ed25519_dalek::SigningKey::from_bytes(&seed("ed25519Seed")),
            ml_dsa_65_key: ml_dsa::SigningKey::from_seed(&seed("ml-dsa-65Seed").into()),
        }
    }

    fn public(&self) -> PublicKeyPair<'_> {
        PublicKeyPair {
            ed25519: &self.ed25519,
            ml_dsa_65: &self.ml_dsa_65,
        }
    }

    /// An envelope that is right for these bytes, whatever they are.
    fn envelope(&self, document: &[u8], role: &str) -> String {
        let mut signed = format!("appliance/v2/{role}/{ALGS}\0").into_bytes();
        signed.extend_from_slice(&Sha512::digest(document));
        let ed25519 = URL_SAFE_NO_PAD.encode(self.ed25519_key.sign(&signed).to_bytes());
        let ml_dsa_65 = ml_dsa::signature::Signer::sign(&self.ml_dsa_65_key, &signed);
        let ml_dsa_65 = URL_SAFE_NO_PAD.encode(ml_dsa_65.encode());
        // The names are in order, and no value needs an escape.
        format!(
            r#"{{"algs":"{ALGS}","envelope":"appliance.signature/v2","keyId":"{}","role":"{role}","sigs":{{"ed25519":"{ed25519}","ml-dsa-65":"{ml_dsa_65}"}}}}"#,
            self.key_id
        )
    }
}

fn answer(result: Result<Value, Refusal>) -> &'static str {
    result.map_or_else(Refusal::reason, |_| "accept")
}

#[test]
fn answers_every_vector_with_its_reason() {
    let (vectors, reasons) = (read("vectors.json"), read("reasons.json"));
    let cases = vectors["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 56);
    let mut refused = 0;
    for case in cases {
        let name = text(&case["name"]);
        let key = &vectors["keys"][text(&case["key"])];
        let document = text(&case["payloadText"]);
        let result = read_signed_document(
            KeyKind::Document,
            PublicKeyPair {
                ed25519: &raw(&key["ed25519"]),
                ml_dsa_65: &raw(&key["ml-dsa-65"]),
            },
            text(&case["expectedRole"]),
            document.as_bytes(),
            text(&case["envelopeText"]).as_bytes(),
        );
        if case["expect"] == "accept" {
            assert_eq!(
                result,
                Ok(serde_json::from_str(document).unwrap()),
                "{name}"
            );
        } else {
            assert_eq!(answer(result), reasons[name], "{name}");
            refused += 1;
        }
    }
    assert_eq!(reasons.as_object().unwrap().len(), refused);
}

#[test]
fn makes_the_keys_and_the_signed_bytes_of_the_vectors() {
    let vectors = read("vectors.json");
    for name in ["A", "B"] {
        let pair = TestPair::new(&vectors, name);
        assert_eq!(pair.ed25519_key.verifying_key().as_bytes(), &pair.ed25519);
        let public = ml_dsa::signature::Keypair::verifying_key(&pair.ml_dsa_65_key);
        assert_eq!(public.encode()[..], pair.ml_dsa_65);
    }
    let preimage = &vectors["preimage"];
    let document = text(&preimage["payloadText"]).as_bytes();
    let envelope = TestPair::new(&vectors, "A").envelope(document, text(&preimage["role"]));
    let envelope: Value = serde_json::from_str(&envelope).unwrap();
    let signature = URL_SAFE_NO_PAD
        .decode(text(&envelope["sigs"]["ed25519"]))
        .unwrap();
    assert_eq!(signature, hex(&preimage["ed25519SignatureHex"]));
}

/// Every one is signed over exactly its bytes, so only the form can refuse it.
#[test]
fn reads_a_document_only_in_its_canonical_form() {
    let pair = TestPair::new(&read("vectors.json"), "A");
    let check = |document: &[u8]| {
        let envelope = pair.envelope(document, "index");
        answer(read_signed_document(
            KeyKind::Document,
            pair.public(),
            "index",
            document,
            envelope.as_bytes(),
        ))
    };
    for case in read("canonical.json").as_array().unwrap() {
        let expected = if case["canonical"] == true {
            "accept"
        } else {
            "document-not-canonical"
        };
        assert_eq!(check(&hex(&case["bytes"])), expected, "{}", case["name"]);
    }
    let endless = ["[".repeat(1_000_000), "]".repeat(1_000_000)].concat();
    assert_eq!(check(endless.as_bytes()), "document-not-canonical");
}

#[test]
fn reads_an_envelope_only_in_its_canonical_form() {
    let pair = TestPair::new(&read("vectors.json"), "A");
    let check = |envelope: &[u8]| {
        answer(read_signed_document(
            KeyKind::Document,
            pair.public(),
            "index",
            b"1",
            envelope,
        ))
    };
    let envelope = pair.envelope(b"1", "index");
    assert_eq!(check(envelope.as_bytes()), "accept");
    assert_eq!(
        check(format!("\u{feff}{envelope}").as_bytes()),
        "envelope-not-canonical"
    );
    assert_eq!(
        check(format!("{envelope}\n").as_bytes()),
        "envelope-not-canonical"
    );
    for other in ["null", "[]", "\"text\"", "{}"] {
        assert_eq!(check(other.as_bytes()), "envelope-members", "{other}");
    }

    let members: Value = serde_json::from_str(&envelope).unwrap();
    // These names are sorted by serde_json as well.
    let changed = |change: &dyn Fn(&mut Value)| {
        let mut members = members.clone();
        change(&mut members);
        check(members.to_string().as_bytes())
    };
    assert_eq!(
        changed(&|members| members["envelope"] = json!("appliance.signature/v3")),
        "envelope-members"
    );
    assert_eq!(
        changed(&|members| members["sigs"] = json!([])),
        "envelope-members"
    );
    assert_eq!(changed(&|members| members["algs"] = json!(1)), "algs");
    assert_eq!(
        changed(&|members| members["sigs"]["ed25519"] = json!(null)),
        "signature-encoding"
    );
    // The last character has bits that say nothing. They have to be zero.
    let mut signature = text(&members["sigs"]["ed25519"]).to_owned();
    let last = signature.pop().unwrap() as u8 + 1;
    signature.push(last as char);
    assert_eq!(
        changed(&|members| members["sigs"]["ed25519"] = json!(signature)),
        "signature-encoding"
    );
}

#[test]
fn lets_a_kind_of_key_sign_only_what_it_is_for() {
    let pair = TestPair::new(&read("vectors.json"), "A");
    let check = |kind, role| {
        let envelope = pair.envelope(b"{\"a\":1}", role);
        answer(read_signed_document(
            kind,
            pair.public(),
            role,
            b"{\"a\":1}",
            envelope.as_bytes(),
        ))
    };
    assert_eq!(check(KeyKind::Delegation, "delegation"), "accept");
    assert_eq!(check(KeyKind::Document, "index"), "accept");
    assert_eq!(check(KeyKind::Document, "blacklist"), "accept");
    for (kind, role) in [
        (KeyKind::Delegation, "index"),
        (KeyKind::Delegation, "blacklist"),
        (KeyKind::Document, "delegation"),
        (KeyKind::Document, "bundle"),
        (KeyKind::Document, ""),
    ] {
        assert_eq!(check(kind, role), "role-not-allowed", "{kind:?} {role}");
    }
}

#[test]
fn takes_only_a_whole_pair_of_keys() {
    let vectors = read("vectors.json");
    let (a, b) = (TestPair::new(&vectors, "A"), TestPair::new(&vectors, "B"));
    let envelope = a.envelope(b"1", "index");
    for pair in [
        PublicKeyPair {
            ed25519: &b.ed25519,
            ..a.public()
        },
        PublicKeyPair {
            ml_dsa_65: &b.ml_dsa_65,
            ..a.public()
        },
    ] {
        let result =
            read_signed_document(KeyKind::Document, pair, "index", b"1", envelope.as_bytes());
        assert_eq!(result, Err(Refusal::KeyId));
    }
}

#[test]
fn refuses_an_ed25519_key_of_small_order_or_in_another_form() {
    let pair = TestPair::new(&read("vectors.json"), "A");
    let is_refused = |ed25519: &[u8; 32]| {
        let pair = PublicKeyPair {
            ed25519,
            ..pair.public()
        };
        read_signed_document(KeyKind::Document, pair, "index", b"1", b"") == Err(Refusal::Key)
    };
    let list = read("small-order-keys.json");
    let list: Vec<[u8; 32]> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|key| hex(key).try_into().unwrap())
        .collect();
    assert_eq!(list.len(), 14);
    assert_eq!(list.iter().collect::<HashSet<_>>().len(), 14);
    for key in &list {
        assert!(is_refused(key), "{key:02x?}");
    }
    // The list is complete. Eight points have small order, and each has one
    // canonical form. Another form is only possible for y below 19, as y + p,
    // or with a sign where x is zero. So these are all that could be missing.
    // Every y from p on is refused as well.
    let mut forms: Vec<_> = list.iter().map(|key| (*key, false)).collect();
    for low in 0..=u8::MAX {
        for (rest, last) in [(0, 0), (0, 0x80), (0xff, 0x7f), (0xff, 0xff)] {
            let mut key = [rest; 32];
            (key[0], key[31]) = (low, last);
            forms.push((key, rest == 0xff && low >= 0xed));
        }
    }
    for (key, is_from_p) in &forms {
        let library = ed25519_dalek::VerifyingKey::from_bytes(key).is_ok_and(|key| key.is_weak());
        assert_eq!(library, list.contains(key), "{key:02x?}");
        assert_eq!(is_refused(key), library || *is_from_p, "{key:02x?}");
    }
}

/// The same bytes every time, as this library signs without chance. To make the
/// file again: WRITE_TESTDATA=1. The reader in Node.js reads it.
#[test]
fn makes_an_envelope_for_the_reader_in_node() {
    let document = "{\"made\":\"by the test in Rust\",\"text\":\"caf\u{e9} \u{10000}\"}";
    let envelope =
        TestPair::new(&read("vectors.json"), "A").envelope(document.as_bytes(), "blacklist");
    let made = json!({ "role": "blacklist", "document": document, "envelope": envelope });
    if std::env::var_os("WRITE_TESTDATA").is_some() {
        fs::write(file("made-in-rust.json"), format!("{made:#}\n")).unwrap();
    }
    assert_eq!(read("made-in-rust.json"), made);
}

#[test]
fn reads_an_envelope_that_was_made_in_node() {
    let made = read("made-in-node.json");
    let pair = TestPair::new(&read("vectors.json"), "A");
    let document = text(&made["document"]);
    let result = read_signed_document(
        KeyKind::Document,
        pair.public(),
        text(&made["role"]),
        document.as_bytes(),
        text(&made["envelope"]).as_bytes(),
    );
    assert_eq!(result, Ok(serde_json::from_str(document).unwrap()));
}

// What the reader is built on, with the vectors of the standards.

#[test]
fn ed25519_agrees_with_rfc_8032() {
    let vectors = read("rfc8032-ed25519.json");
    let cases = vectors["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 5);
    for case in cases {
        let key = ed25519_dalek::VerifyingKey::from_bytes(&hex(&case["key"]).try_into().unwrap())
            .unwrap();
        let signature = ed25519_dalek::Signature::from_slice(&hex(&case["signature"])).unwrap();
        let mut message = hex(&case["message"]);
        assert!(key.verify(&message, &signature).is_ok(), "{}", case["name"]);
        message.push(0);
        assert!(
            key.verify(&message, &signature).is_err(),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn ml_dsa_65_agrees_with_acvp() {
    let vectors = read("acvp-ml-dsa-65.json");
    let cases = vectors["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 7);
    for case in cases {
        let key = hex(&case["key"]);
        let key = ml_dsa::VerifyingKey::<MlDsa65>::decode(&key.as_slice().try_into().unwrap());
        let valid = ml_dsa::Signature::<MlDsa65>::try_from(hex(&case["signature"]).as_slice())
            .is_ok_and(|signature| {
                key.verify_with_context(&hex(&case["message"]), &hex(&case["context"]), &signature)
            });
        assert_eq!(valid, case["valid"], "{}: {}", case["tcId"], case["reason"]);
    }
}
