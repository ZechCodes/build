//! One claimed call, from its sealed bytes to the request its script gets.

use crate::store::webhook_inbox::{ClaimedWebhookCall, WebhookFailureCode};
use crate::webhook_crypto::{
    EnvelopeHeader, KeyStoreError, OpenedDelivery, RecipientKeyStore, SignatureHeader,
};
use crate::webhook_handler::{DeliveryId, ScriptRevision, SignatureMetadata, WebhookRequest};

/// What a claimed call became once opened.
#[derive(Debug)]
pub enum Prepared {
    /// Ready to run `revision` with `request`.
    Ready {
        revision: ScriptRevision,
        request: WebhookRequest,
    },
    /// Refused before any script ran: the call can never be opened.
    Refused(WebhookFailureCode),
    /// It opened, but the script cannot be given it.
    ScriptFailed(WebhookFailureCode),
}

/// Open `claimed` against the binding the inbox stored for it, with the
/// keyring as it is now. `Err` means the keyring could not be read: nothing
/// is known about the call, so the caller hands the claim back.
///
/// The script's receipt time is the trusted ingress time the inbox stored
/// (and the envelope's authenticated header repeats), never the sender's.
pub fn prepare(
    keys: &RecipientKeyStore,
    claimed: &ClaimedWebhookCall,
) -> Result<Prepared, KeyStoreError> {
    let Some(keyring) = keys.load()? else {
        return Ok(Prepared::Refused(WebhookFailureCode::DecryptFailed));
    };
    let Ok(opened) = keyring.open(&claimed.sealed, &expected_header(claimed)) else {
        return Ok(Prepared::Refused(WebhookFailureCode::DecryptFailed));
    };
    let Ok(revision) = claimed.binding.handler_revision.parse::<ScriptRevision>() else {
        return Ok(Prepared::ScriptFailed(
            WebhookFailureCode::HandlerRevisionUnavailable,
        ));
    };
    Ok(match request_for(opened, claimed.received_at_ms) {
        Some(request) => Prepared::Ready { revision, request },
        None => Prepared::ScriptFailed(WebhookFailureCode::HandlerSetupFailed),
    })
}

/// The clear header the delivery channel asserts for `claimed`.
fn expected_header(claimed: &ClaimedWebhookCall) -> EnvelopeHeader {
    EnvelopeHeader {
        device_id: claimed.id.device_id.clone(),
        hook_id: claimed.binding.hook_id.clone(),
        delivery_id: claimed.id.delivery_id.clone(),
        handler_revision: claimed.binding.handler_revision.clone(),
        device_epoch: claimed.id.device_epoch,
        key_version: claimed.binding.key_version,
        received_at_ms: claimed.received_at_ms,
    }
}

/// The request a script receives, or `None` when the opened call holds
/// something no script can be handed (the reason is not kept: it would
/// describe sender data).
fn request_for(opened: OpenedDelivery, received_at_ms: u64) -> Option<WebhookRequest> {
    let received_at =
        jiff::Timestamp::from_millisecond(i64::try_from(received_at_ms).ok()?).ok()?;
    let signatures = opened
        .signature_headers
        .iter()
        .map(|SignatureHeader { name, value }| SignatureMetadata::new(name, value.as_bytes()))
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    let delivery_id = DeliveryId::new(&opened.header.delivery_id).ok()?;
    WebhookRequest::new(delivery_id, opened.body, received_at, signatures).ok()
}
