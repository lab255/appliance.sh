//! Version 2 of the signature envelope: two signatures over the same bytes, by
//! one pair of keys, and both have to be right. The reader in Node.js
//! (`packages/cli/src/utils/signature-envelope-v2.ts`) has the same rules and
//! the same test files, so a change here needs the same change there.
//!
//! This only checks. No program uses it yet.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ml_dsa::MlDsa65;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256, Sha512};
use std::fmt;

const ENVELOPE: &str = "appliance.signature/v2";
/// The one set of algorithms this reader knows, in the order of the key id.
const ALGS: &str = "ed25519+ml-dsa-65";
const MAX_DEPTH: usize = 64;
/// The largest integer that every language reads the same way, 2^53 - 1.
const MAX_INTEGER: u64 = (1 << 53) - 1;

// What the libraries disagree on for Ed25519, or change between versions, is
// decided here before they are asked. The numbers are big-endian, and all of one
// length, so they compare as text.
/// p = 2^255 - 19: the coordinates are below it.
const FIELD: &str = "7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed";
/// L: the order of the group, which S is below.
const ORDER: &str = "1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed";
/// y of the eight points of small order, which are these with either sign.
const SMALL_ORDER: [&str; 5] = [
    "0000000000000000000000000000000000000000000000000000000000000001",
    "7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffec",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826",
    "7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7",
];

/// What a key is for. There is no kind that may sign everything.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyKind {
    Delegation,
    Document,
}

impl KeyKind {
    fn roles(self) -> &'static [&'static str] {
        match self {
            KeyKind::Delegation => &["delegation"],
            KeyKind::Document => &["index", "blacklist"],
        }
    }
}

/// Two raw public keys that only count together.
#[derive(Clone, Copy)]
pub struct PublicKeyPair<'a> {
    pub ed25519: &'a [u8; 32],
    pub ml_dsa_65: &'a [u8; 1952],
}

/// Why a document was refused: the first of these, in this order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    RoleNotAllowed,
    /// A key of the wrong length cannot get here, as it does in Node.js.
    Key,
    DocumentNotCanonical,
    EnvelopeNotCanonical,
    EnvelopeMembers,
    Algs,
    Role,
    KeyId,
    SignatureEncoding,
    Signature,
}

impl Refusal {
    /// The name of the reason, the same as in Node.js.
    pub fn reason(self) -> &'static str {
        match self {
            Refusal::RoleNotAllowed => "role-not-allowed",
            Refusal::Key => "key",
            Refusal::DocumentNotCanonical => "document-not-canonical",
            Refusal::EnvelopeNotCanonical => "envelope-not-canonical",
            Refusal::EnvelopeMembers => "envelope-members",
            Refusal::Algs => "algs",
            Refusal::Role => "role",
            Refusal::KeyId => "key-id",
            Refusal::SignatureEncoding => "signature-encoding",
            Refusal::Signature => "signature",
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "Signed document refused: {}", self.reason())
    }
}

impl std::error::Error for Refusal {}

/// Check a document against its envelope and return what it says.
///
/// The kind of key, the pair and the role are what the caller expects. Nothing
/// of the kind is taken from the envelope: those members are not signed.
pub fn read_signed_document(
    kind: KeyKind,
    pair: PublicKeyPair<'_>,
    role: &str,
    document: &[u8],
    envelope: &[u8],
) -> Result<Value, Refusal> {
    if !kind.roles().contains(&role) {
        return Err(Refusal::RoleNotAllowed);
    }
    if !is_plain_point(pair.ed25519) {
        return Err(Refusal::Key);
    }
    let value = parse_canonical(document).ok_or(Refusal::DocumentNotCanonical)?;
    let read = parse_canonical(envelope).ok_or(Refusal::EnvelopeNotCanonical)?;

    let members = exactly(&read, &["algs", "envelope", "keyId", "role", "sigs"])
        .ok_or(Refusal::EnvelopeMembers)?;
    let sigs =
        exactly(&members["sigs"], &["ed25519", "ml-dsa-65"]).ok_or(Refusal::EnvelopeMembers)?;
    if members["envelope"] != ENVELOPE {
        return Err(Refusal::EnvelopeMembers);
    }
    if members["algs"] != ALGS {
        return Err(Refusal::Algs);
    }
    if members["role"] != role {
        return Err(Refusal::Role);
    }
    if members["keyId"] != key_id(pair) {
        return Err(Refusal::KeyId);
    }
    let ed25519 = decode::<64>(&sigs["ed25519"]);
    let ml_dsa_65 = decode::<3309>(&sigs["ml-dsa-65"]);
    let (Some(ed25519), Some(ml_dsa_65)) = (ed25519, ml_dsa_65) else {
        return Err(Refusal::SignatureEncoding);
    };

    let mut signed = format!("appliance/v2/{role}/{ALGS}\0").into_bytes();
    signed.extend_from_slice(&Sha512::digest(document));
    // Always both, and one answer for both.
    let valid = [
        is_plain_signature(&ed25519) && is_valid_ed25519(pair.ed25519, &signed, &ed25519),
        is_valid_ml_dsa_65(pair.ml_dsa_65, &signed, &ml_dsa_65),
    ];
    if valid != [true, true] {
        return Err(Refusal::Signature);
    }
    Ok(value)
}

/// Parse bytes that are exactly the canonical form (RFC 8785) of their value.
/// As a repeated name is kept once, it is refused as well.
fn parse_canonical(bytes: &[u8]) -> Option<Value> {
    // This refuses half a surrogate pair, and stops at 128 levels.
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let mut canonical = String::with_capacity(bytes.len());
    write_canonical(&value, 0, &mut canonical)?;
    (canonical.as_bytes() == bytes).then_some(value)
}

/// `None` for a number that languages read differently, and for nesting that
/// is too deep for some reader.
fn write_canonical(value: &Value, depth: usize, out: &mut String) -> Option<()> {
    if depth == MAX_DEPTH && (value.is_array() || value.is_object()) {
        return None;
    }
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => out.push_str(&value.to_string()),
        // `-0`, a fraction and an exponent are no integers here.
        Value::Number(number) => {
            let size = number.as_i64().map(i64::unsigned_abs)?;
            if size > MAX_INTEGER {
                return None;
            }
            out.push_str(&number.to_string());
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, depth + 1, out)?;
            }
            out.push(']');
        }
        Value::Object(members) => {
            let mut members: Vec<_> = members.iter().collect();
            // Not the order of the bytes: it differs above U+FFFF.
            members.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            out.push('{');
            for (index, (name, item)) in members.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&Value::from(name.as_str()).to_string());
                out.push(':');
                write_canonical(item, depth + 1, out)?;
            }
            out.push('}');
        }
    }
    Some(())
}

/// The members of an object that has exactly these.
fn exactly<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Map<String, Value>> {
    let members = value.as_object()?;
    (members.len() == names.len() && names.iter().all(|name| members.contains_key(*name)))
        .then_some(members)
}

/// A key, or R, in the one way to write it, and not of small order. With a key
/// of small order, a signature can be valid for many documents.
fn is_plain_point(encoded: &[u8]) -> bool {
    let mut point = encoded.to_vec();
    point.reverse();
    // The highest bit is the sign of x.
    point[0] &= 0x7f;
    let y = hex(&point);
    y.as_str() < FIELD && !SMALL_ORDER.contains(&y.as_str())
}

fn is_plain_signature(signature: &[u8; 64]) -> bool {
    let (r, s) = signature.split_at(32);
    let s: Vec<u8> = s.iter().rev().copied().collect();
    is_plain_point(r) && hex(&s).as_str() < ORDER
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The pair has one id, over the set, its order, and both keys with their lengths.
fn key_id(pair: PublicKeyPair<'_>) -> String {
    let mut hash = Sha256::new();
    hash.update((ALGS.len() as u16).to_be_bytes());
    hash.update(ALGS);
    for key in [&pair.ed25519[..], &pair.ml_dsa_65[..]] {
        hash.update((key.len() as u32).to_be_bytes());
        hash.update(key);
    }
    format!("pair:sha256:{}", hex(&hash.finalize()))
}

fn decode<const SIZE: usize>(text: &Value) -> Option<[u8; SIZE]> {
    // This refuses padding, and bits at the end that say nothing but are not zero.
    URL_SAFE_NO_PAD.decode(text.as_str()?).ok()?.try_into().ok()
}

/// S*B = R + k*A with k = SHA-512(R || A || M) mod L, where R is compared as it
/// is written and nothing is multiplied by 8. So never a function that checks
/// many signatures at once.
fn is_valid_ed25519(key: &[u8; 32], signed: &[u8], signature: &[u8; 64]) -> bool {
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    VerifyingKey::from_bytes(key).is_ok_and(|key| {
        key.verify(signed, &Signature::from_bytes(signature))
            .is_ok()
    })
}

/// The plain form (FIPS 204) with no context.
fn is_valid_ml_dsa_65(key: &[u8; 1952], signed: &[u8], signature: &[u8; 3309]) -> bool {
    let key = ml_dsa::VerifyingKey::<MlDsa65>::decode(&(*key).into());
    ml_dsa::Signature::<MlDsa65>::try_from(&signature[..])
        .is_ok_and(|signature| key.verify_with_context(signed, &[], &signature))
}

// The other tests are in `tests`, and only see what is public.
#[cfg(test)]
mod tests {
    use super::*;

    fn read(name: &str) -> Value {
        let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata");
        serde_json::from_slice(&std::fs::read(folder.join(name)).unwrap()).unwrap()
    }

    fn unhex(value: &Value) -> Vec<u8> {
        let text = value.as_str().unwrap();
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect()
    }

    /// The library is not asked here. Each half is tested with another half that
    /// is in order, so that nothing else can refuse it. The test in Node.js
    /// calculates the lists.
    #[test]
    fn refuses_the_unusual_r_and_s_of_wycheproof_and_no_other() {
        let list = read("unusual-ed25519-signatures.json");
        let is_in = |name: &str, id: &Value| list[name].as_array().unwrap().contains(id);
        let vectors = read("vectors.json");
        let plain_r = URL_SAFE_NO_PAD
            .decode(vectors["keys"]["A"]["ed25519"].as_str().unwrap())
            .unwrap();
        let file = read("wycheproof/ed25519_test.json");
        let groups = file["testGroups"].as_array().unwrap();
        let (mut whole, mut unusual) = (0, (0, 0));
        for test in groups
            .iter()
            .flat_map(|group| group["tests"].as_array().unwrap())
        {
            let id = &test["tcId"];
            // Another length does not get this far.
            let Ok(signature) = <[u8; 64]>::try_from(unhex(&test["sig"])) else {
                assert_eq!(test["result"], "invalid", "{id}");
                continue;
            };
            whole += 1;
            let (mut only_r, mut only_s) = (signature, signature);
            only_r[32..].fill(0);
            only_s[..32].copy_from_slice(&plain_r);
            let (r, s) = (is_in("r", id), is_in("s", id));
            assert_eq!(is_plain_signature(&only_r), !r, "R of {id}");
            assert_eq!(is_plain_signature(&only_s), !s, "S of {id}");
            assert_eq!(is_plain_signature(&signature), !r && !s, "{id}");
            assert!(test["result"] != "valid" || !r && !s, "{id}");
            unusual.0 += usize::from(r);
            unusual.1 += usize::from(s);
        }
        let length = |name: &str| list[name].as_array().unwrap().len();
        assert_eq!(whole, 198);
        assert_eq!(unusual, (length("r"), length("s")));
    }
}
