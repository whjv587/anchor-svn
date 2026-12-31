use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedLogin {
    pub scope: String,
    pub username: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DiskSecret {
    u: String,
    p: String,
}

fn store_dir() -> &'static Mutex<Option<PathBuf>> {
    static DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    DIR.get_or_init(|| Mutex::new(None))
}

fn memory() -> &'static Mutex<HashMap<String, (String, String)>> {
    static MEM: OnceLock<Mutex<HashMap<String, (String, String)>>> = OnceLock::new();
    MEM.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn set_store_dir(dir: PathBuf) {
    let _ = std::fs::create_dir_all(&dir);
    *store_dir().lock().unwrap_or_else(|e| e.into_inner()) = Some(dir);
}

fn current_store_dir() -> Option<PathBuf> {
    store_dir().lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn login_label(scope: &str) -> String {
    scope
        .strip_prefix("origin:")
        .or_else(|| scope.strip_prefix("realm:"))
        .unwrap_or(scope)
        .to_string()
}

fn remember(scope: &str, username: &str, password: &str) {
    memory()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(scope.to_string(), (username.to_string(), password.to_string()));
}

fn forget_memory(scopes: &[String]) {
    let mut mem = memory().lock().unwrap_or_else(|e| e.into_inner());
    for scope in scopes {
        mem.remove(scope);
    }
}

#[cfg(not(target_os = "macos"))]
fn secrets_path() -> Option<PathBuf> {
    current_store_dir().map(|dir| dir.join("saved-logins.json"))
}

#[cfg(not(target_os = "macos"))]
fn read_disk_secrets() -> HashMap<String, DiskSecret> {
    let Some(path) = secrets_path() else {
        return HashMap::new();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

#[cfg(not(target_os = "macos"))]
fn write_disk_secrets(secrets: &HashMap<String, DiskSecret>) {
    let Some(path) = secrets_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(secrets) {
        let _ = std::fs::write(&path, text);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }
}

#[cfg(target_os = "macos")]
fn index_path() -> Option<PathBuf> {
    current_store_dir().map(|dir| dir.join("saved-logins.json"))
}

#[cfg(target_os = "macos")]
fn read_index() -> Vec<SavedLogin> {
    let Some(path) = index_path() else {
        return Vec::new();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn write_index(entries: &[SavedLogin]) {
    let Some(path) = index_path() else {
        return;
    };
    if let Ok(text) = serde_json::to_string_pretty(entries) {
        let _ = std::fs::write(path, text);
    }
}

#[cfg(target_os = "macos")]
fn remember_index(scopes: &[String], username: &str) {
    let mut entries = read_index();
    for scope in scopes {
        entries.retain(|item| item.scope != *scope);
        entries.push(SavedLogin {
            scope: scope.clone(),
            username: username.to_string(),
            label: login_label(scope),
        });
    }
    write_index(&entries);
}

pub async fn load_first_credential(scopes: &[String]) -> Option<(String, String, String)> {
    {
        let mem = memory().lock().unwrap_or_else(|e| e.into_inner());
        for scope in scopes {
            if let Some((user, pass)) = mem.get(scope) {
                return Some((scope.clone(), user.clone(), pass.clone()));
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(found) = load_macos_credential(scopes).await {
            remember(&found.0, &found.1, &found.2);
            remember_index(&[found.0.clone()], &found.1);
            return Some(found);
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let secrets = read_disk_secrets();
        for scope in scopes {
            if let Some(secret) = secrets.get(scope) {
                if !secret.u.is_empty() && !secret.p.is_empty() {
                    remember(scope, &secret.u, &secret.p);
                    return Some((scope.clone(), secret.u.clone(), secret.p.clone()));
                }
            }
        }
    }

    None
}

#[cfg(target_os = "macos")]
async fn load_macos_credential(scopes: &[String]) -> Option<(String, String, String)> {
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

pub async fn save_credentials(scopes: &[String], username: &str, password: &str) {
    if scopes.is_empty() || username.trim().is_empty() || password.is_empty() {
        return;
    }
    let username = username.trim();
    for scope in scopes {
        remember(scope, username, password);
    }

    #[cfg(target_os = "macos")]
    {
        save_macos_credentials(scopes, username, password).await;
        remember_index(scopes, username);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let mut secrets = read_disk_secrets();
        for scope in scopes {
            secrets.insert(
                scope.clone(),
                DiskSecret {
                    u: username.to_string(),
                    p: password.to_string(),
                },
            );
        }
        write_disk_secrets(&secrets);
    }
}

#[cfg(target_os = "macos")]
async fn save_macos_credentials(scopes: &[String], username: &str, password: &str) {
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::AsyncWriteExt;
    use tokio::process::Command;

    let payload = encode_payload(username, password);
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

pub async fn delete_credentials(scopes: &[String]) {
    forget_memory(scopes);

    #[cfg(target_os = "macos")]
    {
        delete_macos_credentials(scopes).await;
        let mut entries = read_index();
        entries.retain(|item| !scopes.iter().any(|scope| scope == &item.scope));
        write_index(&entries);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let mut secrets = read_disk_secrets();
        for scope in scopes {
            secrets.remove(scope);
        }
        write_disk_secrets(&secrets);
    }
}

#[cfg(target_os = "macos")]
async fn delete_macos_credentials(scopes: &[String]) {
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

pub fn list_saved_logins() -> Vec<SavedLogin> {
    #[cfg(target_os = "macos")]
    {
        let mut entries = read_index();
        entries.sort_by(|a, b| a.label.cmp(&b.label));
        entries
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut entries: Vec<SavedLogin> = read_disk_secrets()
            .into_iter()
            .map(|(scope, secret)| SavedLogin {
                label: login_label(&scope),
                username: secret.u,
                scope,
            })
            .collect();
        entries.sort_by(|a, b| a.label.cmp(&b.label));
        entries
    }
}

pub async fn forget_saved_login(scope: &str) {
    delete_credentials(&[scope.to_string()]).await;
}

pub async fn forget_all_saved_logins() {
    let scopes: Vec<String> = list_saved_logins().into_iter().map(|item| item.scope).collect();
    delete_credentials(&scopes).await;
    memory().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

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
