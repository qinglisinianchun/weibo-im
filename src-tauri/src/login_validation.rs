//! Read-only authentication probe: the contacts API the application uses decides whether Weibo
//! accepts the credential, and the weibo.com page configuration names the account it belongs to.
//! No cache/session file is consulted, no redirect is followed, and response bodies are never logged.
use crate::login_flow::{Validation, Validator};
use std::time::Duration;

const CONTACTS_URL: &str = "https://api.weibo.com/webim/2/direct_messages/contacts.json?special_source=3&add_virtual_user=3,4&is_include_group=0&need_back=0,0&is_include_folder=1&count=1&source=209678993";
/// The signed-in home page embeds `window.$CONFIG`, whose `user` is the session's own account.
/// The contacts API never reports the caller's UID.
const IDENTITY_URL: &str = "https://weibo.com/";
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

pub struct UpstreamValidator {
    client: reqwest::Client,
    contacts_url: String,
    identity_url: String,
}

/// What the contacts API says about a credential, before the account behind it is known.
#[derive(Debug, PartialEq, Eq)]
enum Access {
    Granted,
    Rejected,
    Unavailable,
}

impl UpstreamValidator {
    pub fn new() -> Result<Self, String> {
        Self::with(CONTACTS_URL, IDENTITY_URL, Duration::from_secs(8))
    }

    fn with(contacts_url: &str, identity_url: &str, timeout: Duration) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
            .build()
            .map_err(|_| "validation_setup_failed".to_string())?;
        Ok(Self {
            client,
            contacts_url: contacts_url.into(),
            identity_url: identity_url.into(),
        })
    }

    /// `None` means the request or its body could not be completed.
    async fn fetch(&self, url: &str, header: &str, referer: &str) -> Option<(u16, Vec<u8>)> {
        let mut response = self
            .client
            .get(url)
            .header(reqwest::header::COOKIE, header)
            .header(reqwest::header::REFERER, referer)
            .header(reqwest::header::CACHE_CONTROL, "no-cache")
            .send()
            .await
            .ok()?;
        let status = response.status().as_u16();
        let mut body = Vec::new();
        if status == 200 {
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) if body.len() + chunk.len() <= MAX_RESPONSE_BYTES => {
                        body.extend_from_slice(&chunk)
                    }
                    Ok(None) => break,
                    _ => return None,
                }
            }
        }
        Some((status, body))
    }
}

impl Validator for UpstreamValidator {
    async fn validate(&self, header: &str) -> Validation {
        let Some((status, body)) = self
            .fetch(&self.contacts_url, header, "https://api.weibo.com/chat")
            .await
        else {
            return Validation::Unavailable;
        };
        match classify(status, serde_json::from_slice(&body).ok()) {
            Access::Granted => {}
            Access::Rejected => return Validation::Rejected,
            Access::Unavailable => return Validation::Unavailable,
        }
        match self
            .fetch(&self.identity_url, header, "https://weibo.com/")
            .await
        {
            Some((200, body)) => match parse_uid(&String::from_utf8_lossy(&body)) {
                Some(uid) => Validation::Valid(uid),
                None => Validation::Unavailable,
            },
            // weibo.com sends a credential it does not accept to its sign-in flow.
            Some((status, _)) if (300..400).contains(&status) => Validation::Rejected,
            _ => Validation::Unavailable,
        }
    }
}

/// HTTP 403 is not treated as an authentication verdict: Weibo also uses it for rate limiting and
/// risk control, and an expired credential is reported as HTTP 200 with `error_code` 21301.
fn classify(status: u16, payload: Option<serde_json::Value>) -> Access {
    if status == 401 || (300..400).contains(&status) {
        return Access::Rejected;
    }
    if status != 200 {
        return Access::Unavailable;
    }
    let Some(serde_json::Value::Object(record)) = payload else {
        return Access::Unavailable;
    };
    if record.contains_key("error_code")
        || record.contains_key("error")
        || record.get("errno").is_some_and(|v| v != 0)
        || record
            .get("result")
            .is_some_and(|v| v == false || v == "false")
    {
        return Access::Rejected;
    }
    if record.get("contacts").is_some_and(|value| value.is_array()) {
        Access::Granted
    } else {
        Access::Unavailable
    }
}

/// Reads `user.idstr` from the `window.$CONFIG = {...}` literal of the home page.
fn parse_uid(html: &str) -> Option<String> {
    html.match_indices("$CONFIG").find_map(|(start, _)| {
        let object = start + html[start..].find('{')?;
        let config: serde_json::Value = serde_json::Deserializer::from_str(&html[object..])
            .into_iter()
            .next()?
            .ok()?;
        let uid = config.get("user")?.get("idstr")?.as_str()?;
        (!uid.is_empty() && uid.len() <= 20 && uid.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| uid.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    const HOME: &str = r#"<script>try{window.$CONFIG = {"serverTime":1,"user":{"id":5551234,"idstr":"5551234","screen_name":"x"}};}catch(e){}</script>"#;

    #[test]
    fn requires_positive_contacts_shape_and_rejects_business_errors_first() {
        assert_eq!(
            classify(200, Some(json!({"contacts": []}))),
            Access::Granted
        );
        for code in ["21301", "21315", "21327", "21332", "OTHER"] {
            assert_eq!(
                classify(200, Some(json!({"contacts": [], "error_code": code}))),
                Access::Rejected
            );
        }
        for payload in [
            json!({}),
            json!({"ok":true}),
            json!({"contacts":null}),
            json!([]),
        ] {
            assert_eq!(classify(200, Some(payload)), Access::Unavailable);
        }
        for payload in [
            json!({"contacts":[], "errno":1}),
            json!({"contacts":[], "result":false}),
        ] {
            assert_eq!(classify(200, Some(payload)), Access::Rejected);
        }
        assert_eq!(classify(401, None), Access::Rejected);
        assert_eq!(classify(302, None), Access::Rejected);
        assert_eq!(classify(403, None), Access::Unavailable);
        assert_eq!(classify(503, None), Access::Unavailable);
    }

    #[test]
    fn the_account_uid_comes_from_the_home_page_configuration_only() {
        assert_eq!(parse_uid(HOME), Some("5551234".into()));
        let guarded = format!("<script>window.$CONFIG = window.$CONFIG || {{}};</script>{HOME}");
        assert_eq!(parse_uid(&guarded), Some("5551234".into()));
        for page in [
            "<html>Sign in</html>",
            r#"window.$CONFIG = {"user":{"idstr":""}}"#,
            r#"window.$CONFIG = {"user":{"idstr":"12a4"}}"#,
            r#"window.$CONFIG = {"uid":"5551234"}"#,
            "window.$CONFIG = {broken",
        ] {
            assert_eq!(parse_uid(page), None, "{page}");
        }
    }

    // Real HTTP requests exercise status, body parsing, credential transport and redirect policy.
    fn server(
        status: &str,
        body: &str,
        extra: &str,
        delay: Duration,
    ) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/", listener.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}",
            body.len()
        );
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                let count = stream.read(&mut buffer).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..count]);
            }
            thread::sleep(delay);
            let _ = stream.write_all(response.as_bytes());
            String::from_utf8(request).unwrap()
        });
        (address, handle)
    }

    fn validator(contacts: &str, identity: &str, timeout: Duration) -> UpstreamValidator {
        UpstreamValidator::with(contacts, identity, timeout).unwrap()
    }

    #[tokio::test]
    async fn http_probe_never_confuses_html_or_expired_credentials_with_success() {
        for (status, body, expected) in [
            ("200 OK", "{\"error_code\":21327}", Validation::Rejected),
            ("401 Unauthorized", "", Validation::Rejected),
            ("403 Forbidden", "", Validation::Unavailable),
            ("200 OK", "<html>Sign in</html>", Validation::Unavailable),
            ("503 Unavailable", "", Validation::Unavailable),
        ] {
            let (url, handle) = server(status, body, "", Duration::ZERO);
            let probe = validator(&url, "http://127.0.0.1:9/", Duration::from_secs(2));
            assert_eq!(probe.validate("SUB=synthetic").await, expected);
            let request = handle.join().unwrap().to_lowercase();
            assert!(request.contains("cookie: sub=synthetic\r\n"));
            assert!(request.starts_with("get / http/1.1"));
        }
    }

    #[tokio::test]
    async fn an_accepted_credential_is_valid_only_with_the_account_it_names() {
        for (status, body, extra, expected) in [
            ("200 OK", HOME, "", Validation::Valid("5551234".into())),
            ("200 OK", "<html></html>", "", Validation::Unavailable),
            (
                "302 Found",
                "",
                "Location: https://weibo.com/login.php\r\n",
                Validation::Rejected,
            ),
        ] {
            let (contacts, contacts_handle) =
                server("200 OK", "{\"contacts\":[]}", "", Duration::ZERO);
            let (identity, identity_handle) = server(status, body, extra, Duration::ZERO);
            let probe = validator(&contacts, &identity, Duration::from_secs(2));
            assert_eq!(probe.validate("SUB=synthetic").await, expected);
            contacts_handle.join().unwrap();
            let request = identity_handle.join().unwrap().to_lowercase();
            assert!(request.contains("cookie: sub=synthetic\r\n"));
        }
    }

    #[tokio::test]
    async fn redirects_never_receive_credentials_and_timeout_is_retryable() {
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let extra = format!("Location: http://{}/\r\n", target.local_addr().unwrap());
        let (url, handle) = server("302 Found", "", &extra, Duration::ZERO);
        let probe = validator(&url, "http://127.0.0.1:9/", Duration::from_millis(100));
        assert_eq!(probe.validate("SUB=synthetic").await, Validation::Rejected);
        handle.join().unwrap();
        assert_eq!(
            target.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        let (url, handle) = server(
            "200 OK",
            "{\"contacts\":[]}",
            "",
            Duration::from_millis(200),
        );
        let probe = validator(&url, "http://127.0.0.1:9/", Duration::from_millis(100));
        assert_eq!(
            probe.validate("SUB=synthetic").await,
            Validation::Unavailable
        );
        handle.join().unwrap();
    }
}
