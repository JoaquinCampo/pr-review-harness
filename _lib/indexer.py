#!/usr/bin/env python3
"""
Symbol-level indexer for the PR review harness.

Usage:
    python3 indexer.py <repo_path> <base_sha> <head_sha> <out_json>

Produces a Manifest JSON with:
  - symbolChanges: per-symbol added/removed/modified at function/class scope
  - publicApiDelta: subset of symbolChanges that are public (no leading underscore,
                    declared at module or class top level)
  - callerGraph: grep-based caller edges for changed symbols
  - typeImpact: callers whose annotations reference a changed class
  - migrations: alembic versions touched
  - deletedTests: deleted files matching test patterns
  - newDeps / removedDeps: pyproject.toml + requirements*.txt diff
  - files: per-file additions/deletions/status

Stdlib only. No jedi: caller graph uses git grep across the worktree, which is
robust to broken imports and faster on large repos.
"""

from __future__ import annotations

import ast
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any


# ---------- git helpers ----------

def git(repo: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        capture_output=True,
        text=True,
        check=False,
    )
    return res.stdout if res.returncode == 0 else ""


def list_changed_files(repo: Path, base: str, head: str) -> list[tuple[str, str]]:
    """Returns [(status_letter, path), ...] using git diff --name-status."""
    out = git(repo, "diff", "--name-status", "-M", f"{base}..{head}")
    pairs: list[tuple[str, str]] = []
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        status = parts[0][0]
        path = parts[-1]
        pairs.append((status, path))
    return pairs


def file_at(repo: Path, sha: str, path: str) -> str | None:
    res = subprocess.run(
        ["git", "show", f"{sha}:{path}"],
        cwd=str(repo),
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return None
    return res.stdout


def numstat(repo: Path, base: str, head: str) -> dict[str, tuple[int, int]]:
    out = git(repo, "diff", "--numstat", f"{base}..{head}")
    counts: dict[str, tuple[int, int]] = {}
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        add_s, del_s, path = parts[0], parts[1], parts[-1]
        try:
            counts[path] = (int(add_s) if add_s != "-" else 0, int(del_s) if del_s != "-" else 0)
        except ValueError:
            counts[path] = (0, 0)
    return counts


# ---------- AST symbol extraction ----------

@dataclass(frozen=True)
class Symbol:
    name: str  # dotted within file, e.g. "MyClass.do_thing"
    kind: str  # "function" | "method" | "class" | "constant"
    signature: str
    public: bool
    annotations: tuple[str, ...]  # type annotations referenced by this symbol


def extract_symbols(src: str) -> dict[str, Symbol]:
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return {}
    out: dict[str, Symbol] = {}
    _walk(tree, out, parent_path=())
    return out


def _walk(node: ast.AST, out: dict[str, Symbol], parent_path: tuple[str, ...]) -> None:
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name = ".".join(parent_path + (child.name,))
            kind = "method" if parent_path else "function"
            sig = _signature(child)
            anns = _annotations(child)
            out[name] = Symbol(
                name=name,
                kind=kind,
                signature=sig,
                public=_is_public(child.name) and (not parent_path or _is_public(parent_path[0])),
                annotations=anns,
            )
        elif isinstance(child, ast.ClassDef):
            name = ".".join(parent_path + (child.name,))
            sig = f"class {child.name}({', '.join(ast.unparse(b) for b in child.bases)})"
            out[name] = Symbol(
                name=name,
                kind="class",
                signature=sig,
                public=_is_public(child.name),
                annotations=tuple(),
            )
            _walk(child, out, parent_path + (child.name,))
        elif isinstance(child, ast.Assign):
            for t in child.targets:
                if isinstance(t, ast.Name) and t.id.isupper():
                    name = ".".join(parent_path + (t.id,))
                    out[name] = Symbol(
                        name=name,
                        kind="constant",
                        signature=f"{t.id} = ...",
                        public=_is_public(t.id),
                        annotations=tuple(),
                    )


def _signature(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> str:
    try:
        return f"def {fn.name}{ast.unparse(fn.args)}" + (
            f" -> {ast.unparse(fn.returns)}" if fn.returns else ""
        )
    except Exception:
        return f"def {fn.name}(...)"


def _annotations(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> tuple[str, ...]:
    anns: list[str] = []
    try:
        for arg in fn.args.args + fn.args.kwonlyargs:
            if arg.annotation is not None:
                anns.append(ast.unparse(arg.annotation))
        if fn.returns is not None:
            anns.append(ast.unparse(fn.returns))
    except Exception:
        pass
    return tuple(anns)


def _is_public(name: str) -> bool:
    return not name.startswith("_")


# ---------- alembic migration detection ----------

def detect_alembic(repo: Path, head: str, paths: list[str]) -> list[dict[str, str | None]]:
    out: list[dict[str, str | None]] = []
    for path in paths:
        if not re.search(r"(?:alembic|migrations)/versions/[^/]+\.py$", path):
            continue
        src = file_at(repo, head, path) or ""
        rev = _extract_assign(src, "revision")
        down = _extract_assign(src, "down_revision")
        out.append({"file": path, "revision": rev, "downRevision": down})
    return out


def _extract_assign(src: str, name: str) -> str | None:
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return None
    for n in ast.walk(tree):
        if (
            isinstance(n, ast.Assign)
            and len(n.targets) == 1
            and isinstance(n.targets[0], ast.Name)
            and n.targets[0].id == name
            and isinstance(n.value, ast.Constant)
        ):
            return str(n.value.value)
    return None


# ---------- dependency parsing ----------

DEP_FILES = ("pyproject.toml", "setup.cfg", "Pipfile")
REQUIREMENTS = re.compile(r"requirements.*\.txt$")


def detect_dep_changes(
    repo: Path, base: str, head: str, paths: list[str]
) -> tuple[list[str], list[str]]:
    new_deps: list[str] = []
    removed_deps: list[str] = []
    for path in paths:
        is_dep = path in DEP_FILES or REQUIREMENTS.search(path)
        if not is_dep:
            continue
        before = _parse_deps(file_at(repo, base, path) or "")
        after = _parse_deps(file_at(repo, head, path) or "")
        for d in after - before:
            new_deps.append(d)
        for d in before - after:
            removed_deps.append(d)
    return new_deps, removed_deps


_DEP_LINE = re.compile(r"^\s*([a-zA-Z0-9_.\-]+)\s*[=<>~!@^\"\[]")


def _parse_deps(src: str) -> set[str]:
    if not src:
        return set()
    out: set[str] = set()
    for raw in src.splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        m = _DEP_LINE.match(s)
        if not m:
            continue
        name = m.group(1).lower()
        if name in {"name", "version", "description", "license", "authors", "python", "readme"}:
            continue
        out.add(name)
    return out


# ---------- caller graph (grep-based) ----------

def caller_graph(
    repo: Path, changed_symbols: dict[str, dict[str, Any]]
) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    """For each changed symbol's leaf name, grep the worktree for usages and
    record edges from any caller to the target. Skip the declaring file itself.
    Also returns type-impact rows where a class name appears in an annotation
    position elsewhere.
    """
    edges: list[dict[str, str]] = []
    type_impact: list[dict[str, str]] = []
    seen: set[tuple[str, str, str]] = set()
    for sym_name, info in changed_symbols.items():
        leaf = sym_name.split(".")[-1]
        if not leaf or leaf.startswith("__"):
            continue
        declaring_file = info["file"]
        is_method = info["kind"] == "method"
        # \b<leaf>\b finds bare references. Skip the declaring file.
        # `git grep -n -w` gives word-boundary line matches efficiently.
        out = git(repo, "grep", "-n", "-w", "--", leaf, "--", "*.py")
        for line in out.splitlines():
            m = re.match(r"^([^:]+):(\d+):(.*)$", line)
            if not m:
                continue
            file_path, line_no_s, snippet = m.group(1), m.group(2), m.group(3)
            if file_path == declaring_file:
                continue
            # Methods are accessed via attribute; require `.leaf` somewhere
            # on the line to filter out unrelated identifiers that happen to
            # share the same leaf name.
            if is_method and not re.search(rf"\.{re.escape(leaf)}\b", snippet):
                continue
            line_no = int(line_no_s)
            caller = _enclosing_symbol(repo, file_path, line_no)
            edge_key = (file_path, caller, leaf)
            if edge_key in seen:
                continue
            seen.add(edge_key)
            edges.append(
                {
                    "caller": caller,
                    "callerFile": file_path,
                    "target": leaf,
                    "targetFile": declaring_file,
                }
            )
            if info["kind"] == "class" and _looks_like_annotation(snippet, leaf):
                type_impact.append(
                    {
                        "file": file_path,
                        "symbol": caller,
                        "reason": f"references class {leaf} at line {line_no}",
                    }
                )
    return edges, type_impact


_ANNOTATION_HINT = re.compile(r":\s*[A-Za-z_][\w\.]*\b|-\s*>|->|\bdef\b.*:")


def _looks_like_annotation(snippet: str, leaf: str) -> bool:
    # Heuristic: `: Leaf` or `-> Leaf` somewhere in the line.
    if re.search(rf":\s*{re.escape(leaf)}\b", snippet):
        return True
    if re.search(rf"->\s*{re.escape(leaf)}\b", snippet):
        return True
    return False


_DEF_LINE = re.compile(r"^\s*(?:async\s+)?def\s+(\w+)|^\s*class\s+(\w+)")


def _enclosing_symbol(repo: Path, file_path: str, line_no: int) -> str:
    """Walk backwards from line_no to find the nearest enclosing def/class."""
    abs_path = repo / file_path
    try:
        lines = abs_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return "(module)"
    enclosing: list[tuple[int, str]] = []
    for idx, line in enumerate(lines[:line_no], start=1):
        m = _DEF_LINE.match(line)
        if not m:
            continue
        name = m.group(1) or m.group(2)
        indent = len(line) - len(line.lstrip())
        while enclosing and enclosing[-1][0] >= indent:
            enclosing.pop()
        enclosing.append((indent, name))
    return ".".join(n for _, n in enclosing) or "(module)"


# ---------- main ----------

def main() -> int:
    if len(sys.argv) != 5:
        print("usage: indexer.py <repo_path> <base_sha> <head_sha> <out_json>", file=sys.stderr)
        return 2

    repo = Path(sys.argv[1]).resolve()
    base, head = sys.argv[2], sys.argv[3]
    out_json = Path(sys.argv[4]).resolve()

    changed = list_changed_files(repo, base, head)
    counts = numstat(repo, base, head)

    files_out: list[dict[str, Any]] = []
    py_changed: list[tuple[str, str]] = []
    deleted_tests: list[str] = []
    all_paths: list[str] = []
    for status, path in changed:
        all_paths.append(path)
        add, dele = counts.get(path, (0, 0))
        status_label = {
            "A": "added",
            "M": "modified",
            "D": "removed",
            "R": "renamed",
            "C": "renamed",
            "T": "modified",
        }.get(status, "modified")
        files_out.append(
            {"path": path, "added": add, "deleted": dele, "status": status_label}
        )
        if path.endswith(".py"):
            py_changed.append((status, path))
        if status == "D" and re.search(r"(^|/)tests?/.*\.py$|(^|/)test_.*\.py$|_test\.py$", path):
            deleted_tests.append(path)

    symbol_changes: list[dict[str, Any]] = []
    public_api_delta: list[dict[str, Any]] = []
    changed_symbol_index: dict[str, dict[str, Any]] = {}

    for status, path in py_changed:
        before_src = file_at(repo, base, path) or ""
        after_src = file_at(repo, head, path) or ""
        before_syms = extract_symbols(before_src)
        after_syms = extract_symbols(after_src)
        before_names = set(before_syms)
        after_names = set(after_syms)
        for added_name in after_names - before_names:
            s = after_syms[added_name]
            row = _sym_row(path, s, "added", before_sig=None, after_sig=s.signature)
            symbol_changes.append(row)
            if s.public:
                public_api_delta.append(row)
            changed_symbol_index[s.name] = {"file": path, "kind": s.kind}
        for removed_name in before_names - after_names:
            s = before_syms[removed_name]
            row = _sym_row(path, s, "removed", before_sig=s.signature, after_sig=None)
            symbol_changes.append(row)
            if s.public:
                public_api_delta.append(row)
            changed_symbol_index[s.name] = {"file": path, "kind": s.kind}
        for shared in after_names & before_names:
            a, b = after_syms[shared], before_syms[shared]
            if a.signature != b.signature:
                row = _sym_row(path, a, "modified", before_sig=b.signature, after_sig=a.signature)
                symbol_changes.append(row)
                if a.public:
                    public_api_delta.append(row)
                changed_symbol_index[a.name] = {"file": path, "kind": a.kind}

    migrations = detect_alembic(repo, head, all_paths)
    new_deps, removed_deps = detect_dep_changes(repo, base, head, all_paths)
    edges, type_impact = caller_graph(repo, changed_symbol_index)

    manifest = {
        "symbolChanges": symbol_changes,
        "callerGraph": edges,
        "publicApiDelta": public_api_delta,
        "typeImpact": type_impact,
        "migrations": migrations,
        "deletedTests": deleted_tests,
        "newDeps": sorted(new_deps),
        "removedDeps": sorted(removed_deps),
        "files": files_out,
    }
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(manifest, indent=2))
    return 0


def _sym_row(
    file: str, s: Symbol, change: str, before_sig: str | None, after_sig: str | None
) -> dict[str, Any]:
    return {
        "file": file,
        "symbol": s.name,
        "kind": s.kind,
        "change": change,
        "isPublic": s.public,
        "signatureBefore": before_sig,
        "signatureAfter": after_sig,
    }


if __name__ == "__main__":
    sys.exit(main())
