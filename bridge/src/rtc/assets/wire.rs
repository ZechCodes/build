use bytes::BytesMut;
use serde::{Deserialize, Serialize};

use crate::app::asset_reads::AssetLocator;
use crate::carrier::asset_cipher::AssetCipher;

pub(super) const FRAME_MAX: usize = 16 * 1024;
pub(super) const DATA_MAX: usize = 16_000;
pub(super) const CREDIT_MAX: u8 = 8;
const CONTROL_MAX: usize = 8 * 1024;
const HEADER: usize = 34;
const OVERHEAD: usize = 40;
const MAGIC: &[u8; 4] = b"BAS1";
const CLIENT: u8 = 1;
const DEVICE: u8 = 2;
const CONTROL: u8 = 0;
const DATA: u8 = 1;

pub(super) struct Wire {
    cipher: AssetCipher,
    binding: [u8; 16],
    sent: u64,
    heard: u64,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Control {
    Bind,
    Open(Open),
    Credit { count: u8 },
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
            cipher,
            binding,
            sent: 0,
            heard: 0,
        }
    }

    pub(super) fn receive(&mut self, packet: &[u8]) -> Option<(u32, Control)> {
        if !(HEADER + OVERHEAD..=FRAME_MAX).contains(&packet.len()) {
            return None;
        }
        let bytes = self.cipher.open(packet).ok()?;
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
        let mut clear =
            Vec::with_capacity(HEADER + parts.iter().map(|part| part.len()).sum::<usize>());
        clear.extend_from_slice(&header);
        for part in parts {
            clear.extend_from_slice(part);
        }
        let sealed = self.cipher.seal(&clear).ok()?;
        self.sent = sequence;
        Some(BytesMut::from(sealed.as_slice()))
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

    #[test]
    fn checks_record_binding_and_order_and_seals_raw_data() {
        let cipher = AssetCipher::testing();
        let token = [7; 16];
        let mut bind = record_header(&token, CLIENT, CONTROL, 1, 0).to_vec();
        bind.extend_from_slice(br#"{"type":"bind"}"#);
        let bind = cipher.seal(&bind).unwrap();
        let mut wire = Wire::new(cipher, token);
        assert!(matches!(wire.receive(&bind), Some((0, Control::Bind))));
        assert!(wire.receive(&bind).is_none());

        let bytes = vec![42; DATA_MAX];
        let data = wire.data(17, 8192, &bytes).unwrap();
        assert!(data.len() <= FRAME_MAX);
        let clear = wire.cipher.open(&data).unwrap();
        assert_eq!(
            &clear[..HEADER],
            &record_header(&token, DEVICE, DATA, 1, 17)
        );
        assert_eq!(&clear[HEADER..HEADER + 8], &8192u64.to_be_bytes());
        assert_eq!(&clear[HEADER + 8..], bytes.as_slice());
    }
}
