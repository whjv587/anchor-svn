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

use crate::error::SvnError;
use crate::svn::discovery::bundled_ssl_cert_path;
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

    pub async fn run_bytes(
        &self,
        base_args: Vec<String>,
        auth: Option<&AuthOptions>,
        cwd: Option<&str>,
        task_id: Option<String>,
        stream_stdout_activity: bool,
    ) -> Result<RawOutput, SvnError> {
        let mut args = base_args;
        if !args.iter().any(|a| a == "--non-interactive") {
            args.push("--non-interactive".to_string());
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
                line: "Cancelled".to_string(),
                exit_code: None,
                duration_ms: Some(duration_ms),
                timestamp: Utc::now().to_rfc3339(),
            });
            return Err(SvnError::Cancelled);
        }

        let exit_code = status.and_then(|s| s.code());
        let success = status.map(|s| s.success()).unwrap_or(false);

        if !stream_stdout_activity && success && !stdout_bytes.is_empty() {
            let summary = format!("Received {} bytes", stdout_bytes.len());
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

        if !success {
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
}
