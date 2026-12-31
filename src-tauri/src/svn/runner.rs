use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::oneshot;

use std::time::Duration;

use crate::error::SvnError;
use crate::svn::discovery::bundled_ssl_cert_path;
use crate::svn::keychain;
use crate::svn::models::{ActivityEvent, AuthOptions};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub type ActiveTasks = Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>;

#[derive(Clone)]
pub struct SvnRunner {
    pub binary_path: PathBuf,
    app_handle: Option<AppHandle>,
    active_tasks: ActiveTasks,
}

pub struct RawOutput {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
}

impl SvnRunner {
    pub fn new(binary_path: PathBuf, app_handle: Option<AppHandle>, active_tasks: ActiveTasks) -> Self {
        Self {
            binary_path,
            app_handle,
            active_tasks,
        }
    }

    pub fn cancel_task(&self, task_id: &str) -> bool {
        let tx = self
            .active_tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(task_id);
        if let Some(sender) = tx {
            let _ = sender.send(());
            return true;
        }
        false
    }

    fn emit_activity(&self, event: ActivityEvent) {
        if let Some(app) = &self.app_handle {
            let _ = app.emit("svn:activity", event);
        }
    }

    pub fn log_activity_line(&self, task_id: &str, command: &str, line: impl Into<String>) {
        self.emit_activity(ActivityEvent {
            task_id: task_id.to_string(),
            command: command.to_string(),
            stream: "stdout".to_string(),
            line: line.into(),
            exit_code: None,
            duration_ms: None,
            timestamp: Utc::now().to_rfc3339(),
        });
    }

    pub fn redact_args(args: &[String]) -> String {
        let mut out = Vec::with_capacity(args.len());
        let mut redact_next = false;
        for arg in args {
            if redact_next {
                out.push("******".to_string());
                redact_next = false;
                continue;
            }
            if arg == "--password" {
                out.push(arg.clone());
                redact_next = true;
            } else if arg.starts_with("--password=") {
                out.push("--password=******".to_string());
            } else if arg.contains(' ') {
                out.push(format!("\"{}\"", arg));
            } else {
                out.push(arg.clone());
            }
        }
        format!("svn {}", out.join(" "))
    }

    fn build_auth_args(auth: Option<&AuthOptions>) -> (Vec<String>, Option<String>) {
        let mut args = Vec::new();
        let mut stdin_password = None;
        if let Some(a) = auth {
            if let Some(user) = &a.username {
                let u = user.trim();
                if !u.is_empty() {
                    args.push("--username".to_string());
                    args.push(u.to_string());
                }
            }
            if let Some(pass) = &a.password {
                if !pass.is_empty() {
                    args.push("--password-from-stdin".to_string());
                    stdin_password = Some(format!("{}\n", pass));
                }
            }
            if let Some(failures) = &a.trust_server_cert_failures {
                let f = failures.trim();
                if !f.is_empty() {
                    args.push(format!("--trust-server-cert-failures={}", f));
                }
            }
            if a.no_auth_cache {
                args.push("--no-auth-cache".to_string());
            }
        }
        (args, stdin_password)
    }

    /// Resolve a local working copy's repository origin using local `svn info --show-item url`
    /// (reads only `.svn/wc.db`, never touches the network). Used as a fallback when an error
    /// message and CLI arguments do not contain a repository URL.
    async fn resolve_local_wc_origin(&self, base_args: &[String], cwd: Option<&str>) -> Option<String> {
        if base_args.first().map(|s| s.as_str()) == Some("info") {
            return None;
        }

        let mut candidates: Vec<&str> = Vec::new();
        if let Some(dir) = cwd {
            if !dir.is_empty() && std::path::Path::new(dir).exists() {
                candidates.push(dir);
            }
        }
        for arg in base_args.iter().skip(1) {
            if !arg.starts_with('-') && std::path::Path::new(arg).exists() {
                candidates.push(arg.as_str());
            }
        }

        let target = candidates.into_iter().next()?;
        let mut cmd = Command::new(&self.binary_path);
        cmd.args(["info", "--show-item", "url", "--non-interactive", "--no-auth-cache", target])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let out = tokio::time::timeout(Duration::from_secs(3), cmd.output())
            .await
            .ok()?
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let raw_url = String::from_utf8_lossy(&out.stdout);
        keychain::normalize_url_origin(raw_url.trim())
    }

    async fn resolve_credential_scopes(
        &self,
        realm: Option<&str>,
        stderr: &str,
        base_args: &[String],
        cwd: Option<&str>,
    ) -> Vec<String> {
        let mut scopes = keychain::extract_scopes_from_realm_or_text(realm, stderr, base_args);
        if scopes.is_empty() {
            if let Some(origin) = self.resolve_local_wc_origin(base_args, cwd).await {
                scopes.push(format!("origin:{}", origin));
            }
        }
        scopes
    }

    pub async fn run_bytes(
        &self,
        base_args: Vec<String>,
        auth: Option<&AuthOptions>,
        cwd: Option<&str>,
        task_id: Option<String>,
        stream_stdout_activity: bool,
    ) -> Result<RawOutput, SvnError> {
        self.run_bytes_tolerating(base_args, auth, cwd, task_id, stream_stdout_activity, &[])
            .await
    }

    /// Like [`run_bytes`](Self::run_bytes), but a failure whose stderr contains one of
    /// `tolerated` error codes still returns the captured output with its exit code.
    async fn run_bytes_tolerating(
        &self,
        base_args: Vec<String>,
        auth: Option<&AuthOptions>,
        cwd: Option<&str>,
        task_id: Option<String>,
        stream_stdout_activity: bool,
        tolerated: &[&str],
    ) -> Result<RawOutput, SvnError> {
        let no_auth_cache = auth.map(|a| a.no_auth_cache).unwrap_or(false);
        let has_explicit_password = auth
            .and_then(|a| a.password.as_deref())
            .map(|p| !p.is_empty())
            .unwrap_or(false);

        // Saved logins are attached before the first call, the same way other SVN clients
        // reuse a stored password instead of failing once and asking again.
        let mut prepared = auth.cloned();
        let mut used_saved_login = false;
        if !has_explicit_password && !no_auth_cache {
            let scopes = self
                .resolve_credential_scopes(auth.and_then(|a| a.realm.as_deref()), "", &base_args, cwd)
                .await;
            if let Some((_scope, user, pass)) = keychain::load_first_credential(&scopes).await {
                let mut next = prepared.unwrap_or_default();
                next.username = Some(user);
                next.password = Some(pass);
                prepared = Some(next);
                used_saved_login = true;
            }
        }
        let auth = prepared.as_ref();
        let has_explicit_password = auth
            .and_then(|a| a.password.as_deref())
            .map(|p| !p.is_empty())
            .unwrap_or(false);

        match self
            .run_bytes_once(
                &base_args,
                auth,
                cwd,
                task_id.clone(),
                stream_stdout_activity,
                tolerated,
            )
            .await
        {
            Ok(output) => {
                if !no_auth_cache {
                    if let Some(a) = auth {
                        let user = a.username.as_deref().map(str::trim).unwrap_or("");
                        let pass = a.password.as_deref().unwrap_or("");
                        if !user.is_empty() && !pass.is_empty() {
                            let scopes = self
                                .resolve_credential_scopes(a.realm.as_deref(), "", &base_args, cwd)
                                .await;
                            if !scopes.is_empty() {
                                keychain::save_credentials(&scopes, user, pass).await;
                            }
                        }
                    }
                }
                Ok(output)
            }
            Err(SvnError::AuthRequired { realm, message }) => {
                let effective_realm_hint = realm
                    .as_deref()
                    .or_else(|| auth.and_then(|a| a.realm.as_deref()));
                let scopes = self
                    .resolve_credential_scopes(effective_realm_hint, &message, &base_args, cwd)
                    .await;
                let enriched_realm = realm.or_else(|| {
                    scopes.first().map(|s| {
                        s.strip_prefix("realm:")
                            .or_else(|| s.strip_prefix("origin:"))
                            .unwrap_or(s)
                            .to_string()
                    })
                });

                if used_saved_login {
                    keychain::delete_credentials(&scopes).await;
                    return Err(SvnError::AuthRequired {
                        realm: enriched_realm,
                        message,
                    });
                }

                // The repository address was not known until the server answered.
                if !has_explicit_password && !no_auth_cache && !scopes.is_empty() {
                    if let Some((_matched_scope, kc_user, kc_pass)) =
                        keychain::load_first_credential(&scopes).await
                    {
                        let retry_auth = AuthOptions {
                            username: Some(kc_user.clone()),
                            password: Some(kc_pass.clone()),
                            trust_server_cert_failures: auth
                                .and_then(|a| a.trust_server_cert_failures.clone()),
                            no_auth_cache: false,
                            realm: enriched_realm.clone(),
                        };
                        match self
                            .run_bytes_once(
                                &base_args,
                                Some(&retry_auth),
                                cwd,
                                task_id,
                                stream_stdout_activity,
                                tolerated,
                            )
                            .await
                        {
                            Ok(output) => {
                                keychain::save_credentials(&scopes, &kc_user, &kc_pass).await;
                                return Ok(output);
                            }
                            Err(SvnError::AuthRequired {
                                realm: retry_realm,
                                message: retry_message,
                            }) => {
                                keychain::delete_credentials(&scopes).await;
                                return Err(SvnError::AuthRequired {
                                    realm: retry_realm.or(enriched_realm),
                                    message: retry_message,
                                });
                            }
                            Err(other) => return Err(other),
                        }
                    }
                }

                Err(SvnError::AuthRequired {
                    realm: enriched_realm,
                    message,
                })
            }
            Err(other) => Err(other),
        }
    }

    async fn run_bytes_once(
        &self,
        base_args: &[String],
        auth: Option<&AuthOptions>,
        cwd: Option<&str>,
        task_id: Option<String>,
        stream_stdout_activity: bool,
        tolerated: &[&str],
    ) -> Result<RawOutput, SvnError> {
        let mut args = base_args.to_vec();
        if !args.iter().any(|a| a == "--non-interactive") {
            args.push("--non-interactive".to_string());
        }
        // The app keeps its own saved logins. Letting svn read the macOS keychain
        // makes an unsigned build ask for the login password on every launch.
        if !args.iter().any(|a| a == "--no-auth-cache") {
            args.push("--no-auth-cache".to_string());
        }

        let (auth_args, stdin_password) = Self::build_auth_args(auth);
        args.extend(auth_args);

        let display_cmd = Self::redact_args(&args);
        let tid = task_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let start = Instant::now();

        self.emit_activity(ActivityEvent {
            task_id: tid.clone(),
            command: display_cmd.clone(),
            stream: "meta".to_string(),
            line: format!("$ {}", display_cmd),
            exit_code: None,
            duration_ms: None,
            timestamp: Utc::now().to_rfc3339(),
        });

        let mut cmd = Command::new(&self.binary_path);
        cmd.args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(if stdin_password.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            });

        #[cfg(not(target_os = "windows"))]
        {
            cmd.env("LC_ALL", "en_US.UTF-8");
            cmd.env("LANG", "en_US.UTF-8");
            cmd.env("LANGUAGE", "C");
        }

        #[cfg(target_os = "macos")]
        {
            if std::env::var_os("SASL_PATH").is_none() && std::path::Path::new("/usr/lib/sasl2").is_dir() {
                cmd.env("SASL_PATH", "/usr/lib/sasl2");
            }
        }

        if std::env::var_os("SSL_CERT_FILE").is_none() {
            if let Some(cert_path) = bundled_ssl_cert_path(&self.binary_path) {
                cmd.env("SSL_CERT_FILE", cert_path);
            }
        }

        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        if let Some(dir) = cwd {
            if !dir.is_empty() {
                cmd.current_dir(dir);
            }
        }

        let mut child = cmd.spawn().map_err(|e| SvnError::Io {
            message: format!("Failed to spawn '{}': {}", self.binary_path.display(), e),
        })?;

        if let Some(pw) = stdin_password {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(pw.as_bytes()).await;
                let _ = stdin.shutdown().await;
            }
        }

        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
        {
            self.active_tasks
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(tid.clone(), cancel_tx);
        }

        let stdout = child.stdout.take().expect("stdout piped");
        let stderr = child.stderr.take().expect("stderr piped");

        let runner_for_out = self.clone();
        let tid_out = tid.clone();
        let cmd_out = display_cmd.clone();
        let stdout_task = tokio::spawn(async move {
            if stream_stdout_activity {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                let mut line_buf = Vec::new();
                loop {
                    line_buf.clear();
                    match reader.read_until(b'\n', &mut line_buf).await {
                        Ok(0) => break,
                        Ok(_) => {
                            let line_str = String::from_utf8_lossy(&line_buf)
                                .trim_end_matches(&['\r', '\n'][..])
                                .to_string();
                            if !line_str.is_empty() {
                                runner_for_out.emit_activity(ActivityEvent {
                                    task_id: tid_out.clone(),
                                    command: cmd_out.clone(),
                                    stream: "stdout".to_string(),
                                    line: line_str,
                                    exit_code: None,
                                    duration_ms: None,
                                    timestamp: Utc::now().to_rfc3339(),
                                });
                            }
                            buf.extend_from_slice(&line_buf);
                        }
                        Err(_) => break,
                    }
                }
                buf
            } else {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                let _ = reader.read_to_end(&mut buf).await;
                buf
            }
        });

        let runner_for_err = self.clone();
        let tid_err = tid.clone();
        let cmd_err = display_cmd.clone();
        let stderr_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut lines = Vec::new();
            let mut line_buf = String::new();
            loop {
                line_buf.clear();
                match reader.read_line(&mut line_buf).await {
                    Ok(0) => break,
                    Ok(_) => {
                        let trimmed = line_buf.trim_end_matches(&['\r', '\n'][..]).to_string();
                        if !trimmed.is_empty() {
                            runner_for_err.emit_activity(ActivityEvent {
                                task_id: tid_err.clone(),
                                command: cmd_err.clone(),
                                stream: "stderr".to_string(),
                                line: trimmed.clone(),
                                exit_code: None,
                                duration_ms: None,
                                timestamp: Utc::now().to_rfc3339(),
                            });
                        }
                        lines.push(line_buf.clone());
                    }
                    Err(_) => break,
                }
            }
            lines.join("")
        });

        let cancelled;
        let status = tokio::select! {
            res = child.wait() => {
                cancelled = false;
                Some(res.map_err(|e| SvnError::Io { message: e.to_string() })?)
            }
            _ = &mut cancel_rx => {
                cancelled = true;
                let _ = child.kill().await;
                let _ = child.wait().await;
                None
            }
        };

        self.active_tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&tid);

        let stdout_bytes = stdout_task.await.unwrap_or_default();
        let stderr_text = stderr_task.await.unwrap_or_default();
        let duration_ms = start.elapsed().as_millis() as u64;

        if cancelled {
            self.emit_activity(ActivityEvent {
                task_id: tid,
                command: display_cmd,
                stream: "done".to_string(),
                line: format!("Cancelled ({} ms)", duration_ms),
                exit_code: None,
                duration_ms: Some(duration_ms),
                timestamp: Utc::now().to_rfc3339(),
            });
            return Err(SvnError::Cancelled);
        }

        let exit_code = status.and_then(|s| s.code());
        let success = status.map(|s| s.success()).unwrap_or(false);

        if !stream_stdout_activity && success && !stdout_bytes.is_empty() {
            let summary = format!("OK ({} ms, {} bytes)", duration_ms, stdout_bytes.len());
            self.emit_activity(ActivityEvent {
                task_id: tid.clone(),
                command: display_cmd.clone(),
                stream: "done".to_string(),
                line: summary,
                exit_code,
                duration_ms: Some(duration_ms),
                timestamp: Utc::now().to_rfc3339(),
            });
        } else {
            self.emit_activity(ActivityEvent {
                task_id: tid,
                command: display_cmd.clone(),
                stream: "done".to_string(),
                line: if success {
                    format!("OK ({} ms)", duration_ms)
                } else {
                    format!("Exit {:?} ({} ms)", exit_code, duration_ms)
                },
                exit_code,
                duration_ms: Some(duration_ms),
                timestamp: Utc::now().to_rfc3339(),
            });
        }

        if !success && !tolerated.iter().any(|code| stderr_text.contains(code)) {
            return Err(SvnError::classify_stderr(exit_code, &stderr_text, display_cmd));
        }

        Ok(RawOutput {
            stdout: stdout_bytes,
            stderr: stderr_text,
            exit_code,
            duration_ms,
        })
    }

    pub async fn run_text(
        &self,
        args: Vec<String>,
        auth: Option<&AuthOptions>,
        cwd: Option<&str>,
        task_id: Option<String>,
        stream_stdout_activity: bool,
    ) -> Result<(String, String), SvnError> {
        let out = self
            .run_bytes(args, auth, cwd, task_id, stream_stdout_activity)
            .await?;
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        Ok((stdout, out.stderr))
    }

    pub async fn run_streaming_tolerating(
        &self,
        args: Vec<String>,
        auth: Option<&AuthOptions>,
        cwd: Option<&str>,
        task_id: Option<String>,
        tolerated: &[&str],
    ) -> Result<RawOutput, SvnError> {
        self.run_bytes_tolerating(args, auth, cwd, task_id, true, tolerated)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_auth_args_preserves_native_cache_by_default_and_uses_stdin_password() {
        let auth = AuthOptions {
            username: Some(" alice ".into()),
            password: Some("s3cr3t".into()),
            trust_server_cert_failures: Some("unknown-ca".into()),
            no_auth_cache: false,
            realm: Some("https://svn.example.com:443".into()),
        };
        let (args, stdin_pw) = SvnRunner::build_auth_args(Some(&auth));
        assert!(args.contains(&"--username".to_string()));
        assert!(args.contains(&"alice".to_string()));
        assert!(args.contains(&"--password-from-stdin".to_string()));
        assert!(!args.iter().any(|a| a.contains("s3cr3t") || a == "--password"));
        assert!(!args.contains(&"--no-auth-cache".to_string()));
        assert_eq!(stdin_pw.as_deref(), Some("s3cr3t\n"));
    }

    #[test]
    fn build_auth_args_honors_explicit_no_auth_cache() {
        let auth = AuthOptions {
            username: Some("bob".into()),
            password: Some("pw".into()),
            trust_server_cert_failures: None,
            no_auth_cache: true,
            realm: None,
        };
        let (args, _) = SvnRunner::build_auth_args(Some(&auth));
        assert!(args.contains(&"--no-auth-cache".to_string()));
    }
}
