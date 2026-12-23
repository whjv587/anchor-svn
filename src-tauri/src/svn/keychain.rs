use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use serde::{Deserialize, Serialize};

const SERVICE_PREFIX: &str = "anchorsvn:realm:";
const ACCOUNT_NAME: &str = "anchorsvn";
const PAYLOAD_PREFIX: &str = "anchorsvn-b64:";
const MAX_SECURITY_STDIN_LINE_LEN: usize = 3800;

#[derive(Debug, Serialize, Deserialize)]
struct KeychainPayload {
    u: String,
    p: String,
}

/// Normalize an SVN network URL into a canonical `scheme://host:port` origin string.
/// Returns `None` for non-network URLs (e.g. `file://`) or invalid URLs.
pub fn normalize_url_origin(raw_url: &str) -> Option<String> {
    let trimmed = raw_url
        .trim()
        .trim_matches(|c: char| matches!(c, '\'' | '"' | '<' | '>' | ',' | '.' | ';' | ')' | ']'));
    let scheme_idx = trimmed.find("://")?;
    let scheme = trimmed[..scheme_idx].to_ascii_lowercase();
    let default_port: u16 = match scheme.as_str() {
        "https" => 443,
        "http" => 80,
        "svn" => 3690,
        "svn+ssh" => 22,
        _ => return None,
    };

    let after_scheme = &trimmed[scheme_idx + 3..];
    let authority_end = after_scheme
        .find(|c: char| matches!(c, '/' | '?' | '#' | ' ' | '\t' | '\r' | '\n'))
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty() {
        return None;
    }

    // Strip optional userinfo (`user@host`)
    let hostport = match authority.rfind('@') {
        Some(at) => &authority[at + 1..],
        None => authority,
    };
    if hostport.is_empty() {
        return None;
    }

    let (host, port) = if hostport.starts_with('[') {
        let close = hostport.find(']')?;
        let host_part = hostport[..=close].to_ascii_lowercase();
        let rest = &hostport[close + 1..];
        let port = if rest.is_empty() {
            default_port
        } else if let Some(port_str) = rest.strip_prefix(':') {
            port_str.parse::<u16>().ok()?
        } else {
            return None;
        };
        (host_part, port)
    } else if let Some(colon) = hostport.rfind(':') {
        let host_part = hostport[..colon].to_ascii_lowercase();
        let port_str = &hostport[colon + 1..];
        let port = port_str.parse::<u16>().ok()?;
        (host_part, port)
    } else {
        (hostport.to_ascii_lowercase(), default_port)
    };

    if host.is_empty()
        || host
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\'' | '"' | '<' | '>'))
    {
        return None;
    }

    Some(format!("{}://{}:{}", scheme, host, port))
}

/// Extract normalized network origins from free-form text (stderr, realm strings, CLI args).
pub fn extract_origins_from_text(text: &str) -> Vec<String> {
    let lower = text.to_ascii_lowercase();
    let prefixes = ["https://", "http://", "svn+ssh://", "svn://"];
    let mut matches: Vec<(usize, String)> = Vec::new();

    for prefix in prefixes {
        let mut search_from = 0;
        while let Some(rel_idx) = lower[search_from..].find(prefix) {
            let abs_idx = search_from + rel_idx;
            // Avoid matching "svn://" inside "svn+ssh://" (already distinct, but guard anyway)
            if prefix == "svn://"
                && abs_idx >= 4
                && lower[..abs_idx].ends_with("svn+")
            {
                search_from = abs_idx + prefix.len();
                continue;
            }
            let slice = &text[abs_idx..];
            let end = slice
                .find(|c: char| {
                    c.is_whitespace()
                        || matches!(c, '\'' | '"' | '<' | '>' | ')' | ']' | ',' | ';')
                })
                .unwrap_or(slice.len());
            if let Some(origin) = normalize_url_origin(&slice[..end]) {
                matches.push((abs_idx, origin));
            }
            search_from = abs_idx + prefix.len();
        }
    }

    matches.sort_by_key(|(idx, _)| *idx);
    let mut origins = Vec::new();
    for (_, origin) in matches {
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    origins
}

/// Build an ordered, deduplicated list of Keychain scope keys from realm, stderr, and args.
/// Most specific scope (`realm:...`) comes first, followed by normalized `origin:...` fallbacks.
pub fn extract_scopes_from_realm_or_text(
    realm: Option<&str>,
    stderr: &str,
    args: &[String],
) -> Vec<String> {
    let mut scopes: Vec<String> = Vec::new();
    let mut push_unique = |scope: String| {
        if !scopes.contains(&scope) {
            scopes.push(scope);
        }
    };

    if let Some(raw_realm) = realm {
        let trimmed = raw_realm.trim();
        if !trimmed.is_empty() {
            if let Some(origin) = normalize_url_origin(trimmed) {
                push_unique(format!("origin:{}", origin));
            } else {
                push_unique(format!("realm:{}", trimmed));
                for origin in extract_origins_from_text(trimmed) {
                    push_unique(format!("origin:{}", origin));
                }
            }
        }
    }

    for origin in extract_origins_from_text(stderr) {
        push_unique(format!("origin:{}", origin));
    }

    for arg in args {
        for origin in extract_origins_from_text(arg) {
            push_unique(format!("origin:{}", origin));
        }
    }

    scopes
}

pub fn service_name_for_scope(scope: &str) -> String {
    format!("{}{}", SERVICE_PREFIX, URL_SAFE_NO_PAD.encode(scope.as_bytes()))
}

pub fn encode_payload(username: &str, password: &str) -> String {
    let json = serde_json::to_string(&KeychainPayload {
        u: username.to_string(),
        p: password.to_string(),
    })
    .unwrap_or_default();
    format!("{}{}", PAYLOAD_PREFIX, STANDARD.encode(json.as_bytes()))
}

pub fn decode_payload(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    let b64 = trimmed.strip_prefix(PAYLOAD_PREFIX)?;
    let bytes = STANDARD.decode(b64).ok()?;
    let parsed: KeychainPayload = serde_json::from_slice(&bytes).ok()?;
    if parsed.u.is_empty() || parsed.p.is_empty() {
        return None;
    }
    Some((parsed.u, parsed.p))
}

fn sanitize_label(scope: &str) -> String {
    let clean: String = scope
        .chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .filter(|c| !matches!(c, '"' | '\\' | '\'' | '`'))
        .take(100)
        .collect();
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        "AnchorSVN".to_string()
    } else {
        format!("AnchorSVN ({})", trimmed)
    }
}

/// Build a single `/usr/bin/security -i` stdin command line so passwords never appear in argv (`ps`).
pub fn build_security_add_stdin_line(service: &str, scope: &str, payload: &str) -> Option<String> {
    if service.is_empty()
        || payload.is_empty()
        || service
            .chars()
            .any(|c| !c.is_ascii_graphic() || matches!(c, '"' | '\'' | '\\'))
        || payload
            .chars()
            .any(|c| !c.is_ascii_graphic() || matches!(c, '"' | '\'' | '\\'))
    {
        return None;
    }
    let label = sanitize_label(scope);
    let line = format!(
        "add-generic-password -U -s {} -a {} -l \"{}\" -T /usr/bin/security -w {}\n",
        service, ACCOUNT_NAME, label, payload
    );
    if line.len() >= MAX_SECURITY_STDIN_LINE_LEN {
        return None;
    }
    Some(line)
}

#[cfg(target_os = "macos")]
pub async fn load_first_credential(scopes: &[String]) -> Option<(String, String, String)> {
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::process::Command;

    for scope in scopes {
        let svc = service_name_for_scope(scope);
        let output = tokio::time::timeout(
            Duration::from_secs(5),
            Command::new("/usr/bin/security")
                .args(["find-generic-password", "-s", &svc, "-a", ACCOUNT_NAME, "-w"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .output(),
        )
        .await;

        if let Ok(Ok(out)) = output {
            if out.status.success() {
                let raw = String::from_utf8_lossy(&out.stdout);
                if let Some((user, pass)) = decode_payload(&raw) {
                    return Some((scope.clone(), user, pass));
                }
            }
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
pub async fn load_first_credential(_scopes: &[String]) -> Option<(String, String, String)> {
    None
}

#[cfg(target_os = "macos")]
pub async fn save_credentials(scopes: &[String], username: &str, password: &str) {
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::AsyncWriteExt;
    use tokio::process::Command;

    if scopes.is_empty() || username.trim().is_empty() || password.is_empty() {
        return;
    }

    let payload = encode_payload(username.trim(), password);
    let mut script = String::new();
    for scope in scopes {
        let svc = service_name_for_scope(scope);
        if let Some(line) = build_security_add_stdin_line(&svc, scope, &payload) {
            script.push_str(&line);
        }
    }
    if script.is_empty() {
        return;
    }

    let Ok(mut child) = Command::new("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(script.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    if tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
}

#[cfg(not(target_os = "macos"))]
pub async fn save_credentials(_scopes: &[String], _username: &str, _password: &str) {}

#[cfg(target_os = "macos")]
pub async fn delete_credentials(scopes: &[String]) {
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::process::Command;

    for scope in scopes {
        let svc = service_name_for_scope(scope);
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            Command::new("/usr/bin/security")
                .args(["delete-generic-password", "-s", &svc, "-a", ACCOUNT_NAME])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .output(),
        )
        .await;
    }
}

#[cfg(not(target_os = "macos"))]
pub async fn delete_credentials(_scopes: &[String]) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_urls_and_default_ports() {
        assert_eq!(
            normalize_url_origin("https://SVN.Example.COM/repos/proj/trunk"),
            Some("https://svn.example.com:443".to_string())
        );
        assert_eq!(
            normalize_url_origin("https://svn.example.com:443/repos"),
            Some("https://svn.example.com:443".to_string())
        );
        assert_eq!(
            normalize_url_origin("https://alice@svn.example.com:8443/svn/app"),
            Some("https://svn.example.com:8443".to_string())
        );
        assert_eq!(
            normalize_url_origin("http://svn.local/repo"),
            Some("http://svn.local:80".to_string())
        );
        assert_eq!(
            normalize_url_origin("svn://10.0.0.5/repo"),
            Some("svn://10.0.0.5:3690".to_string())
        );
        assert_eq!(
            normalize_url_origin("svn+ssh://git@svn.corp.internal/repo"),
            Some("svn+ssh://svn.corp.internal:22".to_string())
        );
        assert_eq!(
            normalize_url_origin("http://[::1]:8080/svn"),
            Some("http://[::1]:8080".to_string())
        );
        assert_eq!(normalize_url_origin("file:///tmp/local-repo"), None);
        assert_eq!(normalize_url_origin("/Users/me/wc"), None);
    }

    #[test]
    fn extracts_scopes_in_priority_order() {
        let scopes = extract_scopes_from_realm_or_text(
            Some("<https://svn.example.com:443> Corporate Repo"),
            "svn: E170013: Unable to connect to a repository at URL 'https://svn.example.com/svn/app'",
            &["log".into(), "/Users/me/wc".into()],
        );
        assert_eq!(
            scopes,
            vec![
                "realm:<https://svn.example.com:443> Corporate Repo".to_string(),
                "origin:https://svn.example.com:443".to_string(),
            ]
        );
    }

    #[test]
    fn extracts_scope_from_stderr_url_without_realm() {
        let scopes = extract_scopes_from_realm_or_text(
            None,
            "svn: E170013: Unable to connect to a repository at URL 'https://SVN.Company.com/proj/branches/dev'\nsvn: E215004: No more credentials",
            &["log".into(), "/Users/me/wc".into()],
        );
        assert_eq!(
            scopes,
            vec!["origin:https://svn.company.com:443".to_string()]
        );
    }

    #[test]
    fn extracts_scope_from_args_for_direct_checkout() {
        let scopes = extract_scopes_from_realm_or_text(
            None,
            "",
            &[
                "checkout".into(),
                "svn://192.168.1.50/team/trunk".into(),
                "/Users/me/trunk".into(),
            ],
        );
        assert_eq!(
            scopes,
            vec!["origin:svn://192.168.1.50:3690".to_string()]
        );
    }

    #[test]
    fn encodes_and_decodes_complex_credentials_roundtrip() {
        let user = "alice@corp.com";
        let pass = "p@ss \"word\" 'with' \n newlines & 中文 🚀";
        let encoded = encode_payload(user, pass);
        assert!(encoded.starts_with(PAYLOAD_PREFIX));
        assert!(encoded.chars().all(|c| c.is_ascii_graphic()));
        let decoded = decode_payload(&encoded);
        assert_eq!(decoded, Some((user.to_string(), pass.to_string())));
    }

    #[test]
    fn builds_safe_security_stdin_line_and_rejects_oversized() {
        let svc = service_name_for_scope("origin:https://svn.example.com:443");
        let payload = encode_payload("alice", "s3cr3t!");
        let line = build_security_add_stdin_line(&svc, "origin:https://svn.example.com:443", &payload)
            .expect("valid line");
        assert!(line.starts_with("add-generic-password -U -s anchorsvn:realm:"));
        assert!(line.contains("-T /usr/bin/security -w anchorsvn-b64:"));
        assert!(line.ends_with('\n'));
        assert!(!line.contains("s3cr3t!"));

        let huge_payload = format!("{}{}", PAYLOAD_PREFIX, "A".repeat(4000));
        assert!(build_security_add_stdin_line(&svc, "origin:https://svn.example.com:443", &huge_payload).is_none());
    }
}
