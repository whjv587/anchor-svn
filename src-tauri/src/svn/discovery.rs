use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::error::SvnError;
use crate::svn::models::SvnVersionInfo;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn bundled_svn_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let parent = exe.parent()?;

    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    {
        if let Some(contents) = parent.parent() {
            let res = contents.join("Resources");
            let arch_dir = if cfg!(target_arch = "aarch64") {
                "arm64"
            } else if cfg!(target_arch = "x86_64") {
                "x86_64"
            } else {
                std::env::consts::ARCH
            };
            candidates.push(res.join("svn").join(arch_dir).join("bin").join("svn"));
            candidates.push(res.join("svn").join("bin").join("svn"));
            candidates.push(res.join("bin").join("svn"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        candidates.push(parent.join("svn").join("bin").join("svn.exe"));
        candidates.push(parent.join("svn").join("svn.exe"));
        candidates.push(parent.join("svn.exe"));
    }
    #[cfg(target_os = "linux")]
    {
        candidates.push(parent.join("svn").join("bin").join("svn"));
        candidates.push(parent.join("bin").join("svn"));
    }

    candidates.into_iter().find(|p| p.is_file())
}

pub fn bundled_ssl_cert_path(svn_path: &Path) -> Option<PathBuf> {
    // Check both single-arch (<root>/bin/svn -> <root>/etc/ssl/cert.pem)
    // and per-arch universal (<root>/<arch>/bin/svn -> <root>/etc/ssl/cert.pem).
    if let Some(bin_dir) = svn_path.parent() {
        if let Some(parent) = bin_dir.parent() {
            let single_arch_cert = parent.join("etc").join("ssl").join("cert.pem");
            if single_arch_cert.is_file() {
                return Some(single_arch_cert);
            }
            if let Some(root) = parent.parent() {
                let multi_arch_cert = root.join("etc").join("ssl").join("cert.pem");
                if multi_arch_cert.is_file() {
                    return Some(multi_arch_cert);
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let sys_cert = PathBuf::from("/etc/ssl/cert.pem");
        if sys_cert.is_file() {
            return Some(sys_cert);
        }
    }
    None
}

pub fn system_svn_candidates() -> Vec<PathBuf> {
    let mut paths = Vec::new();

    #[cfg(target_os = "macos")]
    {
        paths.push(PathBuf::from("/opt/homebrew/bin/svn"));
        paths.push(PathBuf::from("/usr/local/bin/svn"));
        paths.push(PathBuf::from("/opt/local/bin/svn"));
        paths.push(PathBuf::from("/usr/bin/svn"));
    }

    #[cfg(target_os = "linux")]
    {
        paths.push(PathBuf::from("/usr/bin/svn"));
        paths.push(PathBuf::from("/usr/local/bin/svn"));
    }

    #[cfg(target_os = "windows")]
    {
        paths.push(PathBuf::from(r"C:\Program Files\TortoiseSVN\bin\svn.exe"));
        paths.push(PathBuf::from(r"C:\Program Files\SlikSvn\bin\svn.exe"));
        paths.push(PathBuf::from(r"C:\Program Files\VisualSVN\bin\svn.exe"));
        paths.push(PathBuf::from(
            r"C:\Program Files (x86)\Subversion\bin\svn.exe",
        ));
    }

    if let Some(path_env) = std::env::var_os("PATH") {
        let exe_name = if cfg!(target_os = "windows") {
            "svn.exe"
        } else {
            "svn"
        };
        for dir in std::env::split_paths(&path_env) {
            let candidate = dir.join(exe_name);
            if !paths.contains(&candidate) {
                paths.push(candidate);
            }
        }
    }

    paths
}

pub fn candidate_svn_paths(custom_path: Option<&str>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(custom) = custom_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            paths.push(PathBuf::from(trimmed));
            return paths;
        }
    }
    if let Some(bundled) = bundled_svn_path() {
        paths.push(bundled);
    }
    for p in system_svn_candidates() {
        if !paths.contains(&p) {
            paths.push(p);
        }
    }
    paths
}

/// Discovers the SVN binary and returns `(path, source)` where `source` is
/// `"custom"`, `"bundled"`, or `"system"`.
///
/// When `custom_path` is explicitly provided and non-empty, this function is
/// strict and returns `BinaryNotFound` instead of silently falling back.
pub fn discover_svn_binary(custom_path: Option<&str>) -> Result<(PathBuf, &'static str), SvnError> {
    if let Some(custom) = custom_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_file() {
                return Ok((path, "custom"));
            }
            return Err(SvnError::BinaryNotFound {
                searched: vec![trimmed.to_string()],
            });
        }
    }

    if let Some(bundled) = bundled_svn_path() {
        return Ok((bundled, "bundled"));
    }

    let system = system_svn_candidates();
    for candidate in &system {
        if candidate.is_file() {
            return Ok((candidate.clone(), "system"));
        }
    }

    Err(SvnError::BinaryNotFound {
        searched: system
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect(),
    })
}

pub fn discover_svnadmin_sibling(svn_path: &Path) -> Option<PathBuf> {
    let name = if cfg!(target_os = "windows") {
        "svnadmin.exe"
    } else {
        "svnadmin"
    };
    if let Some(dir) = svn_path.parent() {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    // Check sibling next to canonicalized target (e.g. Homebrew symlink -> Cellar bin)
    if let Ok(canon) = svn_path.canonicalize() {
        if let Some(dir) = canon.parent() {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn probe_svn_version(svn_path: &Path, source: &str) -> Result<SvnVersionInfo, SvnError> {
    let mut cmd = Command::new(svn_path);
    cmd.args(["--version", "--verbose"]);
    #[cfg(not(target_os = "windows"))]
    {
        cmd.env("LC_ALL", "en_US.UTF-8");
        cmd.env("LANG", "en_US.UTF-8");
        cmd.env("LANGUAGE", "C");
    }

    #[cfg(target_os = "macos")]
    {
        if std::env::var_os("SASL_PATH").is_none() && Path::new("/usr/lib/sasl2").is_dir() {
            cmd.env("SASL_PATH", "/usr/lib/sasl2");
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if std::env::var_os("SSL_CERT_FILE").is_none() {
        if let Some(cert) = bundled_ssl_cert_path(svn_path) {
            cmd.env("SSL_CERT_FILE", cert);
        }
    }

    let output = cmd.output().map_err(|e| SvnError::Io {
        message: format!("Failed to execute '{}': {}", svn_path.display(), e),
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        return Err(SvnError::CommandFailed {
            code: output.status.code(),
            stderr,
            command: format!("{} --version --verbose", svn_path.display()),
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let svnadmin_path =
        discover_svnadmin_sibling(svn_path).map(|p| p.to_string_lossy().to_string());

    Ok(parse_verbose_version_output(
        &stdout,
        svn_path.to_string_lossy().to_string(),
        source.to_string(),
        svnadmin_path,
    ))
}

pub fn parse_verbose_version_output(
    stdout: &str,
    binary_path: String,
    source: String,
    svnadmin_path: Option<String>,
) -> SvnVersionInfo {
    let mut version_raw = String::new();
    let mut supported_wc_formats = Vec::new();
    let mut compat_versions: Vec<(u32, u32, String)> = Vec::new();
    let mut ra_modules = Vec::new();

    #[derive(PartialEq)]
    enum Section {
        None,
        WcFormats,
        RaModules,
    }
    let mut section = Section::None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }

        if version_raw.is_empty() {
            if let Some(rest) = line.strip_prefix("svn, version ") {
                version_raw = rest
                    .split_whitespace()
                    .next()
                    .unwrap_or(rest)
                    .trim()
                    .to_string();
            } else {
                version_raw = line.split_whitespace().next().unwrap_or(line).to_string();
            }
            continue;
        }

        let lower = line.to_lowercase();
        if lower.starts_with("supported working copy") {
            section = Section::WcFormats;
            continue;
        }
        if lower.starts_with("the following repository access") {
            section = Section::RaModules;
            continue;
        }
        if lower.starts_with("the following authentication")
            || lower.starts_with("system information")
        {
            section = Section::None;
            continue;
        }

        match section {
            Section::WcFormats => {
                if let Some(item) = line.strip_prefix('*').map(str::trim) {
                    // Format example: "WC format 32, compatible with Subversion v1.15 and newer"
                    let fmt_num = extract_after_keyword(item, "WC format ");
                    let ver_str = extract_after_keyword(item, "Subversion v")
                        .or_else(|| extract_after_keyword(item, "Subversion "));
                    if let (Some(f), Some(v)) = (fmt_num, ver_str) {
                        let clean_v = v
                            .trim_end_matches(|c: char| !c.is_ascii_digit() && c != '.')
                            .to_string();
                        supported_wc_formats.push(format!("Format {} (>= {})", f, clean_v));
                        let (maj, min, _) = parse_version_tuple(&clean_v);
                        if maj > 0 && !compat_versions.iter().any(|(a, b, _)| *a == maj && *b == min)
                        {
                            compat_versions.push((maj, min, format!("{}.{}", maj, min)));
                        }
                    } else {
                        supported_wc_formats.push(item.to_string());
                    }
                }
            }
            Section::RaModules => {
                if let Some(item) = line.strip_prefix('*').map(str::trim) {
                    let mod_name = item.split([' ', ':']).next().unwrap_or("").trim();
                    let label = match mod_name {
                        "ra_serf" => "http/https (ra_serf)".to_string(),
                        "ra_svn" => "svn:// (ra_svn)".to_string(),
                        "ra_local" => "file:// (ra_local)".to_string(),
                        other if !other.is_empty() => other.to_string(),
                        _ => continue,
                    };
                    if !ra_modules.contains(&label) {
                        ra_modules.push(label);
                    }
                }
            }
            Section::None => {}
        }
    }

    let (major, minor, patch) = parse_version_tuple(&version_raw);
    let supports_1_15 = (major, minor) >= (1, 15);

    compat_versions.sort_by(|a, b| (b.0, b.1).cmp(&(a.0, a.1)));
    let supported_compatible_versions: Vec<String> =
        compat_versions.into_iter().map(|(_, _, s)| s).collect();

    SvnVersionInfo {
        binary_path,
        source,
        version: version_raw,
        major,
        minor,
        patch,
        supports_1_15,
        supports_store_pristine: supports_1_15,
        supports_compatible_version: supports_1_15,
        supported_wc_formats,
        supported_compatible_versions,
        ra_modules,
        svnadmin_path,
    }
}

fn extract_after_keyword<'a>(text: &'a str, keyword: &str) -> Option<&'a str> {
    let idx = text.find(keyword)?;
    let rest = &text[idx + keyword.len()..];
    rest.split([',', ' ', ';']).next().filter(|s| !s.is_empty())
}

pub fn list_detected_svn_binaries() -> Vec<SvnVersionInfo> {
    let mut results = Vec::new();
    let mut seen_real = HashSet::new();

    if let Some(bundled) = bundled_svn_path() {
        let key = bundled.canonicalize().unwrap_or_else(|_| bundled.clone());
        if seen_real.insert(key) {
            if let Ok(info) = probe_svn_version(&bundled, "bundled") {
                results.push(info);
            }
        }
    }

    for candidate in system_svn_candidates() {
        if !candidate.is_file() {
            continue;
        }
        let key = candidate
            .canonicalize()
            .unwrap_or_else(|_| candidate.clone());
        if !seen_real.insert(key) {
            continue;
        }
        if let Ok(info) = probe_svn_version(&candidate, "system") {
            results.push(info);
        }
    }

    results
}

pub fn parse_version_tuple(raw: &str) -> (u32, u32, u32) {
    let cleaned = raw
        .split('-')
        .next()
        .unwrap_or(raw)
        .split_whitespace()
        .next()
        .unwrap_or(raw);
    let mut parts = cleaned.split('.').map(|s| s.parse::<u32>().unwrap_or(0));
    let major = parts.next().unwrap_or(0);
    let minor = parts.next().unwrap_or(0);
    let patch = parts.next().unwrap_or(0);
    (major, minor, patch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_version_strings() {
        assert_eq!(parse_version_tuple("1.15.0"), (1, 15, 0));
        assert_eq!(parse_version_tuple("1.14.3-dev"), (1, 14, 3));
        assert_eq!(parse_version_tuple("1.15.1 (r1920000)"), (1, 15, 1));
    }

    #[test]
    fn parses_svn_1_15_verbose_output() {
        let sample = r#"svn, version 1.15.0 (r1937767)
   compiled Sep 24 2026, 10:40:23 on aarch64-apple-darwin27.0.0

Supported working copy (WC) formats:

* WC format 31, compatible with Subversion v1.8 and newer
* WC format 32, compatible with Subversion v1.15 and newer

The following repository access (RA) modules are available:

* ra_svn : Module for accessing a repository using the svn network protocol.
* ra_local : Module for accessing a repository on local disk.
* ra_serf : Module for accessing a repository via WebDAV protocol using serf.

System information:
"#;
        let info = parse_verbose_version_output(
            sample,
            "/app/Resources/svn/bin/svn".into(),
            "bundled".into(),
            Some("/app/Resources/svn/bin/svnadmin".into()),
        );
        assert_eq!(info.source, "bundled");
        assert_eq!(info.version, "1.15.0");
        assert!(info.supports_1_15);
        assert_eq!(
            info.supported_wc_formats,
            vec!["Format 31 (>= 1.8)", "Format 32 (>= 1.15)"]
        );
        assert_eq!(info.supported_compatible_versions, vec!["1.15", "1.8"]);
        assert_eq!(
            info.ra_modules,
            vec!["svn:// (ra_svn)", "file:// (ra_local)", "http/https (ra_serf)"]
        );
    }

    #[test]
    fn parses_future_svn_1_16_verbose_output() {
        let sample = r#"svn, version 1.16.2 (r2000000)

Supported working copy (WC) formats:

* WC format 31, compatible with Subversion v1.8 and newer
* WC format 32, compatible with Subversion v1.15 and newer
* WC format 33, compatible with Subversion v1.16 and newer

The following repository access (RA) modules are available:

* ra_serf : WebDAV
"#;
        let info = parse_verbose_version_output(
            sample,
            "/opt/svn-1.16/bin/svn".into(),
            "custom".into(),
            None,
        );
        assert_eq!(info.version, "1.16.2");
        assert_eq!(info.major, 1);
        assert_eq!(info.minor, 16);
        assert_eq!(
            info.supported_compatible_versions,
            vec!["1.16", "1.15", "1.8"]
        );
        assert_eq!(info.supported_wc_formats.len(), 3);
    }

    #[test]
    fn custom_path_does_not_silently_fallback() {
        let err = discover_svn_binary(Some("/nonexistent/custom/svn"))
            .expect_err("must fail strictly when custom path is missing");
        match err {
            SvnError::BinaryNotFound { searched } => {
                assert_eq!(searched, vec!["/nonexistent/custom/svn"]);
            }
            other => panic!("Expected BinaryNotFound, got {:?}", other),
        }
    }

    #[test]
    fn resolves_shared_cert_in_per_arch_layout() {
        let tmp = tempfile::tempdir().unwrap();
        let svn_bin = tmp.path().join("svn").join("x86_64").join("bin").join("svn");
        let cert = tmp.path().join("svn").join("etc").join("ssl").join("cert.pem");
        std::fs::create_dir_all(svn_bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(cert.parent().unwrap()).unwrap();
        std::fs::write(&svn_bin, b"dummy").unwrap();
        std::fs::write(&cert, b"dummy-cert").unwrap();

        let resolved = bundled_ssl_cert_path(&svn_bin);
        assert_eq!(resolved.as_deref(), Some(cert.as_path()));
    }
}
