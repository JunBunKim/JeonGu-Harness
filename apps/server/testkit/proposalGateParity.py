"""Runs fixtures through the pinned T3 Setup proposal_gate.py and t3_registry.py for ProposalGate.ts parity tests.

Usage: py -I -B -X utf8 proposalGateParity.py <store root> <spec.json> <work dir>
Prints one JSON object on stdout. The spec names a database to build (rows for COLUMNS' tables), drafts as
base64 bytes (or dicts with b64, optional pathName, optional capCutoff), reviewer replies, family triples,
ISO timestamps and canonical path inputs. Nothing here decides anything: every value comes from the
pinned Python code, so the TypeScript side must reproduce it exactly.
"""
import base64
import json
import ntpath
import os
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def rle_ranges(cps):
    if not cps:
        return []
    out = []
    start = prev = cps[0]
    for cp in cps[1:]:
        if cp == prev + 1:
            prev = cp
        else:
            out.append([start, prev])
            start = prev = cp
    out.append([start, prev])
    return out


def run_regex_scans(proposal_gate):
    """Exhaustive 1,112,064-Unicode-scalar probes against proposal_gate.py's actual regexes."""
    scalars = [cp for cp in range(0x110000) if not (0xD800 <= cp <= 0xDFFF)]
    hex64 = "a" * 64
    hex63 = "a" * 63

    sha64_prefix = [cp for cp in scalars if proposal_gate.SHA64_RE.search(chr(cp) + hex64)]
    sha64_suffix = [cp for cp in scalars if proposal_gate.SHA64_RE.search(hex64 + chr(cp))]
    path_dot = [
        cp
        for cp in scalars
        if cp != 10
        and (m := proposal_gate.PROPOSAL_PATH_LINE_RE.search(f"PROPOSAL_PATH: a{chr(cp)}b"))
        and m.group(1) == f"a{chr(cp)}b"
    ]
    prior_sha_i = [
        cp
        for cp in scalars
        if proposal_gate.PRIOR_PROPOSAL_SHA_LINE_RE.search(f"PR{chr(cp)}OR_PROPOSAL_SHA256: {hex64}")
    ]
    proposal_sha_s = [
        cp
        for cp in scalars
        if proposal_gate.PROPOSAL_SHA_LINE_RE.search(f"PROPO{chr(cp)}AL_SHA256: {hex64}")
    ]
    proposal_path_s = [
        cp
        for cp in scalars
        if proposal_gate.PROPOSAL_PATH_LINE_RE.search(f"PROPO{chr(cp)}AL_PATH: C:/x.md")
    ]
    proposal_sha_hex = [
        cp
        for cp in scalars
        if proposal_gate.PROPOSAL_SHA_LINE_RE.search(f"PROPOSAL_SHA256: {chr(cp)}{hex63}")
    ]
    prior_sha_hex = [
        cp
        for cp in scalars
        if proposal_gate.PRIOR_PROPOSAL_SHA_LINE_RE.search(f"PRIOR_PROPOSAL_SHA256: {chr(cp)}{hex63}")
    ]
    heading_summary_s = [
        cp
        for cp in scalars
        if proposal_gate.extract_section(f"## {chr(cp)}ummary\nbody\n", "Summary") is not None
    ]
    heading_in_my_own_words_i = [
        cp
        for cp in scalars
        if proposal_gate.extract_section(f"## {chr(cp)}n my own words\nbody\n", "In my own words") is not None
    ]
    heading_split_i = [
        cp
        for cp in scalars
        if proposal_gate.extract_section(f"## Spl{chr(cp)}t positions\nbody\n", "Split positions") is not None
    ]
    heading_premise_i = [
        cp
        for cp in scalars
        if proposal_gate.extract_section(f"## Prem{chr(cp)}se check\nbody\n", "Premise check") is not None
    ]
    heading_premise_k = [
        cp
        for cp in scalars
        if proposal_gate.extract_section(f"## Premise chec{chr(cp)}\nbody\n", "Premise check") is not None
    ]
    label_decision_i = [
        cp
        for cp in scalars
        if proposal_gate.validate_labelled_lines(f"- Dec{chr(cp)}sion: valid long decision line", ("Decision",)) == []
    ]
    label_alternative_i = [
        cp
        for cp in scalars
        if proposal_gate.validate_labelled_lines(f"- Alternat{chr(cp)}ve: valid long alternative line", ("Alternative",)) == []
    ]
    label_why_stay_pivot_i = [
        cp
        for cp in scalars
        if proposal_gate.validate_labelled_lines(f"- Why stay/p{chr(cp)}vot: valid long pivot line", ("Why stay/pivot",)) == []
    ]
    label_changes_s = [
        cp
        for cp in scalars
        if proposal_gate.validate_labelled_lines(f"- Change{chr(cp)}: valid long changes line", ("Changes",)) == []
    ]
    label_assumed_s = [
        cp
        for cp in scalars
        if proposal_gate.validate_labelled_lines(f"- A{chr(cp)}sumed: valid long assumed line", ("Assumed",)) == []
    ]
    label_you_want_a = [
        cp
        for cp in scalars
        if proposal_gate.validate_labelled_lines(f"- You w{chr(cp)}nt: valid long goal line", ("You want",)) == []
    ]
    label_dot = [
        cp
        for cp in scalars
        if cp != 10
        and proposal_gate.validate_labelled_lines(f"- Decision: aaaaaaaaaa{chr(cp)}bbbbbbbbbb", ("Decision",)) == []
    ]
    return {
        "scalarCount": len(scalars),
        "sha64Prefix": rle_ranges(sha64_prefix),
        "sha64Suffix": rle_ranges(sha64_suffix),
        "pathDot": rle_ranges(path_dot),
        "labelDot": rle_ranges(label_dot),
        "priorShaI": prior_sha_i,
        "proposalShaS": proposal_sha_s,
        "proposalPathS": proposal_path_s,
        "proposalShaHex": proposal_sha_hex,
        "priorShaHex": prior_sha_hex,
        "headingSummaryS": heading_summary_s,
        "headingInMyOwnWordsI": heading_in_my_own_words_i,
        "headingSplitI": heading_split_i,
        "headingPremiseI": heading_premise_i,
        "headingPremiseK": heading_premise_k,
        "labelDecisionI": label_decision_i,
        "labelAlternativeI": label_alternative_i,
        "labelWhyStayPivotI": label_why_stay_pivot_i,
        "labelChangesS": label_changes_s,
        "labelAssumedS": label_assumed_s,
        "labelYouWantA": label_you_want_a,
    }


def dt_to_micros(dt):
    if dt is None:
        return None
    delta = dt - EPOCH
    return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds


def main():
    store, spec_path, work = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    sys.path.insert(0, str(store))
    sys.path.insert(0, str(store / "t3-setup" / "proposal-gate"))
    import proposal_gate
    import t3_registry

    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    work.mkdir(parents=True, exist_ok=True)
    db = work / "statev2.sqlite"
    if spec.get("db") is not None:
        t3_registry.create_test_registry(db)
        with closing(sqlite3.connect(db)) as conn:
            for table, rows in spec["db"].items():
                for row in rows:
                    cols = list(row.keys())
                    vals = [json.dumps(v) if isinstance(v, (dict, list)) else v for v in row.values()]
                    conn.execute(
                        "INSERT INTO %s (%s) VALUES (%s)" % (table, ",".join(cols), ",".join("?" * len(cols))),
                        vals,
                    )
            conn.commit()
    db_arg = spec.get("dbPathOverride") or str(db)
    # Within one read-only parity run, memoize review_children_matching by (needle, db_path)
    # when the test DB is valid so large differential fuzz batches don't re-scan SQLite N^2 times.
    orig_matching = t3_registry.review_children_matching
    match_cache = {}

    def cached_matching(needle, db_path=None):
        key = (needle, db_path)
        if key not in match_cache:
            match_cache[key] = orig_matching(needle, db_path=db_path)
        return match_cache[key]

    if not spec.get("dbPathOverride"):
        t3_registry.review_children_matching = cached_matching

    out = {
        "pythonGate": str(Path(proposal_gate.__file__).resolve()),
        "registry": str(Path(t3_registry.__file__).resolve()),
        "drafts": {},
        "verdicts": {},
        "families": [],
        "isoDates": [],
        "canonPaths": [],
        "ntNormpaths": [],
        "ntSplitroots": [],
        "regexScans": None,
        "dbPath": str(db),
    }
    for name, item in spec.get("drafts", {}).items():
        if isinstance(item, dict):
            b64_val = item["b64"]
            rel_name = item.get("pathName")
            cap_cutoff = item.get("capCutoff")
            schema_cutoff = item.get("schemaCutoff")
        else:
            b64_val = item
            rel_name = None
            cap_cutoff = None
            schema_cutoff = None
        if rel_name:
            path = work / rel_name
            path.parent.mkdir(parents=True, exist_ok=True)
        else:
            path = work / ("draft-" + name + ".md")
        path.write_bytes(base64.b64decode(b64_val))
        resolved_path = str(path.resolve())
        entry = {"draftPath": resolved_path}
        try:
            raw = path.read_text(encoding="utf-8-sig")
        except UnicodeDecodeError as exc:
            out["drafts"][name] = {"decodeError": type(exc).__name__, "draftPath": resolved_path}
            continue
        body, err = proposal_gate.split_hashed_body(raw)
        ok, msg = proposal_gate.validate_summary(body)
        schema_ok, schema_msg = proposal_gate.validate_factual_schema(body)
        entry.update({
            "splitError": err,
            "summaryOk": ok,
            "summaryMessage": msg,
            "factualSchemaOk": schema_ok,
            "factualSchemaMessage": schema_msg,
            "sha256": proposal_gate.canonical_sha256(body),
        })
        rc, text = proposal_gate.check_proposal(
            str(path), db_path=db_arg, cap_cutoff=cap_cutoff, schema_cutoff=schema_cutoff
        )
        entry.update({"rc": rc, "out": text})
        out["drafts"][name] = entry
    for name, text in spec.get("verdicts", {}).items():
        out["verdicts"][name] = proposal_gate.parse_verdict(text)
    for triple in spec.get("families", []):
        out["families"].append(proposal_gate.family_of(*triple))
    for raw_ts in spec.get("isoDates", []):
        out["isoDates"].append(dt_to_micros(proposal_gate._parse_iso_utc(raw_ts)))
    for raw_path in spec.get("canonPaths", []):
        out["canonPaths"].append(proposal_gate.canonical_path_key(raw_path))
    for raw_path in spec.get("ntNormpaths", []):
        out["ntNormpaths"].append(os.path.normpath(raw_path))
    for raw_path in spec.get("ntSplitroots", []):
        out["ntSplitroots"].append(list(ntpath.splitroot(raw_path)))
    if spec.get("regexScans"):
        out["regexScans"] = run_regex_scans(proposal_gate)
    sys.stdout.write(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
