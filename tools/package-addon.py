#!/usr/bin/env python3
"""Pack or verify the Firefox add-on ZIP; source-only files are excluded."""

from argparse import ArgumentParser
from pathlib import Path
import posixpath
import re
import stat
from urllib.parse import unquote, urlsplit
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
DOCUMENTS = ("README.md", "RELEASE_NOTES.md", "PRIVACY.md", "SECURITY.md")
FILES = tuple(sorted((
    *DOCUMENTS, "LICENSE", "manifest.json", "content.js", "launcher.js",
    "rules-editor.js", "sidebar.css", "sidebar.html", "sidebar.js", "site-rules.js",
    *(f"_locales/{code}/messages.json" for code in
      ("de", "en", "es", "fr", "ja", "ko", "zh_CN", "zh_TW")),
    *(f"icons/icon-{size}.png" for size in (16, 32, 48, 96)),
)))
# Inline Markdown links (including images), reference definitions, and raw HTML links.
DEST = r"(?:<([^>\n]+)>|([^\s<>]+?))"
INLINE = re.compile(r"\]\(\s*" + DEST + r"""(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)""")
REFERENCE = re.compile(r"^[ \t]{0,3}\[[^]\n]+\]:[ \t]*" + DEST + r"(?=[ \t]|$)", re.M)
HTML = re.compile(r"""<(?:a|img)\b[^>]*?\b(?:href|src)\s*=\s*(?:"([^"]+)"|'([^']+)')""", re.I)


FENCE = re.compile(r"^[ ]{0,3}(?P<mark>`{3,}|~{3,})(?P<tail>.*)$")
CODE_SPAN = re.compile(r"(?<!`)(?P<mark>`+)(?!`).*?(?<!`)(?P=mark)(?!`)", re.S)


def prose(text):
    marker = None
    lines = []
    for line in text.splitlines(keepends=True):
        fence = FENCE.match(line)
        if marker is None:
            if fence:
                marker = fence["mark"]
                lines.append("\n")
            else:
                lines.append(line)
        else:
            if (fence and fence["mark"].startswith(marker)
                    and not fence["tail"].strip()):
                marker = None
            lines.append("\n")
    return CODE_SPAN.sub("", "".join(lines))


def validate_doc_links(files):
    relative = 0
    for name in DOCUMENTS:
        doc = prose(files[name].decode("utf-8"))
        for pattern in (INLINE, REFERENCE, HTML):
            for match in pattern.finditer(doc):
                target = next(value for value in match.groups() if value is not None)
                components = urlsplit(target)
                if components.scheme or components.netloc or not components.path:
                    continue
                member = posixpath.normpath(posixpath.join(
                    posixpath.dirname(name), unquote(components.path)
                ))
                if member not in files:
                    raise ValueError(f"{name}: missing packaged relative link target {target!r}")
                relative += 1
    return relative


def read_sources():
    result = {}
    for name in FILES:
        source = ROOT / name
        if not source.is_file() or source.resolve() != source:
            raise ValueError(f"missing or unsafe source: {name}")
        result[name] = source.read_bytes()
    return result


def write_package(path, files):
    validate_doc_links(files)
    with ZipFile(path, "x") as archive:
        for name, payload in files.items():
            info = ZipInfo(name, (2026, 12, 19, 0, 0, 0))
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(info, payload, compress_type=ZIP_DEFLATED, compresslevel=9)


def verify_package(path, files):
    with ZipFile(path) as archive:
        names = archive.namelist()
        if names != list(files):
            raise ValueError("ZIP entry list differs from the ordered package allowlist")
        bad = archive.testzip()
        if bad is not None:
            raise ValueError(f"bad CRC for {bad}")
        packaged = {}
        for name, payload in files.items():
            packaged[name] = archive.read(name)
            if packaged[name] != payload:
                raise ValueError(f"packaged content differs from source: {name}")
    return validate_doc_links(packaged)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("zip", type=Path)
    parser.add_argument("--verify", action="store_true", help="only verify an existing ZIP")
    args = parser.parse_args()
    try:
        files = read_sources()
        if not args.verify:
            write_package(args.zip, files)
        links = verify_package(args.zip, files)
    except (OSError, ValueError, BadZipFile) as exc:
        parser.exit(1, f"{exc}\n")
    print(f"Verified {len(files)} exact entries and CRCs; {links} packaged relative links resolve.")


if __name__ == "__main__":
    main()
