use std::net::IpAddr;

use axum::{
    extract::Request,
    http::HeaderMap,
    middleware::{self, Next},
    response::Response,
    Router,
};

use super::PeerAddress;

pub(in crate::http) fn with_connector_sources(router: Router) -> Router {
    router.layer(middleware::from_fn(set_connector_source))
}

async fn set_connector_source(mut request: Request, next: Next) -> Response {
    let source = request
        .extensions()
        .get::<PeerAddress>()
        .and_then(|peer| connector_source(peer.0, request.headers()));
    if let Some(source) = source {
        request.extensions_mut().insert(PeerAddress(source));
    }
    next.run(request).await
}

fn connector_source(peer: IpAddr, headers: &HeaderMap) -> Option<IpAddr> {
    if !peer.to_canonical().is_loopback() {
        return None;
    }
    let mut sources = headers.get_all("cf-connecting-ip").iter();
    let source = sources.next()?.to_str().ok()?.parse().ok()?;
    sources.next().is_none().then_some(source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarded_identity_requires_one_address_and_a_loopback_peer() {
        let loopback = "127.0.0.1".parse().unwrap();
        let public = "192.0.2.10".parse().unwrap();
        let mut headers = HeaderMap::new();
        assert_eq!(connector_source(loopback, &headers), None);
        headers.insert(
            "cf-connecting-ip",
            "2001:db8::8, 192.0.2.1".parse().unwrap(),
        );
        assert_eq!(connector_source(loopback, &headers), None);
        headers.insert("cf-connecting-ip", "2001:db8::8".parse().unwrap());
        assert_eq!(connector_source(public, &headers), None);
        assert_eq!(
            connector_source(loopback, &headers),
            Some("2001:db8::8".parse().unwrap())
        );
        headers.append("cf-connecting-ip", "192.0.2.1".parse().unwrap());
        assert_eq!(connector_source(loopback, &headers), None);
    }
}
