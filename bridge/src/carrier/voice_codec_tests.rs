use serde_json::json;

use super::super::testing::client_request;
use super::super::{CarrierHandle, SessionRegistry};
use super::*;

const DEVICE: &str = "device-1";

struct Minted {
    registry: SessionRegistry,
    key: String,
    relay: CarrierHandle,
    channel: CarrierHandle,
}

/// One session minted over the relay for `verified`, not yet on a channel.
fn minted(verified: Option<&str>) -> Minted {
    let registry = SessionRegistry::default();
    let (relay, _) = CarrierHandle::open();
    let (channel, _) = CarrierHandle::open_channel();
    let key = transport::generate_session_key();
    registry
        .open_with_device("s-1", key.clone(), &relay, verified)
        .unwrap();
    Minted {
        registry,
        key,
        relay,
        channel,
    }
}

impl Minted {
    fn admit(&self, carrier: &CarrierHandle) -> SessionSender {
        let hello = client_request(&self.key, "s-1", "data", json!({"id": 1}));
        self.registry.admit(&hello, carrier).unwrap().1
    }

    fn greeted(&self) -> SessionSender {
        let sender = self.admit(&self.channel);
        sender.opening().mark_greeted();
        sender
    }
}

#[test]
fn a_greeted_verified_opening_on_a_channel_gets_a_codec_both_ends_can_read() {
    let minted = minted(Some(DEVICE));
    let codec = minted
        .registry
        .voice_codec(&minted.greeted())
        .expect("voice is granted");
    assert_eq!((codec.device(), codec.session_id()), (DEVICE, "s-1"));

    let sealed: Envelope =
        serde_json::from_str(&codec.seal(json!({"hello": "client"})).unwrap()).unwrap();
    let frame = transport::decrypt_envelope(&minted.key, &sealed).unwrap();
    assert_eq!(frame.sender, transport::SENDER_DEVICE);
    assert_eq!(frame.payload, json!({"hello": "client"}));

    let from_client = client_request(&minted.key, "s-1", "data", json!({"hello": "bridge"}));
    assert_eq!(
        codec.open(&serde_json::to_string(&from_client).unwrap()),
        Some(json!({"hello": "bridge"}))
    );
}

#[test]
fn the_relay_alone_grants_no_voice() {
    let minted = minted(Some(DEVICE));
    let sender = minted.admit(&minted.relay);
    sender.opening().mark_greeted();
    assert!(minted.registry.voice_codec(&sender).is_none());
}

#[test]
fn an_unverified_or_ungreeted_opening_gets_no_codec() {
    let unverified = minted(None);
    assert!(unverified
        .registry
        .voice_codec(&unverified.greeted())
        .is_none());

    let ungreeted = minted(Some(DEVICE));
    let sender = ungreeted.admit(&ungreeted.channel);
    assert!(ungreeted.registry.voice_codec(&sender).is_none());
}

#[test]
fn a_session_id_minted_again_grants_nothing_to_the_opening_before_it() {
    let minted = minted(Some(DEVICE));
    let earlier = minted.greeted();
    let codec = minted.registry.voice_codec(&earlier).unwrap();
    minted.registry.end("s-1");
    minted
        .registry
        .open_with_device("s-1", minted.key.clone(), &minted.channel, Some(DEVICE))
        .unwrap();
    minted.greeted();

    assert!(minted.registry.voice_codec(&earlier).is_none());
    assert!(!codec.is_live());
    assert!(codec.seal(json!({})).is_none());
    let late = client_request(&minted.key, "s-1", "data", json!({}));
    assert!(codec.open(&serde_json::to_string(&late).unwrap()).is_none());
}

#[test]
fn only_this_session_s_client_data_opens() {
    let minted = minted(Some(DEVICE));
    let codec = minted.registry.voice_codec(&minted.greeted()).unwrap();
    let text = |envelope: &Envelope| serde_json::to_string(envelope).unwrap();

    let reflected = codec.seal(json!({"n": 1})).unwrap();
    assert!(codec.open(&reflected).is_none(), "its own direction");
    let other_session = client_request(&minted.key, "s-2", "data", json!({}));
    assert!(codec.open(&text(&other_session)).is_none());
    let close = client_request(&minted.key, "s-1", "close", json!({}));
    assert!(codec.open(&text(&close)).is_none());
    let other_key = transport::generate_session_key();
    let forged = client_request(&other_key, "s-1", "data", json!({}));
    assert!(codec.open(&text(&forged)).is_none());
    assert!(codec.open("not an envelope").is_none());
}
