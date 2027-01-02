use super::*;
use crate::http::connections::tailscale::{directory, Offer};

pub(super) fn manual(root: &Path) -> (Connections, Offer) {
    let mut state = Connections::initialize(root, |_| None).unwrap();
    let offer = Offer {
        origin: "https://desk.tail1234.ts.net:9443".into(),
        bind: "100.81.80.46:9443".parse().unwrap(),
    };
    let profile = Profile {
        id: uuid::Uuid::new_v4().to_string(),
        label: "Tailnet".into(),
        bind: offer.bind,
        tls_cert: root.join("manual.pem"),
        tls_key: root.join("manual.key"),
        ca: Some(root.join("private-ca.pem")),
    };
    std::fs::write(&profile.tls_cert, "manual certificate").unwrap();
    std::fs::write(&profile.tls_key, "manual key").unwrap();
    state.direct.push(Direct {
        id: uuid::Uuid::new_v4().to_string(),
        enabled: true,
        named: true,
        imported: false,
        direct_termination: true,
        ca: profile.ca.clone(),
        settings: HttpSettings {
            bind: profile.bind,
            origin: offer.origin.clone(),
            tls_cert: profile.tls_cert.clone(),
            tls_key: profile.tls_key.clone(),
            allowed_origins: Some(vec!["https://app.example".into()]),
        },
    });
    state.profiles.push(profile);
    state.commit(root).unwrap();
    (Connections::load(root).unwrap(), offer)
}

fn issued(root: &Path, offer: &Offer) -> Profile {
    let id = uuid::Uuid::new_v4().to_string();
    let path = directory(root, offer, &id).join("current");
    Profile {
        id,
        label: "Tailscale".into(),
        bind: offer.bind,
        tls_cert: path.join("cert.pem"),
        tls_key: path.join("key.pem"),
        ca: None,
    }
}

fn assert_original_files(profile: &Profile) {
    let read = |path: &Path| std::fs::read_to_string(path).unwrap();
    assert_eq!(read(&profile.tls_cert), "manual certificate");
    assert_eq!(read(&profile.tls_key), "manual key");
}

#[test]
fn switch_to_renewal_preserves_the_route_profile_and_original_files() {
    let tmp = crate::test_support::private_tempdir();
    let root = tmp.path();
    let (mut state, offer) = manual(root);
    let route = state.direct[0].clone();
    let profile = state.profiles[0].clone();
    let target = target(root, &state, &offer).unwrap();
    assert_eq!(target.renew_id(&state), Some(route.id.as_str()));
    assert_eq!(snapshot(root, &state)["addresses"][0]["managed"], false);
    target.install(&mut state, issued(root, &offer));
    state.commit(root).unwrap();
    let fresh = Connections::load(root).unwrap();
    assert_eq!(fresh.revision, state.revision + 1);
    assert_eq!(fresh.direct.len(), 1);
    assert_eq!(fresh.profiles.len(), 1);
    assert_eq!(fresh.profiles[0].id, profile.id);
    assert_eq!(fresh.profiles[0].label, profile.label);
    assert!(fresh.profiles[0].matches(&fresh.direct[0]));
    assert_eq!(fresh.direct[0].id, route.id);
    assert_eq!(
        fresh.direct[0].settings.allowed_origins,
        route.settings.allowed_origins
    );
    assert_eq!(snapshot(root, &fresh)["addresses"][0]["managed"], true);
    assert!(super::target(root, &fresh, &offer).is_none());
    assert!(current(root, state.revision).is_err());
    assert_original_files(&profile);
}

#[test]
fn renewal_requires_the_enabled_direct_route_and_exact_local_identity() {
    let tmp = crate::test_support::private_tempdir();
    let root = tmp.path();
    let (state, offer) = manual(root);
    for change in [
        |d: &mut Direct| d.enabled = false,
        |d: &mut Direct| d.imported = true,
        |d: &mut Direct| d.direct_termination = false,
        |d: &mut Direct| d.settings.bind = "0.0.0.0:9443".parse().unwrap(),
        |d: &mut Direct| d.settings.origin = "https://desk.tail1234.ts.net".into(),
    ] {
        let mut changed = state.clone();
        change(&mut changed.direct[0]);
        assert!(target(root, &changed, &offer).is_none());
    }
}

#[tokio::test]
async fn cannot_issue_by_omitting_or_substituting_the_saved_id_or_consent() {
    let tmp = crate::test_support::private_tempdir();
    let root = tmp.path();
    let (state, offer) = manual(root);
    let mut request = json!({"action":"tailscale", "origin":offer.origin, "bind":offer.bind,
        "revision":state.revision, "accept_public_name":true});
    let send = |req| {
        provision(
            root.into(),
            crate::execution::session::Opening::testing(),
            req,
        )
    };
    assert_eq!(send(request.clone()).await.unwrap()["reason"], "changed");
    request["renew_id"] = json!(state.profiles[0].id);
    assert_eq!(send(request.clone()).await.unwrap()["reason"], "changed");
    request["renew_id"] = json!(state.direct[0].id);
    request["accept_public_name"] = json!(false);
    assert!(send(request).await.is_err());
    assert!(Connections::load(root).unwrap() == state);
}
