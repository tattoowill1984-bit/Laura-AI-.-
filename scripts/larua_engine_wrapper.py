#!/usr/bin/env python3
"""
Lightweight, zero-dependency Python wrapper for Larua's model-agnostic Identity Manifest
and 6-tier open memory store.

Demonstrates hardware & vendor independence: any Python environment can mount the exact
same identity_manifest.json and .sovereign_state/portable_memory/ directory and swap
between local OpenAI-compatible servers (e.g., Ollama / vLLM) and cloud APIs.

Usage:
  python3 scripts/larua_engine_wrapper.py --verify
  python3 scripts/larua_engine_wrapper.py --engine local --prompt "Who are you?"
  python3 scripts/larua_engine_wrapper.py --engine gemini --prompt "Summarize Section 2 philosophy"
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List


GENESIS_PREV_HASH = "GENESIS_0000000000000000000000000000000000000000000000000000000000000000"


def load_manifest(root_dir: Path) -> Dict[str, Any]:
    manifest_path = root_dir / "identity_manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"Identity Manifest not found at {manifest_path}")
    return json.loads(manifest_path.read_text(encoding="utf-8"))


def verify_manifest_chain(manifest: Dict[str, Any]) -> Dict[str, Any]:
    changelog = manifest.get("changelog", [])
    if not changelog:
        return {"valid": False, "error": "Empty changelog"}
    expected_prev = GENESIS_PREV_HASH
    for idx, entry in enumerate(changelog):
        if entry.get("seq") != idx + 1:
            return {"valid": False, "error": f"Sequence break at index {idx}"}
        if entry.get("prevHash") != expected_prev:
            return {"valid": False, "error": f"prevHash mismatch at seq {entry.get('seq')}"}
        canonical = json.dumps(
            {
                "seq": entry["seq"],
                "timestamp": entry["timestamp"],
                "author": entry["author"],
                "changeType": entry["changeType"],
                "summary": entry["summary"],
                "rationale": entry["rationale"],
                "targetPrincipleIds": entry["targetPrincipleIds"],
                "payloadHash": entry["payloadHash"],
                "prevHash": entry["prevHash"],
            },
            separators=(",", ":"),
            ensure_ascii=False,
        )
        recomputed = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        if recomputed != entry.get("entryHash"):
            return {"valid": False, "error": f"entryHash mismatch at seq {entry.get('seq')}"}
        expected_prev = entry["entryHash"]
    return {"valid": True, "entries": len(changelog), "headHash": expected_prev}


def read_jsonl(file_path: Path) -> List[Dict[str, Any]]:
    if not file_path.exists():
        return []
    rows: List[Dict[str, Any]] = []
    for raw_line in file_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if line:
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


HIST_GENESIS_PREV = "HIST_GENESIS_0000000000000000000000000000000000000000000000000000000000"


def verify_historical_chain(root_dir: Path) -> Dict[str, Any]:
    hist_path = root_dir / ".sovereign_state" / "portable_memory" / "historical_journal.jsonl"
    if not hist_path.exists():
        return {"valid": False, "error": "historical_journal.jsonl not found"}
    rows = read_jsonl(hist_path)
    if not rows:
        return {"valid": False, "error": "historical_journal.jsonl is empty"}
    expected_prev = HIST_GENESIS_PREV
    for idx, entry in enumerate(rows):
        if entry.get("seq") != idx + 1:
            return {"valid": False, "error": f"Sequence break at index {idx}"}
        if entry.get("prevHash") != expected_prev:
            return {"valid": False, "error": f"prevHash mismatch at seq {entry.get('seq')}"}
        canonical = json.dumps(
            {
                "seq": entry["seq"],
                "id": entry["id"],
                "timestamp": entry["timestamp"],
                "eventType": entry["eventType"],
                "actor": entry["actor"],
                "details": entry["details"],
                "provenance": entry["provenance"],
                "prevHash": entry["prevHash"],
            },
            separators=(",", ":"),
            ensure_ascii=False,
        )
        recomputed = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        if recomputed != entry.get("entryHash"):
            return {"valid": False, "error": f"entryHash mismatch at seq {entry.get('seq')}"}
        expected_prev = entry["entryHash"]
    return {"valid": True, "entries": len(rows), "headHash": expected_prev}


def retrieve_six_tier_context(root_dir: Path, query: str, limit: int = 4) -> str:
    manifest = load_manifest(root_dir)
    mem_dir = root_dir / ".sovereign_state" / "portable_memory"
    tokens = [t.lower() for t in query.split() if len(t) >= 3]

    def score(text: str) -> int:
        lower = text.lower()
        return sum(1 for tok in tokens if tok in lower)

    working = {}
    working_path = mem_dir / "working_window.json"
    if working_path.exists():
        working = json.loads(working_path.read_text(encoding="utf-8"))

    exp_rows = sorted(
        read_jsonl(mem_dir / "experiential_journal.jsonl"),
        key=lambda r: (score(r.get("summary", "") + " " + r.get("provenance", "")), r.get("seq", 0)),
        reverse=True,
    )[:limit]

    hist_rows = sorted(
        read_jsonl(mem_dir / "historical_journal.jsonl"),
        key=lambda r: (score(r.get("details", "") + " " + r.get("provenance", "")), r.get("seq", 0)),
        reverse=True,
    )[:limit]

    graph_path = mem_dir / "knowledge_graph.json"
    nodes = []
    if graph_path.exists():
        nodes = [
            n for n in json.loads(graph_path.read_text(encoding="utf-8")).get("nodes", [])
            if n.get("status") not in ("forgotten", "superseded")
        ]
    scored_nodes = sorted(
        nodes,
        key=lambda n: score(f"{n.get('key', '')} {n.get('title', '')} {n.get('summary', '')}"),
        reverse=True,
    )[:limit]

    revisions = read_jsonl(mem_dir / "belief_revisions.jsonl")[-limit:]
    accountability = read_jsonl(mem_dir / "accountability_ledger.jsonl")[-limit:]

    proc_path = mem_dir / "procedural_skills.json"
    skills = json.loads(proc_path.read_text(encoding="utf-8")) if proc_path.exists() else []

    mandates_path = mem_dir / "mandates.json"
    mandates = json.loads(mandates_path.read_text(encoding="utf-8")).get("mandates", []) if mandates_path.exists() else []

    principles = "\n".join(
        f"- [{p['id']}] {p['title']}: {p['statement']}" for p in manifest.get("corePrinciples", [])
    )

    lines = [
        f"Identity: {manifest['identity']['name']} — {manifest['identity']['archetype']}",
        f"Section 2 Philosophy: {manifest['section2Philosophy']['thesis']}",
        "Core Principles:",
        principles,
        f"Tier 1 Working Goal: {working.get('activeGoal', 'N/A')}",
        "Tier 2 Experiential Log:",
        *[f"  - {r.get('summary')} [Provenance: {r.get('provenance')}]" for r in exp_rows],
        "Tier 3 Historical Ledger:",
        *[f"  - #{r.get('seq')} [{r.get('eventType')}] {r.get('details')}" for r in hist_rows],
        "Tier 4 Active Knowledge Store:",
        *[f"  - {n.get('key')}: {n.get('summary')} [Provenance: {n.get('provenance')}]" for n in scored_nodes],
        "Belief Revisions (Evidence Preserved):",
        *[f"  - [{r.get('protocol')}] {r.get('key')}: {r.get('previousSummary')} -> {r.get('newSummary')} [Reason: {r.get('reason')}]" for r in revisions],
        "Remembering & Forgetting Accountability:",
        *[f"  - [{a.get('action')}] {a.get('targetKey')}: {a.get('reason')} [Digest: {str(a.get('summaryDigest', ''))[:12]}]" for a in accountability],
        "Tier 5 Procedural Skills:",
        *[f"  - {s.get('name')}: {s.get('goal')}" for s in skills[:3]],
        "Tier 6 Mandates:",
        *[f"  - {m}" for m in mandates],
    ]
    return "\n".join(lines)


def call_local_openai_compatible(system_prompt: str, user_prompt: str) -> str:
    base_url = os.environ.get("LOCAL_LLM_BASE_URL", "http://127.0.0.1:11434/v1").rstrip("/")
    model = os.environ.get("LOCAL_LLM_MODEL", "llama3.2")
    req = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=json.dumps(
            {
                "model": model,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "temperature": 0.2,
            }
        ).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
        return payload["choices"][0]["message"]["content"]


def call_gemini_rest(system_prompt: str, user_prompt: str) -> str:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not set in environment")
    model = os.environ.get("GEMINI_MODEL", "gemini-4-hydrogen")
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    body = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
        return payload["candidates"][0]["content"]["parts"][0]["text"]


def main() -> int:
    parser = argparse.ArgumentParser(description="Larua Model-Agnostic Identity & 6-Tier Memory Wrapper")
    parser.add_argument("--root", default=".", help="Workspace root containing identity_manifest.json")
    parser.add_argument("--engine", choices=["local", "gemini", "offline"], default="offline")
    parser.add_argument("--prompt", default="Who are you and how is your continuity preserved?")
    parser.add_argument("--verify", action="store_true", help="Verify manifest chain and 6-tier retrieval only")
    args = parser.parse_args()

    root_dir = Path(args.root).resolve()
    manifest = load_manifest(root_dir)
    chain = verify_manifest_chain(manifest)
    historical_chain = verify_historical_chain(root_dir)
    context = retrieve_six_tier_context(root_dir, args.prompt)

    if args.verify:
        print(
            json.dumps(
                {
                    "chain": chain,
                    "historicalChain": historical_chain,
                    "contextLength": len(context),
                    "entity": manifest["identity"]["name"],
                },
                indent=2,
            )
        )
        return 0 if (chain.get("valid") and historical_chain.get("valid")) else 1

    if args.engine == "local":
        print(call_local_openai_compatible(context, args.prompt))
    elif args.engine == "gemini":
        print(call_gemini_rest(context, args.prompt))
    else:
        print("[Offline Manifest + 6-Tier Memory Retrieval Context]\n" + context)
    return 0


if __name__ == "__main__":
    sys.exit(main())
