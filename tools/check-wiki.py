#!/usr/bin/env python3
"""Check whether each device display name has a page on the Stationeers wiki.

Reads device prefabs (with a logic body) from src/game/devices.solder -- the
set src/service/gamedocs.ts links to the wiki by display name -- deduplicates
by name, and HEADs the wiki's canonical ("nice") URL directly, so the
index.php -> nice-URL 301 hop never happens.

Usage:
    python3 tools/check-wiki.py [--refresh] [--names "Gas Sensor,..."]
                                [--limit N] [--source PATH] [--out PATH]
                                [--delay SECONDS]

Output is a CSV with columns name,url,found (found: true/false/unknown),
flushed row by row. Re-running resumes from the existing CSV: resolved
titles are skipped, unknown ones retried, unless --refresh is given.
Exit code is non-zero if any title is missing or unknown.
"""

import argparse
import csv
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

WIKI_BASE = "https://stationeers-wiki.com"
USER_AGENT = "solder-wiki-check/0.1 (local device-link audit; python urllib)"
TIMEOUT = 15
MAX_ATTEMPTS = 3
MAX_CONSECUTIVE_FAILURES = 20

# prefab <Prefab> "<Display Name>" { ... } -- a body marks a device (logic).
DEVICE_RE = re.compile(r'^prefab\s+(\S+)\s+"([^"]*)"\s*\{', re.MULTILINE)


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow redirects: a 3xx is recorded, not chased."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirectHandler)


def device_names(source: Path) -> tuple[list[str], dict[str, list[str]]]:
    """Unique display names in file order, mapped back to their prefabs."""
    prefabs_by_name: dict[str, list[str]] = {}
    for prefab, name in DEVICE_RE.findall(source.read_text(encoding="utf-8")):
        prefabs_by_name.setdefault(name, []).append(prefab)
    return list(prefabs_by_name), prefabs_by_name


def wiki_url(name: str) -> str:
    """Canonical wiki URL for a title: spaces to _, '/' to %2F, () kept."""
    title = urllib.parse.quote(name.replace(" ", "_"), safe="()_-")
    return f"{WIKI_BASE}/{title}"


def retry_after_seconds(headers) -> float | None:
    raw = headers.get("Retry-After") if headers else None
    if raw is None:
        return None
    try:
        return float(raw)
    except ValueError:
        return None  # HTTP-date form: fall back to exponential backoff


def check_title(name: str) -> tuple[str, int | None, str | None]:
    """Return (found, http_status, location) for one title.

    found is "true", "false" (404 only) or "unknown" (anything else,
    after retries) -- unknown is never reported as missing.
    """
    url = wiki_url(name)
    backoff = 1.0
    for attempt in range(1, MAX_ATTEMPTS + 1):
        status: int | None = None
        headers = None
        try:
            req = urllib.request.Request(
                url, method="HEAD", headers={"User-Agent": USER_AGENT}
            )
            with OPENER.open(req, timeout=TIMEOUT) as response:
                status = response.status
                headers = response.headers
        except urllib.error.HTTPError as e:
            status, headers = e.code, e.headers
        except (urllib.error.URLError, TimeoutError, OSError):
            status = None

        if status is not None:
            if status == 200:
                return "true", status, None
            if status == 404:
                return "false", status, None
            if 300 <= status < 400:
                return "true", status, (headers.get("Location") if headers else None)

        if attempt < MAX_ATTEMPTS:
            wait = retry_after_seconds(headers) or backoff
            time.sleep(min(wait, 60.0))
            backoff *= 2
    return "unknown", status, None


def load_existing(out: Path) -> dict[str, str]:
    """Resolved (true/false) results from a previous run, keyed by name."""
    resolved: dict[str, str] = {}
    if not out.exists():
        return resolved
    with out.open(newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            if row.get("found") in ("true", "false"):
                resolved[row["name"]] = row["found"]
    return resolved


def rewrite_csv(out: Path, rows: list[list[str]]) -> None:
    with out.open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["name", "url", "found"])
        writer.writerows(rows)


def append_row(out: Path, row: list[str]) -> None:
    with out.open("a", newline="", encoding="utf-8") as f:
        csv.writer(f).writerow(row)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--source", type=Path, default=Path("src/game/devices.solder"))
    parser.add_argument("--out", type=Path, default=Path("wiki-check.csv"))
    parser.add_argument("--delay", type=float, default=0.3,
                        help="seconds between requests (default 0.3)")
    parser.add_argument("--refresh", action="store_true",
                        help="ignore existing CSV results and re-check everything")
    parser.add_argument("--names", help="comma-separated titles to check (smoke test)")
    parser.add_argument("--limit", type=int, help="check at most N titles")
    args = parser.parse_args(argv)

    names, prefabs_by_name = device_names(args.source)
    if args.names is not None:
        wanted = [n.strip() for n in args.names.split(",") if n.strip()]
        missing = [n for n in wanted if n not in prefabs_by_name]
        if missing:
            print(f"not device names in {args.source}: {', '.join(missing)}", file=sys.stderr)
            return 2
        names = wanted
    if args.limit is not None:
        names = names[: args.limit]
    full_run = args.names is None and args.limit is None

    done: dict[str, str] = {} if args.refresh else load_existing(args.out)
    # A filtered run must not clobber a full CSV it resumes from; only
    # --refresh (or a missing file) starts the output over.
    if args.refresh or not args.out.exists():
        rewrite_csv(args.out, [])
    elif done:
        print(f"resuming: {len(done)} titles already resolved in {args.out}")

    results: dict[str, str] = {name: done[name] for name in names if name in done}
    requests = 0
    redirected: list[str] = []
    consecutive_failures = 0
    aborted = False

    for index, name in enumerate(names, 1):
        if name in done:
            results[name] = done[name]
            continue

        requests += 1
        found, status, location = check_title(name)
        results[name] = found
        if location:
            redirected.append(f"{name} -> {urllib.parse.urljoin(WIKI_BASE, location)}")
        append_row(args.out, [name, wiki_url(name), found])
        print(f"[{index}/{len(names)}] {name}: {found}"
              + (f" (HTTP {status})" if status is not None else ""), flush=True)

        if found == "unknown":
            consecutive_failures += 1
            if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                print(f"aborting after {consecutive_failures} consecutive failures "
                      f"(HTTP {status}); progress is saved in {args.out}, re-run to resume",
                      file=sys.stderr)
                aborted = True
                break
        else:
            consecutive_failures = 0
        if index < len(names):
            time.sleep(args.delay)

    # Final rewrite deduplicates rows appended during the run (retried
    # unknowns) and, for filtered runs, preserves resolved titles that
    # were not selected this time.
    all_names = device_names(args.source)[0]
    verdict = lambda n: results.get(n, done.get(n, "unknown"))  # noqa: E731
    if full_run:
        rows = [[name, wiki_url(name), verdict(name)] for name in all_names]
    else:
        keep = set(names) | set(done)
        rows = [[name, wiki_url(name), verdict(name)] for name in all_names if name in keep]
    rewrite_csv(args.out, rows)

    counts = {v: sum(1 for n in names if verdict(n) == v) for v in ("true", "false", "unknown")}
    print(f"\nchecked {len(names)} titles ({requests} checked live, retries excluded): "
          f"{counts['true']} found, {counts['false']} missing, {counts['unknown']} unknown")
    for line in redirected:
        print(f"redirect: {line}")
    missing_names = [n for n in names if verdict(n) == "false"]
    if missing_names:
        print("missing pages:")
        for name in missing_names:
            print(f"  {name} ({wiki_url(name)})")
    unknown_names = [n for n in names if verdict(n) == "unknown"]
    if unknown_names:
        print(f"unknown (re-run to retry): {', '.join(unknown_names)}")

    return 1 if (aborted or counts["false"] or counts["unknown"]) else 0


if __name__ == "__main__":
    sys.exit(main())
