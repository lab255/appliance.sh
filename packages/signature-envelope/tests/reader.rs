//! The reader in Node.js runs the same files
//! (packages/cli/src/utils/signature-envelope-v2.spec.ts).

use appliance_signature_envelope::{read_signed_document, KeyKind, PublicKeyPair, Refusal};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signer, Verifier};
use ml_dsa::MlDsa65;
use serde_json::{json, Value};
use sha2::{Digest, Sha256, Sha512};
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
        let key_ml_dsa_65 = raw(&key["ml-dsa-65"]);
        let document = text(&case["payloadText"]);
        let result = read_signed_document(
            KeyKind::Document,
            PublicKeyPair {
                ed25519: &raw(&key["ed25519"]),
                ml_dsa_65: &key_ml_dsa_65,
            },
            text(&case["expectedRole"]),
            document.as_bytes(),
            text(&case["envelopeText"]).as_bytes(),
        );
        // The second ML-DSA library has to agree here as well, where there is a signature.
        let envelope: Value = serde_json::from_str(text(&case["envelopeText"])).unwrap_or_default();
        if let Some(Ok(signature)) = envelope["sigs"]["ml-dsa-65"]
            .as_str()
            .map(|text| URL_SAFE_NO_PAD.decode(text))
        {
            let role = text(&case["expectedRole"]);
            let mut signed = format!("appliance/v2/{role}/{ALGS}\0").into_bytes();
            signed.extend_from_slice(&Sha512::digest(document));
            let valid = is_valid_ml_dsa_65(&key_ml_dsa_65, &signed, &[], &signature);
            assert!(valid || case["expect"] == "refuse", "{name}");
        }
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

/// The answer of `ml-dsa`, which the reader uses. A second implementation has to
/// agree on everything that these tests ask.
fn is_valid_ml_dsa_65(key: &[u8; 1952], message: &[u8], context: &[u8], signature: &[u8]) -> bool {
    use libcrux_ml_dsa::ml_dsa_65::{verify, MLDSA65Signature, MLDSA65VerificationKey};
    let valid = ml_dsa::Signature::<MlDsa65>::try_from(signature).is_ok_and(|signature| {
        ml_dsa::VerifyingKey::<MlDsa65>::decode(&(*key).into())
            .verify_with_context(message, context, &signature)
    });
    let second = <[u8; 3309]>::try_from(signature).is_ok_and(|signature| {
        let key = MLDSA65VerificationKey::new(*key);
        verify(&key, message, context, &MLDSA65Signature::new(signature)).is_ok()
    });
    assert_eq!(valid, second, "the two implementations do not agree");
    valid
}

#[test]
fn ml_dsa_65_agrees_with_acvp() {
    let vectors = read("acvp-ml-dsa-65.json");
    let cases = vectors["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 7);
    for case in cases {
        let [key, message, context, signature] =
            ["key", "message", "context", "signature"].map(|name| hex(&case[name]));
        let key = key.try_into().unwrap();
        assert_eq!(signature.len(), 3309);
        let valid = is_valid_ml_dsa_65(&key, &message, &context, &signature);
        assert_eq!(valid, case["valid"], "{}: {}", case["tcId"], case["reason"]);
    }
}

/// Every test of a file with its public key, and how many there are.
fn wycheproof(name: &str) -> (Vec<(Vec<u8>, Value)>, u64) {
    let file = read(&format!("wycheproof/{name}"));
    let groups = file["testGroups"].as_array().unwrap();
    let tests = groups.iter().flat_map(|group| {
        let key = &group["publicKey"];
        // An object in one file, and only the key in the other.
        let key = hex(key.get("pk").unwrap_or(key));
        let tests = group["tests"].as_array().unwrap();
        tests.iter().map(move |test| (key.clone(), test.clone()))
    });
    (tests.collect(), file["numberOfTests"].as_u64().unwrap())
}

#[test]
fn the_files_of_wycheproof_are_unchanged_copies() {
    for (name, expected) in [
        (
            "LICENSE",
            "58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd",
        ),
        (
            "ed25519_test.json",
            "ea80ffebac085e21cb9d3e903e7fa2b448d96702da5b31f061d0b83b430b74b3",
        ),
        (
            "mldsa_65_verify_test.json",
            "1ca235f61928421a173a171780beb00264ae9155dc33c52a11e1766cc7979034",
        ),
    ] {
        let hash = Sha256::digest(fs::read(file(&format!("wycheproof/{name}"))).unwrap());
        let hash: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(hash, expected, "{name}");
    }
}

/// Seven cases have a context. The envelope never has one, so those only test
/// the libraries.
#[test]
fn ml_dsa_65_agrees_with_wycheproof() {
    let (tests, count) = wycheproof("mldsa_65_verify_test.json");
    assert_eq!((tests.len(), count), (210, 210));
    let (mut wrong_lengths, mut cut) = (0, 0);
    for (key, test) in tests {
        let context = test.get("ctx").map(hex).unwrap_or_default();
        let flags = test["flags"].as_array().unwrap();
        let is_wrong_length = flags.contains(&json!("IncorrectPublicKeyLength"));
        assert_eq!(key.len() != 1952, is_wrong_length, "{}", test["tcId"]);
        // Neither library takes such a key, so there is nothing to ask.
        let Ok(key) = <[u8; 1952]>::try_from(key) else {
            assert_eq!(test["result"], "invalid");
            wrong_lengths += 1;
            continue;
        };
        // Neither library takes a signature of another length. So another case
        // must not get one, or it would pass without its own fault.
        let signature = hex(&test["sig"]);
        let is_cut = signature.len() != 3309;
        let is_named = flags.contains(&json!("IncorrectSignatureLength"));
        assert_eq!(is_cut, is_named, "{}", test["tcId"]);
        assert!(!is_cut || test["result"] == "invalid", "{}", test["tcId"]);
        cut += usize::from(is_cut);
        let valid = is_valid_ml_dsa_65(&key, &hex(&test["msg"]), &context, &signature);
        let expected = test["result"] == "valid";
        assert_eq!(valid, expected, "{}: {}", test["tcId"], test["comment"]);
    }
    assert_eq!((wrong_lengths, cut), (4, 3));
}

/// Only to be seen with `--show-output`: x86-64 has two sets of code.
#[test]
fn says_which_code_the_second_library_uses() {
    let avx2 = libcrux_platform::simd256_support();
    println!("libcrux-ml-dsa uses AVX2: {avx2}");
}

/// The file leaves 29 cases open. Eight have a key of small order, which the
/// reader refuses before it asks a library, as the libraries do not agree there.
/// The others have a key of mixed order, and every library accepts them.
#[test]
fn ed25519_agrees_with_wycheproof() {
    let ml_dsa_65 = TestPair::new(&read("vectors.json"), "A").ml_dsa_65;
    let (tests, count) = wycheproof("ed25519_test.json");
    assert_eq!((tests.len(), count), (210, 210));
    let (mut small, mut mixed, mut cut) = (0, 0, 0);
    for (key, test) in tests {
        let name = format!("{}: {}", test["tcId"], test["comment"]);
        let ed25519: &[u8; 32] = key.as_slice().try_into().unwrap();
        let pair = PublicKeyPair {
            ed25519,
            ml_dsa_65: &ml_dsa_65,
        };
        let refused = read_signed_document(KeyKind::Document, pair, "index", b"1", b"");
        if test["flags"] == json!(["SmallOrderPublicKey"]) {
            assert_eq!(test["result"], "acceptable", "{name}");
            assert_eq!(refused, Err(Refusal::Key), "{name}");
            small += 1;
            continue;
        }
        assert_eq!(refused, Err(Refusal::EnvelopeNotCanonical), "{name}");
        mixed += usize::from(test["result"] == "acceptable");
        // Every key can be read. A signature cannot if its length is wrong.
        let key = ed25519_dalek::VerifyingKey::from_bytes(ed25519).unwrap();
        let (message, signature) = (hex(&test["msg"]), hex(&test["sig"]));
        let is_whole = signature.len() == 64;
        cut += usize::from(!is_whole);
        let signature = ed25519_dalek::Signature::from_slice(&signature);
        assert_eq!(signature.is_ok(), is_whole, "{name}");
        let valid = signature.is_ok_and(|signature| key.verify(&message, &signature).is_ok());
        assert_eq!(valid, test["result"] != "invalid", "{name}");
    }
    assert_eq!((small, mixed, cut), (8, 21, 12));
}

// Whatever comes in, the reader answers. A panic fails these tests.

/// The same bytes in every run.
struct Bytes(u64);

impl Bytes {
    fn next(&mut self, length: usize) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(length + 64);
        while bytes.len() < length {
            self.0 += 1;
            bytes.extend_from_slice(&Sha512::digest(self.0.to_be_bytes()));
        }
        bytes.truncate(length);
        bytes
    }

    fn below(&mut self, limit: usize) -> usize {
        let bytes = self.next(8).try_into().unwrap();
        (u64::from_be_bytes(bytes) % limit as u64) as usize
    }
}

#[test]
fn refuses_every_change_of_one_byte_and_every_shorter_text() {
    let pair = TestPair::new(&read("vectors.json"), "A");
    let document = b"{\"a\":[1,\"\\n\"]}";
    let envelope = pair.envelope(document, "index").into_bytes();
    let check = |document: &[u8], envelope: &[u8]| {
        answer(read_signed_document(
            KeyKind::Document,
            pair.public(),
            "index",
            document,
            envelope,
        ))
    };
    assert_eq!(check(document, &envelope), "accept");
    let mut reasons = HashSet::new();
    let mut random = Bytes(1);
    for at in 0..document.len() {
        assert_eq!(
            check(&document[..at], &envelope),
            "document-not-canonical",
            "{at}"
        );
        for bit in 0..8 {
            let mut changed = document.to_vec();
            changed[at] ^= 1 << bit;
            reasons.insert(("document", check(&changed, &envelope)));
        }
    }
    for at in 0..envelope.len() {
        assert_eq!(
            check(document, &envelope[..at]),
            "envelope-not-canonical",
            "{at}"
        );
        let mut changed = envelope.clone();
        changed[at] ^= 1 << random.below(8);
        reasons.insert(("envelope", check(document, &changed)));
    }
    // These, and never "accept". The damage went as far as each check.
    assert_eq!(
        reasons,
        HashSet::from([
            ("document", "document-not-canonical"),
            ("document", "signature"),
            ("envelope", "envelope-not-canonical"),
            ("envelope", "envelope-members"),
            ("envelope", "algs"),
            ("envelope", "role"),
            ("envelope", "key-id"),
            ("envelope", "signature-encoding"),
            ("envelope", "signature"),
        ])
    );
}

#[test]
fn refuses_random_bytes_and_signatures_of_every_length() {
    let pair = TestPair::new(&read("vectors.json"), "A");
    let envelope = pair.envelope(b"1", "index");
    let members: Value = serde_json::from_str(&envelope).unwrap();
    let mut random = Bytes(2);
    fn check(pair: PublicKeyPair<'_>, document: &[u8], envelope: &[u8]) -> &'static str {
        answer(read_signed_document(
            KeyKind::Document,
            pair,
            "index",
            document,
            envelope,
        ))
    }
    for _ in 0..1000 {
        let length = random.below(300);
        let bytes = random.next(length);
        assert_eq!(
            check(pair.public(), &bytes, envelope.as_bytes()),
            "document-not-canonical"
        );
        assert_eq!(check(pair.public(), b"1", &bytes), "envelope-not-canonical");
    }
    for (name, right) in [("ed25519", 64), ("ml-dsa-65", 3309)] {
        for length in [0, 1, right - 1, right, right + 1, 100_000] {
            let mut members = members.clone();
            members["sigs"][name] = json!(URL_SAFE_NO_PAD.encode(random.next(length)));
            let expected = if length == right {
                "signature"
            } else {
                "signature-encoding"
            };
            let answer = check(pair.public(), b"1", members.to_string().as_bytes());
            assert_eq!(answer, expected, "{name} {length}");
        }
    }
    // Any 32 and 1,952 bytes can come as keys, also with an envelope that names them.
    for _ in 0..200 {
        let ed25519 = random.next(32).try_into().unwrap();
        let ml_dsa_65 = random.next(1952).try_into().unwrap();
        for (ed25519, ml_dsa_65) in [
            (&ed25519, &ml_dsa_65),
            (&pair.ed25519, &ml_dsa_65),
            (&ed25519, &pair.ml_dsa_65),
        ] {
            let mut id = Sha256::new();
            id.update((ALGS.len() as u16).to_be_bytes());
            id.update(ALGS);
            id.update(32u32.to_be_bytes());
            id.update(ed25519);
            id.update(1952u32.to_be_bytes());
            id.update(ml_dsa_65);
            let id: String = id.finalize().iter().map(|b| format!("{b:02x}")).collect();
            let mut members = members.clone();
            members["keyId"] = json!(format!("pair:sha256:{id}"));
            let keys = PublicKeyPair { ed25519, ml_dsa_65 };
            let answer = check(keys, b"1", members.to_string().as_bytes());
            assert_eq!(answer, "signature");
        }
    }
}

#[test]
fn both_ml_dsa_65_libraries_refuse_damaged_signatures_and_keys() {
    let pair = TestPair::new(&read("vectors.json"), "A");
    let message = b"message";
    let signature = ml_dsa::signature::Signer::sign(&pair.ml_dsa_65_key, message).encode();
    let is_valid =
        |key: &[u8; 1952], signature: &[u8]| is_valid_ml_dsa_65(key, message, &[], signature);
    assert!(is_valid(&pair.ml_dsa_65, &signature));
    let mut random = Bytes(3);
    for at in 0..signature.len() {
        let mut changed = signature.to_vec();
        changed[at] ^= 1 << random.below(8);
        assert!(!is_valid(&pair.ml_dsa_65, &changed), "{at}");
    }
    for at in 0..1952 {
        let mut changed = pair.ml_dsa_65;
        changed[at] ^= 1 << random.below(8);
        assert!(!is_valid(&changed, &signature), "{at}");
    }
    for length in [0, 1, 3308, 3309, 3310, 100_000] {
        assert!(!is_valid(&pair.ml_dsa_65, &random.next(length)));
        assert!(!is_valid(
            &random.next(1952).try_into().unwrap(),
            &signature
        ));
    }
}
