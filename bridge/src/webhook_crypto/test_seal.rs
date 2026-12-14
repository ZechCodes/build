//! What the hosted ingress does, for tests whose keys are generated in the
//! test: seal a call to a recipient key the bridge published.

use hpke::aead::ChaCha20Poly1305;
use hpke::kdf::HkdfSha256;
use hpke::kem::X25519HkdfSha256;
use hpke::{Deserializable, OpModeS, Serializable};

use super::{encode_header, EnvelopeHeader, INFO_LABEL};

/// A CSPRNG for the test sealer, on the libsodium source the bridge already
/// uses (`hpke` wants `rand_core` 0.9's traits).
struct SodiumRng;

impl hpke::rand_core::RngCore for SodiumRng {
    fn next_u32(&mut self) -> u32 {
        u32::from_le_bytes(crate::transport::random_bytes(4).try_into().unwrap())
    }
    fn next_u64(&mut self) -> u64 {
        u64::from_le_bytes(crate::transport::random_bytes(8).try_into().unwrap())
    }
    fn fill_bytes(&mut self, dst: &mut [u8]) {
        dst.copy_from_slice(&crate::transport::random_bytes(dst.len()));
    }
}

impl hpke::rand_core::CryptoRng for SodiumRng {}

/// Seal `plaintext` to the raw X25519 `public_key` under `header`.
pub fn seal(public_key: &[u8], header: &EnvelopeHeader, plaintext: &[u8]) -> Vec<u8> {
    let encoded = encode_header(header);
    let public = <X25519HkdfSha256 as hpke::Kem>::PublicKey::from_bytes(public_key).unwrap();
    let info = [INFO_LABEL, encoded.as_slice()].concat();
    let (enc, ciphertext) =
        hpke::single_shot_seal::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256, _>(
            &OpModeS::Base,
            &public,
            &info,
            plaintext,
            b"",
            &mut SodiumRng,
        )
        .unwrap();
    [encoded, enc.to_bytes().to_vec(), ciphertext].concat()
}

/// The sealed plaintext: allowlisted signature headers, then the body.
pub fn plaintext(headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let count = u16::try_from(headers.len()).unwrap();
    let mut out = count.to_be_bytes().to_vec();
    for (name, value) in headers {
        out.push(u8::try_from(name.len()).unwrap());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(&u32::try_from(value.len()).unwrap().to_be_bytes());
        out.extend_from_slice(value.as_bytes());
    }
    out.extend_from_slice(body);
    out
}
