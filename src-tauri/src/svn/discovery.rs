use std::path::{Path, PathBuf};
use std::process::Command;

use crate::error::SvnError;
use crate::svn::models::SvnVersionInfo;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn candidate_svn_paths(custom_path: Option<&str>) -> Vec<PathBuf> {
    let mut paths = Vec::new();

    if let Some(custom) = custom_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            paths.push(PathBuf::from(trimmed));
        }
    }

    // Check bundled resources bin directory if shipped inside an app bundle
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            #[cfg(target_os = "macos")]
            {
                if let Some(contents) = parent.parent() {
                    paths.push(contents.join("Resources").join("bin").join("svn"));
                }
            }
            #[cfg(target_os = "windows")]
            {
                paths.push(parent.join("svn").join("svn.exe"));
                paths.push(parent.join("svn.exe"));
            }
            #[cfg(target_os = "linux")]
            {
                paths.push(parent.join("bin").join("svn"));
            }
        }
    }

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

    // Add PATH entries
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

pub fn discover_svn_binary(custom_path: Option<&str>) -> Result<PathBuf, SvnError> {
    let candidates = candidate_svn_paths(custom_path);
    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    Err(SvnError::BinaryNotFound {
        searched: candidates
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
    #[cfg(target_os = "macos")]
    {
        for p in ["/opt/homebrew/bin/svnadmin", "/usr/local/bin/svnadmin"] {
            let path = PathBuf::from(p);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

pub fn probe_svn_version(svn_path: &Path) -> Result<SvnVersionInfo, SvnError> {
    let mut cmd = Command::new(svn_path);
    cmd.args(["--version", "--quiet"]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().map_err(|e| SvnError::Io {
        message: format!("Failed to execute '{}': {}", svn_path.display(), e),
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        return Err(SvnError::CommandFailed {
            code: output.status.code(),
            stderr,
            command: format!("{} --version --quiet", svn_path.display()),
        });
    }

    let version_raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let (major, minor, patch) = parse_version_tuple(&version_raw);
    let supports_1_15 = (major, minor) >= (1, 15);
    let svnadmin_path =
        discover_svnadmin_sibling(svn_path).map(|p| p.to_string_lossy().to_string());

    Ok(SvnVersionInfo {
        binary_path: svn_path.to_string_lossy().to_string(),
        version: version_raw,
        major,
        minor,
        patch,
        supports_1_15,
        supports_store_pristine: supports_1_15,
        supports_compatible_version: supports_1_15,
        svnadmin_path,
    })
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
}
