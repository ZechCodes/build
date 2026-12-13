//! Byte layout of envelope v1: the clear binding header and the sealed
//! plaintext. Pure parsing; no keys.

use super::{
    EnvelopeHeader, OpenError, SignatureHeader, ENVELOPE_VERSION, MAX_BODY_BYTES,
    MAX_ENVELOPE_BYTES, MAX_HEADERS, MAX_HEADER_VALUE_BYTES, SIGNATURE_HEADER_ALLOWLIST,
};

const MAX_IDENTIFIER_BYTES: usize = 128;

/// A forward-only reader whose every shortfall is [`OpenError::Malformed`].
struct Reader<'a> {
    bytes: &'a [u8],
    position: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, position: 0 }
    }

    fn take(&mut self, count: usize) -> Result<&'a [u8], OpenError> {
        let end = self
            .position
            .checked_add(count)
            .filter(|end| *end <= self.bytes.len())
            .ok_or(OpenError::Malformed)?;
        let taken = &self.bytes[self.position..end];
        self.position = end;
        Ok(taken)
    }

    fn array<const N: usize>(&mut self) -> Result<[u8; N], OpenError> {
        Ok(self.take(N)?.try_into().expect("take returns N bytes"))
    }

    fn u8(&mut self) -> Result<u8, OpenError> {
        Ok(self.array::<1>()?[0])
    }

    fn u16(&mut self) -> Result<u16, OpenError> {
        Ok(u16::from_be_bytes(self.array()?))
    }

    fn u32(&mut self) -> Result<u32, OpenError> {
        Ok(u32::from_be_bytes(self.array()?))
    }

    fn u64(&mut self) -> Result<u64, OpenError> {
        Ok(u64::from_be_bytes(self.array()?))
    }

    fn short_bytes(&mut self) -> Result<&'a [u8], OpenError> {
        let length = self.u8()?;
        self.take(usize::from(length))
    }

    fn identifier(&mut self) -> Result<String, OpenError> {
        let raw = self.short_bytes()?;
        if is_identifier(raw) {
            Ok(String::from_utf8(raw.to_vec()).expect("identifiers are ASCII"))
        } else {
            Err(OpenError::Malformed)
        }
    }

    fn rest(&self) -> &'a [u8] {
        &self.bytes[self.position..]
    }

    fn position(&self) -> usize {
        self.position
    }
}

/// `[A-Za-z0-9._:-]{1,128}`, the same rule as the hosted seal.
pub(crate) fn is_identifier(raw: &[u8]) -> bool {
    (1..=MAX_IDENTIFIER_BYTES).contains(&raw.len())
        && raw
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b".:_-".contains(b))
}

/// The clear header, its length, and the bytes after it (enc ‖ ciphertext).
pub(super) fn split_envelope(envelope: &[u8]) -> Result<(EnvelopeHeader, &[u8], &[u8]), OpenError> {
    if envelope.len() > MAX_ENVELOPE_BYTES {
        return Err(OpenError::TooLarge);
    }
    let mut reader = Reader::new(envelope);
    match reader.u8()? {
        ENVELOPE_VERSION => {}
        _ => return Err(OpenError::UnsupportedVersion),
    }
    let header = EnvelopeHeader {
        device_id: reader.identifier()?,
        hook_id: reader.identifier()?,
        delivery_id: reader.identifier()?,
        handler_revision: reader.identifier()?,
        device_epoch: reader.u64()?,
        key_version: reader.u64()?,
        received_at_ms: reader.u64()?,
    };
    if header.key_version == 0 {
        return Err(OpenError::Malformed);
    }
    let (clear, sealed) = envelope.split_at(reader.position());
    Ok((header, clear, sealed))
}

/// Reads the clear binding **without authenticating it**. For routing and
/// diagnostics only: nothing here is trusted until
/// [`super::RecipientKeyring::open`] succeeds against the binding the
/// device-authenticated delivery channel carried.
pub fn peek_binding(envelope: &[u8]) -> Result<EnvelopeHeader, OpenError> {
    split_envelope(envelope).map(|(header, _, _)| header)
}

/// The clear header exactly as the hosted seal writes it. The bridge never
/// seals; this exists so tests and adapters can rebuild the HPKE `info`.
pub fn encode_header(header: &EnvelopeHeader) -> Vec<u8> {
    let mut out = vec![ENVELOPE_VERSION];
    for field in [
        &header.device_id,
        &header.hook_id,
        &header.delivery_id,
        &header.handler_revision,
    ] {
        out.push(u8::try_from(field.len()).expect("identifiers are at most 128 bytes"));
        out.extend_from_slice(field.as_bytes());
    }
    for number in [
        header.device_epoch,
        header.key_version,
        header.received_at_ms,
    ] {
        out.extend_from_slice(&number.to_be_bytes());
    }
    out
}

/// Splits an opened plaintext into its signature headers and exact body,
/// re-checking every intake rule: the plaintext is sender-influenced bytes.
pub(super) fn decode_plaintext(
    plaintext: &[u8],
) -> Result<(Vec<SignatureHeader>, Vec<u8>), OpenError> {
    let mut reader = Reader::new(plaintext);
    let count = usize::from(reader.u16()?);
    if count > MAX_HEADERS {
        return Err(OpenError::DisallowedHeader);
    }
    let mut headers: Vec<SignatureHeader> = Vec::with_capacity(count);
    for _ in 0..count {
        let header = read_signature_header(&mut reader)?;
        if headers.iter().any(|seen| seen.name == header.name) {
            return Err(OpenError::DisallowedHeader);
        }
        headers.push(header);
    }
    let body = reader.rest();
    if body.len() > MAX_BODY_BYTES {
        return Err(OpenError::TooLarge);
    }
    Ok((headers, body.to_vec()))
}

fn read_signature_header(reader: &mut Reader<'_>) -> Result<SignatureHeader, OpenError> {
    let name = reader.short_bytes()?;
    let value_length = usize::try_from(reader.u32()?).map_err(|_| OpenError::Malformed)?;
    let value = reader.take(value_length)?;
    let name = SIGNATURE_HEADER_ALLOWLIST
        .iter()
        .find(|allowed| allowed.as_bytes() == name)
        .ok_or(OpenError::DisallowedHeader)?;
    if !is_header_value(value) {
        return Err(OpenError::DisallowedHeader);
    }
    Ok(SignatureHeader {
        name: (*name).to_owned(),
        value: String::from_utf8(value.to_vec()).expect("printable ASCII"),
    })
}

/// 1 to 1,024 bytes of printable ASCII (0x20..=0x7E).
fn is_header_value(value: &[u8]) -> bool {
    (1..=MAX_HEADER_VALUE_BYTES).contains(&value.len())
        && value.iter().all(|b| (0x20..=0x7e).contains(b))
}
