"""Runs fixtures through the pinned T3 Setup proposal_gate.py and t3_registry.py for ProposalGate.ts parity tests.

Usage: py -I -B -X utf8 proposalGateParity.py <store root> <spec.json> <work dir>
Prints one JSON object on stdout. The spec names a database to build (rows for COLUMNS' tables), drafts as
base64 bytes, reviewer replies and family triples. Nothing here decides anything: every value comes from the
pinned Python code, so the TypeScript side must reproduce it exactly.
"""
import base64
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path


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

    out = {"pythonGate": str(Path(proposal_gate.__file__).resolve()), "registry": str(Path(t3_registry.__file__).resolve()),
           "drafts": {}, "verdicts": {}, "families": [], "dbPath": str(db)}
    for name, b64 in spec.get("drafts", {}).items():
        path = work / ("draft-" + name + ".md")
        path.write_bytes(base64.b64decode(b64))
        entry = {}
        try:
            raw = path.read_text(encoding="utf-8")
        except UnicodeDecodeError as exc:
            out["drafts"][name] = {"decodeError": type(exc).__name__}
            continue
        body, err = proposal_gate.split_hashed_body(raw)
        ok, msg = proposal_gate.validate_summary(body)
        entry.update({
            "splitError": err,
            "summaryOk": ok,
            "summaryMessage": msg,
            "sha256": proposal_gate.canonical_sha256(body),
        })
        rc, text = proposal_gate.check_proposal(str(path), db_path=db_arg)
        entry.update({"rc": rc, "out": text})
        out["drafts"][name] = entry
    for name, text in spec.get("verdicts", {}).items():
        out["verdicts"][name] = proposal_gate.parse_verdict(text)
    for triple in spec.get("families", []):
        out["families"].append(proposal_gate.family_of(*triple))
    sys.stdout.write(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
