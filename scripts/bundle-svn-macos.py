#!/usr/bin/env python3
"""Bundle self-contained, relocatable Subversion (svn + svnadmin) runtimes for macOS.

Supports:
  - Single-arch mode:
      bundle-svn-macos.py --app AnchorSVN.app [--svn /path/to/svn]
      -> Contents/Resources/svn/{bin,lib,etc/ssl/cert.pem}
  - Universal per-arch mode:
      bundle-svn-macos.py --app AnchorSVN.app --svn-arm64 /path/arm64/svn --svn-x86_64 /path/x86_64/svn
      -> Contents/Resources/svn/arm64/{bin,lib}
      -> Contents/Resources/svn/x86_64/{bin,lib}
      -> Contents/Resources/svn/etc/ssl/cert.pem

Handles both absolute Homebrew dependencies AND @rpath/@loader_path/@executable_path
conda-forge dependencies, rewrites all non-system load commands to @loader_path,
ad-hoc signs every Mach-O file, verifies expected CPU architectures, and asserts
zero external /opt/homebrew, /usr/local, /opt/local, /tmp, conda, or unresolved @rpath
references remain.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from collections import deque
from pathlib import Path

SYSTEM_PREFIXES = ("/usr/lib/", "/System/")
FORBIDDEN_PREFIXES = ("/opt/homebrew/", "/usr/local/", "/opt/local/", "/tmp/")
FORBIDDEN_SUBSTRINGS = ("miniconda", "anaconda", "conda-forge")
CA_CANDIDATES = (
    "/opt/homebrew/etc/ca-certificates/cert.pem",
    "/opt/homebrew/etc/openssl@4/cert.pem",
    "/opt/homebrew/etc/openssl@3/cert.pem",
    "/usr/local/etc/ca-certificates/cert.pem",
    "/usr/local/etc/openssl@4/cert.pem",
    "/usr/local/etc/openssl@3/cert.pem",
    "/etc/ssl/cert.pem",
)


def run(cmd: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, check=check, text=True, capture_output=True)


def find_default_svn() -> Path:
    candidates = [
        Path("/opt/homebrew/opt/subversion/bin/svn"),
        Path("/opt/homebrew/bin/svn"),
        Path("/usr/local/opt/subversion/bin/svn"),
        Path("/usr/local/bin/svn"),
    ]
    for c in candidates:
        if c.is_file():
            return c
    which = shutil.which("svn")
    if which:
        return Path(which)
    raise FileNotFoundError("Could not locate svn binary; pass --svn <path>")


def is_system_dep(dep: str) -> bool:
    return dep.startswith(SYSTEM_PREFIXES)


def get_otool_deps(macho_path: Path) -> list[str]:
    res = run(["otool", "-L", str(macho_path)])
    deps: list[str] = []
    lines = res.stdout.splitlines()
    for line in lines[1:]:
        stripped = line.strip()
        if not stripped:
            continue
        dep = stripped.split(" (", 1)[0]
        deps.append(dep)
    return deps


def get_rpaths(macho_path: Path) -> list[str]:
    res = run(["otool", "-l", str(macho_path)])
    rpaths: list[str] = []
    lines = res.stdout.splitlines()
    i = 0
    while i < len(lines):
        if lines[i].strip() == "cmd LC_RPATH":
            j = i + 1
            while j < len(lines) and j <= i + 4:
                m = re.match(r"path\s+(.*?)\s+\(offset\s+\d+\)", lines[j].strip())
                if m:
                    rpaths.append(m.group(1))
                    break
                j += 1
        i += 1
    return rpaths


def get_install_id(dylib_path: Path) -> str | None:
    res = run(["otool", "-D", str(dylib_path)])
    lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
    if len(lines) >= 2:
        return lines[1]
    return None


def get_archs(macho_path: Path) -> list[str]:
    res = run(["lipo", "-archs", str(macho_path)])
    return res.stdout.strip().split()


def make_writable(path: Path) -> None:
    mode = path.stat().st_mode
    path.chmod(mode | stat.S_IWUSR | stat.S_IRUSR | stat.S_IXUSR)


def resolve_dep_path(
    dep: str,
    src_real: Path,
    rpaths: list[str],
    exec_dir: Path,
    fallback_lib_dirs: list[Path],
) -> Path:
    if not dep.startswith("@"):
        return Path(dep)

    if dep.startswith("@loader_path/"):
        rel = dep[len("@loader_path/") :]
        cand = src_real.parent / rel
        if cand.exists():
            return cand

    if dep.startswith("@executable_path/"):
        rel = dep[len("@executable_path/") :]
        cand = exec_dir / rel
        if cand.exists():
            return cand

    if dep.startswith("@rpath/"):
        rel = dep[len("@rpath/") :]
        search_dirs: list[Path] = []
        for rp in rpaths:
            if rp.startswith("@loader_path/"):
                search_dirs.append(src_real.parent / rp[len("@loader_path/") :])
            elif rp == "@loader_path":
                search_dirs.append(src_real.parent)
            elif rp.startswith("@executable_path/"):
                search_dirs.append(exec_dir / rp[len("@executable_path/") :])
            elif rp == "@executable_path":
                search_dirs.append(exec_dir)
            else:
                search_dirs.append(Path(rp))
        search_dirs.extend(fallback_lib_dirs)
        for d in search_dirs:
            cand = d / rel
            if cand.exists():
                return cand

    # Final fallback by basename inside known source lib dirs
    base = Path(dep).name
    for d in fallback_lib_dirs:
        cand = d / base
        if cand.exists():
            return cand

    raise FileNotFoundError(
        f"Could not resolve {dep} referenced by {src_real} (rpaths={rpaths}, fallbacks={fallback_lib_dirs})"
    )


def copy_ca_bundle(dest_root: Path, extra_ca_candidates: list[Path] | None = None) -> None:
    ssl_dir = dest_root / "etc" / "ssl"
    ssl_dir.mkdir(parents=True, exist_ok=True)
    candidates: list[Path] = []
    if extra_ca_candidates:
        candidates.extend(extra_ca_candidates)
    candidates.extend(Path(p) for p in CA_CANDIDATES)
    ca_src = next((p for p in candidates if p.is_file()), None)
    if ca_src is None:
        raise FileNotFoundError(f"No CA certificate bundle found in {candidates}")
    ca_dst = ssl_dir / "cert.pem"
    shutil.copy2(ca_src.resolve(), ca_dst)
    ca_dst.chmod(0o644)
    print(f"==> Copied CA bundle from {ca_src.resolve()} -> {ca_dst}")


def assert_iconv_and_non_ascii_paths(runtime_dest: Path, bin_dir: Path, lib_dir: Path) -> None:
    """Fail the bundle if svn cannot convert non-ASCII paths.

    Subversion asks APR to translate paths. APR can only do that when
    libaprutil was built with iconv. A library without iconv makes
    `svn diff` on a Chinese filename fail with E000022.
    """
    aprutil_libs = sorted(
        p for p in lib_dir.glob("libaprutil*.dylib") if p.is_file() and not p.is_symlink()
    )
    if not aprutil_libs:
        raise RuntimeError(f"Bundled libaprutil not found in {lib_dir}")

    for lib in aprutil_libs:
        deps = "\n".join(get_otool_deps(lib))
        # iconv_open is undefined in libaprutil because it comes from libiconv.
        # nm -U would hide it. GNU libiconv names the symbol libiconv_open.
        symbols = run(["nm", "-g", str(lib)]).stdout
        if "iconv" not in deps.lower() and "iconv_open" not in symbols:
            raise RuntimeError(
                f"{lib.name} was built without iconv, so svn cannot convert non-ASCII paths"
            )

    svn = bin_dir / "svn"
    svnadmin = bin_dir / "svnadmin"
    env = os.environ.copy()
    env["LC_ALL"] = "en_US.UTF-8"
    env["LANG"] = "en_US.UTF-8"
    env["LANGUAGE"] = "C"

    with tempfile.TemporaryDirectory(prefix="anchorsvn-utf8-") as tmp:
        root = Path(tmp)
        repo = root / "repo"
        wc = root / "wc"
        def run_svn(args: list[str]) -> None:
            result = subprocess.run(args, env=env, capture_output=True, text=True)
            if result.returncode != 0:
                raise RuntimeError(
                    "Bundled svn failed during the Chinese filename check:\n"
                    + " ".join(args)
                    + "\n"
                    + (result.stdout + result.stderr).strip()
                )

        run_svn([str(svnadmin), "create", str(repo)])
        run_svn([str(svn), "checkout", repo.resolve().as_uri(), str(wc)])
        target = wc / "说明.txt"
        target.write_text("第一行\n", encoding="utf-8")
        run_svn([str(svn), "add", str(target)])
        # svn may mark a newly added UTF-8 file as binary; force a text diff.
        run_svn([str(svn), "propset", "svn:mime-type", "text/plain", str(target)])
        run_svn([str(svn), "commit", "-m", "utf8", str(wc)])
        target.write_text("第二行\n", encoding="utf-8")
        diff = subprocess.run(
            [str(svn), "diff", "--force", "-x", "-U 999999", str(target)],
            env=env,
            capture_output=True,
            text=True,
        )
        combined = f"{diff.stdout}\n{diff.stderr}"
        if diff.returncode != 0 or "E000022" in combined or "unable to convert" in combined:
            raise RuntimeError(
                "Bundled svn failed to diff a Chinese filename:\n" + combined.strip()
            )
        if "第二行" not in diff.stdout:
            raise RuntimeError("Bundled svn diff did not include the Chinese file change:\n" + combined.strip())

    print(f"==> UTF-8 path check PASSED [{runtime_dest.name}]: Chinese filename diff works.")


def bundle_single_runtime(
    svn_input: Path,
    runtime_dest: Path,
    *,
    expected_arch: str | None = None,
) -> None:
    svn_real = svn_input.resolve()
    if not svn_real.is_file():
        raise FileNotFoundError(f"svn binary not found: {svn_input}")

    svnadmin_candidate = svn_real.parent / "svnadmin"
    if not svnadmin_candidate.is_file():
        alt = svn_input.parent / "svnadmin"
        if alt.is_file():
            svnadmin_candidate = alt.resolve()
        else:
            raise FileNotFoundError(f"Sibling svnadmin not found next to {svn_real}")
    svnadmin_real = svnadmin_candidate.resolve()

    if expected_arch:
        archs = get_archs(svn_real)
        if expected_arch not in archs:
            raise RuntimeError(
                f"Expected arch '{expected_arch}' in {svn_real}, found {archs}"
            )

    print(f"==> Bundling SVN runtime from: {svn_real}")
    print(f"==> Runtime destination:       {runtime_dest}")

    if runtime_dest.exists():
        shutil.rmtree(runtime_dest)
    bin_dir = runtime_dest / "bin"
    lib_dir = runtime_dest / "lib"
    bin_dir.mkdir(parents=True, exist_ok=True)
    lib_dir.mkdir(parents=True, exist_ok=True)

    # Infer prefix lib directory (works for both Homebrew and conda-forge)
    exec_dir = svn_real.parent
    prefix_dir = exec_dir.parent
    fallback_lib_dirs = [d for d in (prefix_dir / "lib", svn_input.parent.parent / "lib") if d.is_dir()]

    bin_targets: list[Path] = []
    for src, name in ((svn_real, "svn"), (svnadmin_real, "svnadmin")):
        dst = bin_dir / name
        shutil.copy2(src, dst)
        make_writable(dst)
        dst.chmod(0o755)
        bin_targets.append(dst)

    real_to_name: dict[Path, str] = {}
    symlinks: dict[str, str] = {}
    # dst_file -> list of (raw_dep_string, target_real_name)
    original_deps: dict[Path, list[tuple[str, str]]] = {}

    queue: deque[Path] = deque([svn_real, svnadmin_real])
    visited_sources: set[Path] = set()

    while queue:
        src_real = queue.popleft()
        if src_real in visited_sources:
            continue
        visited_sources.add(src_real)

        is_exec = src_real in (svn_real, svnadmin_real)
        if is_exec:
            dst_file = bin_dir / ("svn" if src_real == svn_real else "svnadmin")
        else:
            dst_file = lib_dir / real_to_name[src_real]

        deps = get_otool_deps(src_real)
        rpaths = get_rpaths(src_real)
        install_id = None if is_exec else get_install_id(src_real)
        rewrite_list: list[tuple[str, str]] = []

        for dep in deps:
            if is_system_dep(dep):
                continue
            if install_id and dep == install_id:
                continue

            dep_path = resolve_dep_path(dep, src_real, rpaths, exec_dir, fallback_lib_dirs)
            dep_real = dep_path.resolve()

            if dep_real == src_real:
                continue

            if dep_real not in real_to_name:
                target_name = dep_real.name
                if target_name in real_to_name.values():
                    raise RuntimeError(f"Duplicate library basename collision: {target_name}")
                real_to_name[dep_real] = target_name
                dst_lib = lib_dir / target_name
                shutil.copy2(dep_real, dst_lib)
                make_writable(dst_lib)
                dst_lib.chmod(0o755)
                queue.append(dep_real)

            target_name = real_to_name[dep_real]
            dep_name = Path(dep).name
            if dep_name != target_name:
                symlinks[dep_name] = target_name
            rewrite_list.append((dep, target_name))

        original_deps[dst_file] = rewrite_list

    for src_real, target_name in real_to_name.items():
        install_id = get_install_id(src_real)
        if install_id:
            id_name = Path(install_id).name
            if id_name != target_name:
                symlinks[id_name] = target_name

    # Rewrite executables
    for exe in bin_targets:
        args = ["install_name_tool"]
        for raw_dep, target_name in original_deps.get(exe, []):
            args.extend(["-change", raw_dep, f"@loader_path/../lib/{target_name}"])
        if len(args) > 1:
            args.append(str(exe))
            run(args)

    # Rewrite dylibs
    for src_real, target_name in real_to_name.items():
        dst_lib = lib_dir / target_name
        args = ["install_name_tool", "-id", f"@loader_path/{target_name}"]
        for raw_dep, dep_target_name in original_deps.get(dst_lib, []):
            args.extend(["-change", raw_dep, f"@loader_path/{dep_target_name}"])
        args.append(str(dst_lib))
        run(args)

    # Create alias symlinks
    for link_name, target_name in sorted(symlinks.items()):
        link_path = lib_dir / link_name
        if not link_path.exists() and not link_path.is_symlink():
            link_path.symlink_to(target_name)

    # Ad-hoc sign dylibs then executables (mandatory on arm64 after install_name_tool)
    real_dylibs = sorted(lib_dir / name for name in real_to_name.values())
    for item in real_dylibs + bin_targets:
        run(["codesign", "--force", "--sign", "-", str(item)])

    # Post-bundle assertion: ZERO forbidden external paths or unresolved @rpath
    violations: list[str] = []
    for item in bin_targets + real_dylibs:
        for dep in get_otool_deps(item):
            if is_system_dep(dep):
                continue
            if dep.startswith("@rpath/") or dep.startswith("@executable_path/"):
                violations.append(f"{item.name} -> {dep} (unresolved relative path)")
            elif dep.startswith(FORBIDDEN_PREFIXES) or any(s in dep.lower() for s in FORBIDDEN_SUBSTRINGS):
                violations.append(f"{item.name} -> {dep} (external path)")
    if violations:
        print("ERROR: External/unresolved library references remain:", file=sys.stderr)
        for v in violations:
            print(f"  {v}", file=sys.stderr)
        sys.exit(1)

    total_bytes = sum(
        p.stat().st_size for p in runtime_dest.rglob("*") if p.is_file() and not p.is_symlink()
    )
    print(
        f"==> Bundled [{expected_arch or 'single'}] {len(bin_targets)} executables, "
        f"{len(real_dylibs)} dylibs, {len(symlinks)} symlinks ({total_bytes / 1024 / 1024:.2f} MB)"
    )
    print(f"==> Verification PASSED [{expected_arch or 'single'}]: 0 external or unresolved @rpath refs.")
    assert_iconv_and_non_ascii_paths(runtime_dest, bin_dir, lib_dir)


def main() -> int:
    parser = argparse.ArgumentParser(description="Bundle relocatable SVN runtime(s) for macOS")
    parser.add_argument("--svn", help="Path to source svn binary (single-arch mode)")
    parser.add_argument("--svn-arm64", help="Path to arm64 svn binary (universal mode)")
    parser.add_argument("--svn-x86_64", help="Path to x86_64 svn binary (universal mode)")
    parser.add_argument("--dest", help="Staging destination directory")
    parser.add_argument("--app", help="Path to AnchorSVN.app (installs to Contents/Resources/svn)")
    args = parser.parse_args()

    if not args.dest and not args.app:
        parser.error("Provide at least one of --dest or --app")

    root_dest = Path(args.dest) if args.dest else Path(args.app) / "Contents" / "Resources" / "svn"
    if args.app and not Path(args.app).is_dir():
        raise FileNotFoundError(f"App bundle directory not found: {args.app}")

    universal_mode = bool(args.svn_arm64 or args.svn_x86_64)
    if universal_mode:
        if not (args.svn_arm64 and args.svn_x86_64):
            parser.error("Universal mode requires BOTH --svn-arm64 and --svn-x86_64")
        if root_dest.exists():
            shutil.rmtree(root_dest)
        root_dest.mkdir(parents=True, exist_ok=True)
        bundle_single_runtime(Path(args.svn_arm64), root_dest / "arm64", expected_arch="arm64")
        bundle_single_runtime(Path(args.svn_x86_64), root_dest / "x86_64", expected_arch="x86_64")
        extra_ca = [
            Path(args.svn_x86_64).resolve().parent.parent / "ssl" / "cert.pem",
            Path(args.svn_x86_64).resolve().parent.parent / "ssl" / "cacert.pem",
        ]
        copy_ca_bundle(root_dest, extra_ca_candidates=extra_ca)
    else:
        svn_src = Path(args.svn) if args.svn else find_default_svn()
        if root_dest.exists():
            shutil.rmtree(root_dest)
        root_dest.mkdir(parents=True, exist_ok=True)
        bundle_single_runtime(svn_src, root_dest)
        extra_ca = [
            svn_src.resolve().parent.parent / "ssl" / "cert.pem",
            svn_src.resolve().parent.parent / "ssl" / "cacert.pem",
        ]
        copy_ca_bundle(root_dest, extra_ca_candidates=extra_ca)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
