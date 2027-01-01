use std::borrow::Cow;

use bytes::BytesMut;
use serde::{Deserialize, Serialize};

use crate::app::asset_reads::AssetLocator;
use crate::carrier::asset_cipher::AssetCipher;

pub(super) const FRAME_MAX: usize = 16 * 1024;
pub(super) const DATA_MAX: usize = 16_000;
/// Records carried as they are. DTLS is then their only encryption.
pub(super) const CLEAR_PROTOCOL: &str = "dtls-binary-v1";
pub(super) const CREDIT_MAX: u8 = 8;
const CONTROL_MAX: usize = 8 * 1024;
const HEADER: usize = 34;
const OVERHEAD: usize = 40;
const MAGIC: &[u8; 4] = b"BAS1";
const CLIENT: u8 = 1;
const DEVICE: u8 = 2;
const CONTROL: u8 = 0;
const DATA: u8 = 1;

/// How a record crosses the channel. Every wire starts sealed, and only an
/// authenticated bind moves it on.
enum Records {
    Sealed(AssetCipher),
    Clear,
}

impl Records {
    fn overhead(&self) -> usize {
        match self {
            Self::Sealed(_) => OVERHEAD,
            Self::Clear => 0,
        }
    }

    fn open<'a>(&self, packet: &'a [u8]) -> Option<Cow<'a, [u8]>> {
        match self {
            Self::Sealed(cipher) => cipher.open(packet).ok().map(Cow::Owned),
            Self::Clear => Some(Cow::Borrowed(packet)),
        }
    }

    fn close(&self, record: BytesMut) -> Option<BytesMut> {
        match self {
            Self::Sealed(cipher) => cipher
                .seal(&record)
                .ok()
                .map(|sealed| BytesMut::from(sealed.as_slice())),
            Self::Clear => Some(record),
        }
    }
}

pub(super) struct Wire {
    records: Records,
    binding: [u8; 16],
    sent: u64,
    heard: u64,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Control {
    /// `payload_protocol` asks for everything after `bound` to go unsealed.
    Bind {
        payload_protocol: Option<String>,
    },
    Open(Open),
    Credit {
        count: u8,
    },
    Cancel,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Open {
    pub locator: AssetLocator,
    pub range: Option<ByteRange>,
    pub etag: Option<String>,
    pub credit: u8,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ByteRange {
    pub start: u64,
    pub end: Option<u64>,
}

impl Wire {
    pub(super) fn new(cipher: AssetCipher, binding: [u8; 16]) -> Self {
        Self {
            records: Records::Sealed(cipher),
            binding,
            sent: 0,
            heard: 0,
        }
    }

    /// Leave the payload layer behind, both ways, from the next record on.
    pub(super) fn go_clear(&mut self) {
        self.records = Records::Clear;
    }

    pub(super) fn receive(&mut self, packet: &[u8]) -> Option<(u32, Control)> {
        if !(HEADER + self.records.overhead()..=FRAME_MAX).contains(&packet.len()) {
            return None;
        }
        let bytes = self.records.open(packet)?;
        let sequence = self.heard.checked_add(1)?;
        let header = record_header(&self.binding, CLIENT, CONTROL, sequence, 0);
        if bytes[..30] != header[..30] || bytes.len() - HEADER > CONTROL_MAX {
            return None;
        }
        let id = u32::from_be_bytes(bytes[30..HEADER].try_into().ok()?);
        let control = serde_json::from_slice(&bytes[HEADER..]).ok()?;
        self.heard = sequence;
        Some((id, control))
    }

    pub(super) fn control(&mut self, id: u32, value: impl Serialize) -> Option<BytesMut> {
        let body = serde_json::to_vec(&value).ok()?;
        if body.len() > CONTROL_MAX {
            return None;
        }
        self.send(CONTROL, id, &[&body])
    }

    pub(super) fn data(&mut self, id: u32, offset: u64, bytes: &[u8]) -> Option<BytesMut> {
        if bytes.is_empty() || bytes.len() > DATA_MAX {
            return None;
        }
        self.send(DATA, id, &[&offset.to_be_bytes(), bytes])
    }

    fn send(&mut self, kind: u8, id: u32, parts: &[&[u8]]) -> Option<BytesMut> {
        let sequence = self.sent.checked_add(1)?;
        let header = record_header(&self.binding, DEVICE, kind, sequence, id);
        let body: usize = parts.iter().map(|part| part.len()).sum();
        let mut record = BytesMut::with_capacity(HEADER + body);
        record.extend_from_slice(&header);
        for part in parts {
            record.extend_from_slice(part);
        }
        let packet = self.records.close(record)?;
        self.sent = sequence;
        Some(packet)
    }
}

fn record_header(binding: &[u8; 16], sender: u8, kind: u8, sequence: u64, id: u32) -> [u8; HEADER] {
    let mut header = [0; HEADER];
    header[..4].copy_from_slice(MAGIC);
    header[4..20].copy_from_slice(binding);
    header[20] = sender;
    header[21] = kind;
    header[22..30].copy_from_slice(&sequence.to_be_bytes());
    header[30..].copy_from_slice(&id.to_be_bytes());
    header
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: [u8; 16] = [7; 16];

    fn client_record(sequence: u64, control: &str) -> Vec<u8> {
        let mut record = record_header(&TOKEN, CLIENT, CONTROL, sequence, 0).to_vec();
        record.extend_from_slice(control.as_bytes());
        record
    }

    #[test]
    fn checks_record_binding_and_order_and_seals_raw_data() {
        let cipher = AssetCipher::testing();
        let bind = cipher
            .seal(&client_record(1, r#"{"type":"bind"}"#))
            .unwrap();
        let mut wire = Wire::new(cipher, TOKEN);
        assert!(matches!(
            wire.receive(&bind),
            Some((
                0,
                Control::Bind {
                    payload_protocol: None
                }
            ))
        ));
        assert!(wire.receive(&bind).is_none());

        let bytes = vec![42; DATA_MAX];
        let data = wire.data(17, 8192, &bytes).unwrap();
        assert!(data.len() <= FRAME_MAX);
        assert_data_record(&wire.records.open(&data).unwrap(), &bytes);
    }

    fn assert_data_record(record: &[u8], bytes: &[u8]) {
        assert_eq!(
            &record[..HEADER],
            &record_header(&TOKEN, DEVICE, DATA, 1, 17)
        );
        assert_eq!(&record[HEADER..HEADER + 8], &8192u64.to_be_bytes());
        assert_eq!(&record[HEADER + 8..], bytes);
    }

    #[test]
    fn a_sealed_wire_reads_no_clear_record() {
        let mut wire = Wire::new(AssetCipher::testing(), TOKEN);
        let padded = format!(r#"{{"type":"bind"}}{}"#, " ".repeat(64));
        assert!(wire.receive(&client_record(1, &padded)).is_none());
    }

    #[test]
    fn a_clear_wire_keeps_counting_and_still_checks_every_record() {
        let cipher = AssetCipher::testing();
        let bind = cipher
            .seal(&client_record(1, r#"{"type":"bind"}"#))
            .unwrap();
        let sealed = cipher
            .seal(&client_record(2, r#"{"type":"cancel"}"#))
            .unwrap();
        let mut wire = Wire::new(cipher, TOKEN);
        wire.receive(&bind).unwrap();
        wire.go_clear();

        let cancel = client_record(2, r#"{"type":"cancel"}"#);
        let mut other_peer = cancel.clone();
        other_peer[4] ^= 1;
        let mut reflected = cancel.clone();
        reflected[20] = DEVICE;
        let skipped = client_record(3, r#"{"type":"cancel"}"#);
        for refused in [&sealed, &other_peer, &reflected, &skipped] {
            assert!(wire.receive(refused).is_none());
        }
        assert!(wire.receive(&cancel[..HEADER - 1]).is_none());
        assert!(matches!(wire.receive(&cancel), Some((0, Control::Cancel))));
        assert!(wire.receive(&cancel).is_none(), "a record is read once");

        let bytes = vec![42; DATA_MAX];
        assert_data_record(&wire.data(17, 8192, &bytes).unwrap(), &bytes);
    }
}
