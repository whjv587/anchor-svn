#!/usr/bin/env python3
"""Bundle a self-contained, relocatable Subversion (svn + svnadmin) runtime for macOS.

Copies svn, svnadmin, all transitive non-system Mach-O dylibs, and a CA cert bundle
into <dest>/bin, <dest>/lib, and <dest>/etc/ssl/cert.pem, rewrites load commands to
@loader_path, ad-hoc signs all Mach-O files, and verifies zero external Homebrew/local
dylib references remain.
"""

from __future__ import annotations

import argparse
import os
import shutil
import stat
import subprocess
import sys
from collections import deque
from pathlib import Path

SYSTEM_PREFIXES = ("/usr/lib/", "/System/")
FORBIDDEN_PREFIXES = ("/opt/homebrew/", "/usr/local/", "/opt/local/")
CA_CANDIDATES = (
    "/opt/homebrew/etc/ca-certificates/cert.pem",
    "/opt/homebrew/etc/openssl@4/cert.pem",
    "/opt/homebrew/etc/openssl@3/cert.pem",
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


def get_install_id(dylib_path: Path) -> str | None:
    res = run(["otool", "-D", str(dylib_path)])
    lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
    if len(lines) >= 2:
        return lines[1]
    return None


def make_writable(path: Path) -> None:
    mode = path.stat().st_mode
    path.chmod(mode | stat.S_IWUSR | stat.S_IRUSR | stat.S_IXUSR)


def bundle_svn(svn_input: Path, dest: Path) -> None:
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

    print(f"==> Bundling SVN from: {svn_real}")
    print(f"==> Destination:       {dest}")

    if dest.exists():
        shutil.rmtree(dest)
    bin_dir = dest / "bin"
    lib_dir = dest / "lib"
    ssl_dir = dest / "etc" / "ssl"
    bin_dir.mkdir(parents=True, exist_ok=True)
    lib_dir.mkdir(parents=True, exist_ok=True)
    ssl_dir.mkdir(parents=True, exist_ok=True)

    # Copy executables
    bin_targets: list[Path] = []
    for src, name in ((svn_real, "svn"), (svnadmin_real, "svnadmin")):
        dst = bin_dir / name
        shutil.copy2(src, dst)
        make_writable(dst)
        dst.chmod(0o755)
        bin_targets.append(dst)

    # Walk transitive non-system dylib graph
    # Map realpath -> copied filename in lib_dir
    real_to_name: dict[Path, str] = {}
    # Map symlink alias name -> target real filename
    symlinks: dict[str, str] = {}
    # Keep original deps per copied Mach-O path for rewriting
    original_deps: dict[Path, list[str]] = {}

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
            dst_name = real_to_name[src_real]
            dst_file = lib_dir / dst_name

        deps = get_otool_deps(src_real)
        install_id = None if is_exec else get_install_id(src_real)
        rewrite_list: list[str] = []

        for dep in deps:
            if is_system_dep(dep):
                continue
            if install_id and dep == install_id:
                continue
            if dep.startswith("@"):
                raise RuntimeError(f"Unsupported @-relative dependency in {src_real}: {dep}")

            dep_path = Path(dep)
            if not dep_path.exists():
                raise FileNotFoundError(f"Missing dependency {dep} referenced by {src_real}")
            dep_real = dep_path.resolve()

            # Skip self-reference by realpath
            if dep_real == src_real:
                continue

            if dep_real not in real_to_name:
                target_name = dep_real.name
                # Avoid rare name collisions
                if target_name in real_to_name.values():
                    raise RuntimeError(f"Duplicate library basename collision: {target_name}")
                real_to_name[dep_real] = target_name
                dst_lib = lib_dir / target_name
                shutil.copy2(dep_real, dst_lib)
                make_writable(dst_lib)
                dst_lib.chmod(0o755)
                queue.append(dep_real)

            target_name = real_to_name[dep_real]
            if dep_path.name != target_name:
                symlinks[dep_path.name] = target_name
            rewrite_list.append(dep)

        original_deps[dst_file] = rewrite_list

    # Also check install_id alias for each dylib
    for src_real, target_name in real_to_name.items():
        install_id = get_install_id(src_real)
        if install_id and not install_id.startswith("@"):
            id_name = Path(install_id).name
            if id_name != target_name:
                symlinks[id_name] = target_name

    # Rewrite load commands in executables
    for exe in bin_targets:
        args = ["install_name_tool"]
        for dep in original_deps.get(exe, []):
            dep_real_name = real_to_name[Path(dep).resolve()]
            args.extend(["-change", dep, f"@loader_path/../lib/{dep_real_name}"])
        if len(args) > 1:
            args.append(str(exe))
            run(args)

    # Rewrite load commands and install IDs in bundled dylibs
    for src_real, target_name in real_to_name.items():
        dst_lib = lib_dir / target_name
        args = ["install_name_tool", "-id", f"@loader_path/{target_name}"]
        for dep in original_deps.get(dst_lib, []):
            dep_real_name = real_to_name[Path(dep).resolve()]
            args.extend(["-change", dep, f"@loader_path/{dep_real_name}"])
        args.append(str(dst_lib))
        run(args)

    # Create relative symlinks in lib_dir for alias sonames
    for link_name, target_name in sorted(symlinks.items()):
        link_path = lib_dir / link_name
        if not link_path.exists() and not link_path.is_symlink():
            link_path.symlink_to(target_name)

    # Copy CA certificate bundle
    ca_src = next((Path(p) for p in CA_CANDIDATES if Path(p).is_file()), None)
    if ca_src is None:
        raise FileNotFoundError(f"No CA certificate bundle found in {CA_CANDIDATES}")
    ca_dst = ssl_dir / "cert.pem"
    shutil.copy2(ca_src.resolve(), ca_dst)
    ca_dst.chmod(0o644)
    print(f"==> Copied CA bundle from {ca_src.resolve()} -> {ca_dst}")

    # Ad-hoc sign all real dylibs first, then executables (required on arm64)
    real_dylibs = sorted(lib_dir / name for name in real_to_name.values())
    for item in real_dylibs + bin_targets:
        run(["codesign", "--force", "--sign", "-", str(item)])

    # Post-bundle assertion: ZERO forbidden external references
    violations: list[str] = []
    for item in bin_targets + real_dylibs:
        for dep in get_otool_deps(item):
            if dep.startswith(FORBIDDEN_PREFIXES):
                violations.append(f"{item.name} -> {dep}")
    if violations:
        print("ERROR: External non-system library references remain:", file=sys.stderr)
        for v in violations:
            print(f"  {v}", file=sys.stderr)
        sys.exit(1)

    total_bytes = sum(
        p.stat().st_size for p in dest.rglob("*") if p.is_file() and not p.is_symlink()
    )
    print(
        f"==> Bundled {len(bin_targets)} executables, {len(real_dylibs)} dylibs, "
        f"{len(symlinks)} symlinks, 1 cert bundle ({total_bytes / 1024 / 1024:.2f} MB)"
    )
    print("==> Verification PASSED: 0 external /opt/homebrew or /usr/local references.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Bundle relocatable SVN runtime for macOS")
    parser.add_argument("--svn", help="Path to source svn binary")
    parser.add_argument("--dest", help="Staging destination directory")
    parser.add_argument("--app", help="Path to AnchorSVN.app bundle (installs to Contents/Resources/svn)")
    args = parser.parse_args()

    if not args.dest and not args.app:
        parser.error("Provide at least one of --dest or --app")

    svn_src = Path(args.svn) if args.svn else find_default_svn()

    if args.dest:
        bundle_svn(svn_src, Path(args.dest))
    if args.app:
        app_path = Path(args.app)
        if not app_path.is_dir():
            raise FileNotFoundError(f"App bundle directory not found: {app_path}")
        dest = app_path / "Contents" / "Resources" / "svn"
        bundle_svn(svn_src, dest)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
