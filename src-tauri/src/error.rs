use serde::{Deserialize, Serialize};

#[derive(Debug, thiserror::Error, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "details")]
pub enum SvnError {
    #[error("SVN binary not found")]
    BinaryNotFound { searched: Vec<String> },

    #[error("Authentication required: {message}")]
    AuthRequired {
        realm: Option<String>,
        message: String,
    },

    #[error("SSL certificate untrusted: {message}")]
    SslCertUntrusted {
        failures: Vec<String>,
        message: String,
    },

    #[error("Working copy is locked: {message}")]
    WorkingCopyLocked {
        path: Option<String>,
        message: String,
    },

    #[error("Working copy format is too old: {message}")]
    WorkingCopyTooOld { message: String },

    #[error("Conflict detected: {message}")]
    Conflict { message: String },

    #[error("Out of date: {message}")]
    OutOfDate { message: String },

    #[error("Already exists: {path}")]
    AlreadyExists { path: String },

    #[error("Operation cancelled")]
    Cancelled,

    #[error("SVN command failed: {stderr}")]
    CommandFailed {
        code: Option<i32>,
        stderr: String,
        command: String,
    },

    #[error("Failed to parse SVN output: {message}")]
    ParseError { message: String },

    #[error("I/O error: {message}")]
    Io { message: String },
}

impl From<std::io::Error> for SvnError {
    fn from(err: std::io::Error) -> Self {
        SvnError::Io {
            message: err.to_string(),
        }
    }
}

impl From<serde_json::Error> for SvnError {
    fn from(err: serde_json::Error) -> Self {
        SvnError::ParseError {
            message: err.to_string(),
        }
    }
}

impl SvnError {
    pub fn classify_stderr(code: Option<i32>, stderr: &str, command: String) -> Self {
        let lower = stderr.to_lowercase();

        // SSL certificate untrusted errors
        if stderr.contains("E230001")
            || lower.contains("server certificate verification failed")
            || (lower.contains("certificate") && lower.contains("not trusted"))
            || (stderr.contains("E170013") && lower.contains("certificate"))
        {
            let mut failures = Vec::new();
            if lower.contains("issuer is not trusted") || lower.contains("unknown") {
                failures.push("unknown-ca".to_string());
            }
            if lower.contains("hostname") || lower.contains("cn mismatch") {
                failures.push("cn-mismatch".to_string());
            }
            if lower.contains("expired") {
                failures.push("expired".to_string());
            }
            if lower.contains("not yet valid") {
                failures.push("not-yet-valid".to_string());
            }
            if failures.is_empty() {
                failures.push("other".to_string());
            }
            return SvnError::SslCertUntrusted {
                failures,
                message: stderr.trim().to_string(),
            };
        }

        // Authentication failures
        if stderr.contains("E170001")
            || stderr.contains("E215000")
            || stderr.contains("E215001")
            || stderr.contains("E215002")
            || stderr.contains("E215003")
            || stderr.contains("E215004")
            || lower.contains("authentication failed")
            || lower.contains("no more credentials")
            || lower.contains("could not authenticate to server")
            || lower.contains("authorization failed")
            || lower.contains("interactive prompting is disabled")
            || lower.contains("can't get username")
            || lower.contains("can't get password")
            || lower.contains("cannot get username")
            || lower.contains("cannot get password")
            || lower.contains("no authentication provider")
            || lower.contains("unable to authenticate")
            || lower.contains("invalid credentials")
            || (lower.contains("credential")
                && (lower.contains("failed")
                    || lower.contains("missing")
                    || lower.contains("unavailable")
                    || lower.contains("not found")
                    || lower.contains("disabled")))
        {
            let realm = extract_realm(stderr);
            return SvnError::AuthRequired {
                realm,
                message: stderr.trim().to_string(),
            };
        }

        // Working copy locked
        if stderr.contains("E155004") || lower.contains("working copy") && lower.contains("locked") {
            let path = extract_quoted_path(stderr);
            return SvnError::WorkingCopyLocked {
                path,
                message: stderr.trim().to_string(),
            };
        }

        // Working copy too old
        if stderr.contains("E155036")
            || (lower.contains("working copy") && lower.contains("too old"))
        {
            return SvnError::WorkingCopyTooOld {
                message: stderr.trim().to_string(),
            };
        }

        if stderr.contains("E155011")
            || stderr.contains("E160028")
            || lower.contains("is out of date")
        {
            return SvnError::OutOfDate {
                message: stderr.trim().to_string(),
            };
        }

        // Conflict errors
        if stderr.contains("E155015")
            || stderr.contains("E155023")
            || lower.contains("remains in conflict")
        {
            return SvnError::Conflict {
                message: stderr.trim().to_string(),
            };
        }

        SvnError::CommandFailed {
            code,
            stderr: stderr.trim().to_string(),
            command,
        }
    }
}

fn extract_realm(stderr: &str) -> Option<String> {
    if let Some(start) = stderr.find("Authentication realm:") {
        let rest = &stderr[start + "Authentication realm:".len()..];
        let line = rest.lines().next().unwrap_or("").trim();
        if !line.is_empty() {
            return Some(line.to_string());
        }
    }
    // Under --non-interactive, SVN often omits the "Authentication realm:" line
    // and only emits "Unable to connect to a repository at URL 'https://...'".
    // Fall back to the normalized URL origin so credential scoping and Keychain lookup still work.
    crate::svn::keychain::extract_origins_from_text(stderr)
        .into_iter()
        .next()
}

fn extract_quoted_path(stderr: &str) -> Option<String> {
    if let Some(start) = stderr.find('\'') {
        let rest = &stderr[start + 1..];
        if let Some(end) = rest.find('\'') {
            return Some(rest[..end].to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_auth_error() {
        let err = SvnError::classify_stderr(
            Some(1),
            "svn: E170001: Authentication failed\nAuthentication realm: <https://svn.example.com:443> Repo",
            "svn status".into(),
        );
        assert!(matches!(err, SvnError::AuthRequired { realm: Some(_), .. }));
    }

    #[test]
    fn classifies_no_more_credentials_error() {
        let err = SvnError::classify_stderr(
            Some(1),
            "svn: E170013: Unable to connect to a repository at URL 'https://svn.example.com/repo'\nsvn: E215004: No more credentials or we tried too many times.\nAuthentication failed",
            "svn log -v --xml -l 100 /tmp/wc".into(),
        );
        match err {
            SvnError::AuthRequired { realm, .. } => {
                assert_eq!(realm.as_deref(), Some("https://svn.example.com:443"));
            }
            other => panic!("Expected AuthRequired, got {:?}", other),
        }
    }

    #[test]
    fn classifies_non_interactive_prompt_disabled_error() {
        let err = SvnError::classify_stderr(
            Some(1),
            "svn: E215004: Authentication failed and interactive prompting is disabled; see the --force-interactive option",
            "svn log".into(),
        );
        assert!(matches!(err, SvnError::AuthRequired { .. }));
    }

    #[test]
    fn classifies_cant_get_credentials_error() {
        let err = SvnError::classify_stderr(
            Some(1),
            "svn: E170001: Can't get username or password",
            "svn blame".into(),
        );
        assert!(matches!(err, SvnError::AuthRequired { .. }));
    }

    #[test]
    fn classifies_ssl_error() {
        let err = SvnError::classify_stderr(
            Some(1),
            "svn: E230001: Server SSL certificate verification failed: issuer is not trusted",
            "svn checkout".into(),
        );
        match err {
            SvnError::SslCertUntrusted { failures, .. } => {
                assert!(failures.contains(&"unknown-ca".to_string()));
            }
            _ => panic!("Expected SslCertUntrusted"),
        }
    }

    #[test]
    fn classifies_locked_error() {
        let err = SvnError::classify_stderr(
            Some(1),
            "svn: E155004: Working copy '/tmp/mywc' locked.",
            "svn update".into(),
        );
        match err {
            SvnError::WorkingCopyLocked { path, .. } => {
                assert_eq!(path.as_deref(), Some("/tmp/mywc"));
            }
            _ => panic!("Expected WorkingCopyLocked"),
        }
    }
}
