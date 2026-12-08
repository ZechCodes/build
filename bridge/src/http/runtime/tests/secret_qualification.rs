use super::*;
use crate::http::listener::OutputAuthority;
use serde_json::Value;

pub(crate) struct HttpQualification {
    router: Router,
    session: String,
}

impl HttpQualification {
    pub(crate) async fn open(handler: FrameHandler, device: &str) -> (Self, Value) {
        let mut verified = authority();
        verified.identity.device_id = device.into();
        let router = router_with(
            ExecutionService::new(handler),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(verified),
            }),
        );
        let response = router
            .clone()
            .oneshot(open_request(Body::from(
                r#"{"api_range":">=3.24.0 <4.0.0"}"#,
            )))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = decode(response).await;
        let session = body["session_id"].as_str().unwrap().to_owned();
        (Self { router, session }, body["greeting"].clone())
    }

    pub(crate) async fn call(&self, method: &str, mut params: Value) -> Value {
        let path = match method {
            "secrets.inventory" => "/v1/secrets/inventory-queries".into(),
            "secrets.list" => "/v1/secret-queries".into(),
            "secrets.edit" => secret_path(&mut params, "edits"),
            "secrets.audit" => secret_path(&mut params, "audit-queries"),
            "secrets.revoke" => secret_path(&mut params, "revocations"),
            _ => panic!("unexpected qualification method {method}"),
        };
        let mut request = Request::post(path)
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header(CONTENT_TYPE, "application/json")
            .header("X-Build-Session", &self.session)
            .header("X-Build-Request-Id", uuid::Uuid::new_v4().to_string())
            .body(Body::from(params.to_string()))
            .unwrap();
        request.extensions_mut().insert(OutputAuthority::default());
        decode(self.router.clone().oneshot(request).await.unwrap()).await
    }
}

fn secret_path(params: &mut Value, suffix: &str) -> String {
    let id = params.as_object_mut().unwrap().remove("secret_id").unwrap();
    format!("/v1/secrets/{}/{suffix}", id.as_str().unwrap())
}

async fn decode(response: Response) -> Value {
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}
