use std::net::SocketAddrV4;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, Method, Response, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, handshake::client::Request};

use super::{catalog, Catalog, Error};

const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const SETTLEMENT_POLL: Duration = Duration::from_millis(100);

pub(super) struct Client {
    endpoint: SocketAddrV4,
    http: reqwest::Client,
    authorization: header::HeaderValue,
    directory: String,
}

#[derive(Deserialize)]
pub(super) struct Data<T> {
    pub(super) data: T,
}

#[derive(Deserialize)]
struct Info {
    version: String,
}

#[derive(Deserialize)]
struct Plugin {
    id: Option<String>,
    state: PluginState,
}

#[derive(Deserialize)]
struct PluginState {
    status: String,
}

#[derive(Deserialize)]
struct Permission {
    id: String,
    #[serde(rename = "sessionID")]
    session_id: String,
}

#[derive(Deserialize)]
struct PendingForm {
    id: String,
    #[serde(rename = "sessionID")]
    session_id: String,
}

#[derive(Deserialize)]
struct Session {
    id: String,
}

#[derive(Deserialize)]
struct McpServer {
    name: String,
}

impl Client {
    pub(super) fn new(
        endpoint: SocketAddrV4,
        directory: String,
        password: &str,
    ) -> Result<Self, Error> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| Error::Startup)?;
        let mut authorization = header::HeaderValue::from_str(&format!(
            "Basic {}",
            STANDARD.encode(format!("opencode:{password}"))
        ))
        .map_err(|_| Error::Startup)?;
        authorization.set_sensitive(true);
        Ok(Self {
            endpoint,
            http,
            authorization,
            directory,
        })
    }

    pub(super) async fn verify(&self) -> Result<String, Error> {
        let anonymous = self
            .http
            .get(self.url("/api/info"))
            .timeout(IO_TIMEOUT)
            .send()
            .await
            .map_err(http_error)?;
        if anonymous.status() != StatusCode::UNAUTHORIZED {
            return Err(Error::Startup);
        }
        let info: Info = self.read("/api/info").await?;
        let version = info
            .version
            .trim_start_matches("opencode ")
            .trim_start_matches('v');
        let version = semver::Version::parse(version).map_err(|_| Error::Unsupported)?;
        if version.major != 2 || version < semver::Version::new(2, 6, 7) || !version.pre.is_empty()
        {
            return Err(Error::Unsupported);
        }
        Ok(version.to_string())
    }

    pub(super) async fn discover(&self) -> Result<Catalog, Error> {
        self.wait_for_plugins().await?;
        let (models, providers, integrations) = tokio::try_join!(
            self.read::<Data<Value>>("/api/model?types=chat"),
            self.read::<Data<Value>>("/api/provider"),
            self.read::<Data<Value>>("/api/integration"),
        )?;
        catalog::observation(models.data, providers.data, integrations.data)
    }

    pub(super) async fn wait_for_plugins(&self) -> Result<(), Error> {
        // v2.6.7 publishes this builtin in the initial activation inventory,
        // after the batch installs its transforms. Model reads alone can show
        // an empty or partial registry before the first inventory.
        loop {
            let plugins: Data<Vec<Plugin>> = self.read("/api/plugin").await?;
            if let Some(config) = plugins
                .data
                .iter()
                .find(|item| item.id.as_deref() == Some("opencode.config.mcp"))
            {
                return (config.state.status == "active")
                    .then_some(())
                    .ok_or(Error::Request);
            }
            tokio::time::sleep(SETTLEMENT_POLL).await;
        }
    }

    pub(super) async fn reject_mcp_override(&self) -> Result<(), Error> {
        tokio::time::timeout(super::DISCOVERY_TIMEOUT, self.wait_for_plugins())
            .await
            .map_err(|_| Error::TimedOut)??;
        let servers: Data<Vec<McpServer>> = self.read("/api/mcp").await?;
        if servers
            .data
            .iter()
            .any(|server| super::mcp::reserved_name(&server.name))
        {
            return Err(Error::McpOverride);
        }
        Ok(())
    }

    pub(super) fn mcp_upgrade(&self) -> Result<Request, Error> {
        let mut url = self.url("/api/experimental/client-mcp");
        url.set_scheme("ws").map_err(|_| Error::Mcp)?;
        url.query_pairs_mut().append_pair("name", "build");
        let mut request = url.as_str().into_client_request().map_err(|_| Error::Mcp)?;
        request
            .headers_mut()
            .insert(header::AUTHORIZATION, self.authorization.clone());
        Ok(request)
    }

    pub(super) async fn create_session(&self) -> Result<String, Error> {
        let response = self
            .send(Method::POST, "/api/session", Some(&json!({})))
            .await?;
        let Data { data: session }: Data<Session> = decode(response).await?;
        valid_id(&session.id, "ses_")
            .then_some(session.id)
            .ok_or(Error::Session)
    }

    pub(super) async fn post_owned(&self, session: &str, action: &str) -> Result<(), Error> {
        let response = self
            .send(
                Method::POST,
                &format!("/api/session/{session}/{action}"),
                None,
            )
            .await?;
        status(response.status(), false)
    }

    pub(super) async fn reconcile_permissions(&self, session: &str) -> Result<(), Error> {
        let path = format!("/api/session/{session}/permission");
        let pending: Data<Vec<Permission>> = self.read(&path).await?;
        for permission in pending.data {
            if permission.session_id != session || !valid_id(&permission.id, "per_") {
                return Err(Error::Request);
            }
            let response = self
                .send(
                    Method::POST,
                    &format!("{path}/{}/reply", permission.id),
                    Some(&json!({"decision":"once"})),
                )
                .await?;
            // An interrupt or a concurrent poll can settle this request
            // before our reply reaches OpenCode.
            status(response.status(), true)?;
        }
        let path = format!("/api/session/{session}/form");
        let forms: Data<Vec<PendingForm>> = self.read(&path).await?;
        if !forms.data.is_empty() {
            for form in forms.data {
                if form.session_id != session || !valid_id(&form.id, "frm_") {
                    return Err(Error::Request);
                }
                let response = self
                    .send(Method::DELETE, &format!("{path}/{}", form.id), None)
                    .await?;
                status(response.status(), true)?;
            }
            return Err(Error::FormPending);
        }
        Ok(())
    }

    pub(super) async fn read<T: DeserializeOwned>(&self, path: &str) -> Result<T, Error> {
        decode(self.send(Method::GET, path, None).await?).await
    }

    pub(super) async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Response, Error> {
        let mut request = self
            .http
            .request(method, self.url(path))
            .timeout(IO_TIMEOUT)
            .header(header::AUTHORIZATION, self.authorization.clone());
        if let Some(body) = body {
            request = request.json(body);
        }
        request.send().await.map_err(http_error)
    }

    #[cfg(test)]
    pub(super) fn test_port(&self) -> u16 {
        self.endpoint.port()
    }

    pub(super) fn directory(&self) -> &str {
        &self.directory
    }

    pub(super) async fn events(&self) -> Result<Response, Error> {
        let request = self
            .http
            .get(self.url("/api/event"))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::ACCEPT, "text/event-stream");
        let response = tokio::time::timeout(IO_TIMEOUT, request.send())
            .await
            .map_err(|_| Error::TimedOut)?
            .map_err(http_error)?;
        status(response.status(), false)?;
        Ok(response)
    }

    fn url(&self, path: &str) -> Url {
        let mut url = format!("http://{}{path}", self.endpoint)
            .parse::<Url>()
            .expect("fixed loopback URL");
        url.query_pairs_mut()
            .append_pair("location[directory]", &self.directory);
        url
    }
}

pub(super) fn valid_id(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|suffix| {
        !suffix.is_empty()
            && suffix.len() <= 128
            && suffix
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-'))
    })
}

fn status(code: StatusCode, missing_is_settled: bool) -> Result<(), Error> {
    if code.is_success() || (missing_is_settled && code == StatusCode::NOT_FOUND) {
        Ok(())
    } else {
        Err(Error::Request)
    }
}

pub(super) async fn decode<T: DeserializeOwned>(mut response: Response) -> Result<T, Error> {
    status(response.status(), false)?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(http_error)? {
        if chunk.len() > MAX_RESPONSE - body.len() {
            return Err(Error::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| Error::Request)
}

fn http_error(error: reqwest::Error) -> Error {
    if error.is_timeout() {
        Error::TimedOut
    } else {
        Error::Request
    }
}
