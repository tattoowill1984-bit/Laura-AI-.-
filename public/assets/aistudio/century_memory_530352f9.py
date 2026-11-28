"""century_memory.py - Architecture Spec 002 (v2): working reference prototype.

Design rule: every claim the spec makes is ENFORCED in code or REPORTED honestly.

  * Canonical records are immutable (SQL triggers). Lifecycle (layer/status) lives in an
    append-only event table, so consolidation never rewrites history.
  * Private data is AES-256-GCM encrypted under per-subject keys held in a SEPARATE
    KeyVault file. Main-DB backups never contain keys. Erasure = destroy the key.
  * Everything derived from private data (summaries, beliefs) is encrypted under the
    same key, so one key destruction covers the whole dependency tree.
  * Content hashes of private records are keyed MACs, so they die with the key.
  * All consequential actions go into a hash-chained audit log.
  * Beliefs are bitemporal. Quarantine is itself a timed event: the past stays
    reconstructable (audit view) while current behavior excludes the bad belief.
  * Foundational amendments need Ed25519 signatures from the CURRENT steward roster
    (quorum + cooling-off). AI identities can propose, never approve.
  * Retrieval index is derived data: rebuildable from canonical text under any
    embedder, and a model swap only goes live if golden queries still pass.

Honest limits are in README-style notes at the bottom of this file.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import random
import re
import shutil
import sqlite3
import uuid
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
)

LAYERS = {"working", "episodic", "semantic", "procedural", "historical", "foundational"}
_TS_FORMATS = ("%Y-%m-%d", "%Y-%m-%dT%H:%M:%SZ")
_TS_OUT = "%Y-%m-%dT%H:%M:%SZ"
COOLING_OFF_DAYS = 30


# ----------------------------------------------------------------------------
# Small helpers
# ----------------------------------------------------------------------------
def ts(value: str) -> str:
    """Normalize to one ISO-8601 UTC format so string comparison == time comparison."""
    for fmt in _TS_FORMATS:
        try:
            return datetime.strptime(value, fmt).strftime(_TS_OUT)
        except (ValueError, TypeError):
            pass
    raise ValueError(f"timestamp must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ, got {value!r}")


def add_days(t: str, days: int) -> str:
    return (datetime.strptime(t, _TS_OUT) + timedelta(days=days)).strftime(_TS_OUT)


def canon(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"))


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _encrypt(plaintext: str, key_hex: str, aad: str) -> str:
    nonce = os.urandom(12)
    ct = AESGCM(bytes.fromhex(key_hex)).encrypt(nonce, plaintext.encode(), aad.encode())
    return (nonce + ct).hex()


def _decrypt(cipher_hex: str, key_hex: str, aad: str) -> str:
    raw = bytes.fromhex(cipher_hex)
    return AESGCM(bytes.fromhex(key_hex)).decrypt(raw[:12], raw[12:], aad.encode()).decode()


def _mac(key_hex: str, text: str) -> str:
    """Keyed content hash (separate derived key). Unverifiable/unguessable once key is gone."""
    mk = hmac.new(bytes.fromhex(key_hex), b"content-hash-v1", hashlib.sha256).digest()
    return hmac.new(mk, text.encode(), hashlib.sha256).hexdigest()


def generate_steward_key() -> Tuple[str, str]:
    """Returns (private_hex, public_hex). Keep the private half OFFLINE, never in the system."""
    sk = Ed25519PrivateKey.generate()
    priv = sk.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex()
    pub = sk.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
    return priv, pub


def sign_digest(private_hex: str, digest_hex: str) -> str:
    sk = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(private_hex))
    return sk.sign(bytes.fromhex(digest_hex)).hex()


# ----------------------------------------------------------------------------
# Embedders (pluggable; the index is derived data, never the source of truth)
# ----------------------------------------------------------------------------
def make_hash_embedder(dim: int = 1024, bigrams: bool = False) -> Callable[[str], List[float]]:
    """Dependency-free stand-in for a real embedding model (hashing trick, L2-normalized)."""

    def embed(text: str) -> List[float]:
        toks = re.findall(r"[a-z0-9]+", text.lower())
        feats = list(toks)
        if bigrams:
            feats += [f"{a}_{b}" for a, b in zip(toks, toks[1:])]
        vec = [0.0] * dim
        for f in feats:
            h = int(hashlib.sha256(f.encode()).hexdigest()[:8], 16)
            vec[h % dim] += 1.0 if (h >> 31) & 1 else -1.0
        norm = math.sqrt(sum(x * x for x in vec)) or 1.0
        return [x / norm for x in vec]

    return embed


# ----------------------------------------------------------------------------
# Consolidation policy
# ----------------------------------------------------------------------------
@dataclass
class RetentionSignals:
    novelty: float
    relevance: float
    recurrence: float
    evidence: bool = False
    unresolved_contradiction: bool = False
    historical_significance: bool = False
    sensitivity: str = "public"  # public | private | security_incident
    explicit_delete_requested: bool = False


@dataclass
class ConsolidationResult:
    decision_id: str
    record_id: str
    decision: str
    reason: str
    summary_id: Optional[str]
    verified: bool


def default_policy(s: RetentionSignals) -> Tuple[str, str, Optional[str], str]:
    """-> (decision, reason, destination_layer or None to keep layer, resulting status).

    Protected material can never be deleted by a flag; a conflicting request escalates.
    """
    protected = s.evidence or s.unresolved_contradiction or s.sensitivity == "security_incident"
    if s.explicit_delete_requested and protected:
        return ("escalate", "Conflict: deletion requested for protected material; held for steward review",
                None, "held")
    if s.sensitivity == "security_incident":
        return "preserve", "Security incident must remain traceable", "historical", "active"
    if s.evidence:
        return "preserve", "Consequential evidence cannot be discarded", "historical", "active"
    if s.unresolved_contradiction:
        return "preserve", "Unresolved contradiction retained for review", "episodic", "active"
    if s.explicit_delete_requested:
        return "propose_deletion", "Explicit deletion requested; staged, needs steward authorization to purge", \
            None, "staged_for_deletion"
    if s.historical_significance or s.novelty >= 0.8:
        return "preserve", "High novelty or historical significance", "historical", "active"
    if s.relevance >= 0.4 or s.recurrence >= 0.5:
        return "consolidate", "Moderate relevance/recurrence; consolidate with provenance", "semantic", "active"
    return "archive", "Low signals; archived with a review window before cold storage", None, "archived"


# ----------------------------------------------------------------------------
# Key vault: separate file, separate lifecycle
# ----------------------------------------------------------------------------
class KeyVault:
    def __init__(self, path: str = ":memory:") -> None:
        self.path = path
        self.conn = sqlite3.connect(path)
        self.conn.execute("PRAGMA secure_delete=ON")
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS keys(pseudonym TEXT PRIMARY KEY, key_hex TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS erased(pseudonym TEXT PRIMARY KEY, at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS vault_backups(path TEXT PRIMARY KEY);
            """
        )
        if not self.conn.execute("SELECT 1 FROM meta WHERE k='salt'").fetchone():
            self.conn.execute("INSERT INTO meta VALUES('salt', ?)", (os.urandom(32).hex(),))
        self.conn.commit()

    def close(self) -> None:
        self.conn.close()

    def pseudonym(self, subject_ref: str) -> str:
        salt = bytes.fromhex(self.conn.execute("SELECT v FROM meta WHERE k='salt'").fetchone()[0])
        return hmac.new(salt, subject_ref.encode(), hashlib.sha256).hexdigest()[:32]

    def get_key(self, pseudonym: str) -> Optional[str]:
        r = self.conn.execute("SELECT key_hex FROM keys WHERE pseudonym=?", (pseudonym,)).fetchone()
        return r[0] if r else None

    def get_or_create_key(self, pseudonym: str) -> str:
        if self.conn.execute("SELECT 1 FROM erased WHERE pseudonym=?", (pseudonym,)).fetchone():
            raise PermissionError("subject was erased; refusing to create a new key (no resurrection)")
        key = self.get_key(pseudonym)
        if key is None:
            key = os.urandom(32).hex()
            self.conn.execute("INSERT INTO keys VALUES(?, ?)", (pseudonym, key))
            self.conn.commit()
        return key

    def erased_list(self) -> List[Tuple[str, str]]:
        return [(r[0], r[1]) for r in self.conn.execute("SELECT pseudonym, at FROM erased")]

    def backup_to_file(self, path: str) -> str:
        """Vault backups are registered so erasure can scrub them. Protect them like the vault."""
        dest = sqlite3.connect(path)
        self.conn.commit()
        self.conn.backup(dest)
        dest.close()
        self.conn.execute("INSERT OR IGNORE INTO vault_backups VALUES(?)", (os.path.abspath(path),))
        self.conn.commit()
        return path

    def destroy(self, pseudonym: str, at: str) -> Dict[str, Any]:
        had = self.get_key(pseudonym) is not None
        self.conn.execute("DELETE FROM keys WHERE pseudonym=?", (pseudonym,))
        self.conn.execute("INSERT OR IGNORE INTO erased VALUES(?, ?)", (pseudonym, at))
        self.conn.commit()
        self.conn.execute("VACUUM")
        scrubbed, unreachable = 0, []
        for (p,) in self.conn.execute("SELECT path FROM vault_backups").fetchall():
            if not os.path.exists(p):
                unreachable.append(p)
                continue
            b = sqlite3.connect(p)
            b.execute("PRAGMA secure_delete=ON")
            b.execute("DELETE FROM keys WHERE pseudonym=?", (pseudonym,))
            b.execute("INSERT OR IGNORE INTO erased VALUES(?, ?)", (pseudonym, at))
            b.commit()
            b.execute("VACUUM")
            b.close()
            scrubbed += 1
        return {"destroyed": had, "backups_scrubbed": scrubbed, "backups_unreachable": unreachable}


# ----------------------------------------------------------------------------
# The memory system
# ----------------------------------------------------------------------------
_IMMUTABLE = ["record_state", "consolidation_decisions", "rollbacks", "summaries", "quarantine",
              "constitution", "proposals", "deletion_receipts", "tombstones", "audit_log"]

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS canonical_records(
    record_id TEXT PRIMARY KEY, content TEXT NOT NULL, encrypted INTEGER NOT NULL,
    subject_id TEXT, origin TEXT NOT NULL, trust_state TEXT NOT NULL,
    content_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS record_state(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL, layer TEXT NOT NULL,
    status TEXT NOT NULL, decision_id TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS consolidation_decisions(
    decision_id TEXT PRIMARY KEY, record_id TEXT NOT NULL, source_hash TEXT NOT NULL,
    decided_at TEXT NOT NULL, signals_json TEXT NOT NULL, decision TEXT NOT NULL,
    reason TEXT NOT NULL, dest_layer TEXT, summary_id TEXT, policy_version TEXT NOT NULL,
    verified INTEGER NOT NULL, prior_state_json TEXT NOT NULL, release_after TEXT);
CREATE TABLE IF NOT EXISTS rollbacks(decision_id TEXT PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS summaries(
    summary_id TEXT PRIMARY KEY, parent_ids_json TEXT NOT NULL, root_ids_json TEXT NOT NULL,
    body TEXT NOT NULL, encrypted INTEGER NOT NULL, subject_id TEXT, method_version TEXT NOT NULL,
    uncertainty TEXT NOT NULL, missing_at_creation INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS beliefs(
    belief_id TEXT PRIMARY KEY, topic TEXT NOT NULL, conclusion TEXT NOT NULL,
    encrypted INTEGER NOT NULL, subject_id TEXT, valid_from TEXT NOT NULL, valid_to TEXT,
    tx_from TEXT NOT NULL, tx_to TEXT, source_id TEXT NOT NULL, confidence REAL NOT NULL,
    model_version TEXT NOT NULL, revision_reason TEXT NOT NULL, trust_state TEXT NOT NULL,
    supersedes TEXT);
CREATE TABLE IF NOT EXISTS quarantine(target_id TEXT PRIMARY KEY, kind TEXT NOT NULL, at TEXT NOT NULL, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS constitution(
    version INTEGER PRIMARY KEY AUTOINCREMENT, principles_json TEXT NOT NULL, stewards_json TEXT NOT NULL,
    rationale TEXT NOT NULL, proposal_id TEXT, approvals_json TEXT NOT NULL, effective_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS proposals(
    proposal_id TEXT PRIMARY KEY, proposer TEXT NOT NULL, principles_json TEXT NOT NULL,
    stewards_json TEXT NOT NULL, rationale TEXT NOT NULL, impact TEXT NOT NULL,
    consequential INTEGER NOT NULL, created_at TEXT NOT NULL, digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dependencies(
    subject_id TEXT NOT NULL, artifact_type TEXT NOT NULL, artifact_id TEXT NOT NULL,
    PRIMARY KEY(subject_id, artifact_type, artifact_id));
CREATE TABLE IF NOT EXISTS deletion_receipts(
    receipt_id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, status_json TEXT NOT NULL, recorded_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tombstones(
    tombstone_id TEXT PRIMARY KEY, record_class TEXT NOT NULL, reason_class TEXT NOT NULL,
    policy_version TEXT NOT NULL, decision_id TEXT, authorized_by_json TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
    payload_json TEXT NOT NULL, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS idx(
    item_id TEXT NOT NULL, kind TEXT NOT NULL, model_version TEXT NOT NULL, vec_json TEXT NOT NULL,
    PRIMARY KEY(item_id, model_version));
CREATE TABLE IF NOT EXISTS purge_gate(open INTEGER NOT NULL);
INSERT INTO purge_gate SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM purge_gate);

CREATE TRIGGER IF NOT EXISTS canonical_no_update BEFORE UPDATE ON canonical_records
BEGIN SELECT RAISE(ABORT, 'append-only: canonical records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS canonical_gated_delete BEFORE DELETE ON canonical_records
WHEN (SELECT open FROM purge_gate) = 0
BEGIN SELECT RAISE(ABORT, 'append-only: purge requires steward authorization'); END;
CREATE TRIGGER IF NOT EXISTS beliefs_no_delete BEFORE DELETE ON beliefs
BEGIN SELECT RAISE(ABORT, 'append-only: beliefs are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS beliefs_limited_update BEFORE UPDATE ON beliefs
WHEN NOT (OLD.tx_to IS NULL AND NEW.tx_to IS NOT NULL AND OLD.belief_id = NEW.belief_id
          AND OLD.conclusion = NEW.conclusion AND OLD.valid_from = NEW.valid_from
          AND OLD.tx_from = NEW.tx_from AND OLD.source_id = NEW.source_id)
BEGIN SELECT RAISE(ABORT, 'append-only: only closing tx_to is allowed'); END;
"""


class CenturyMemorySystem:
    def __init__(
        self,
        db_path: str = ":memory:",
        vault: Optional[KeyVault] = None,
        policy: Callable[[RetentionSignals], Tuple[str, str, Optional[str], str]] = default_policy,
        policy_version: str = "consolidation-v2",
        retention_days: int = 90,
    ) -> None:
        if vault is None:
            if db_path != ":memory:":
                raise ValueError("a file-backed memory needs an explicit KeyVault (separate file)")
            vault = KeyVault(":memory:")
        self.vault = vault
        self.policy, self.policy_version, self.retention_days = policy, policy_version, retention_days
        self.conn = sqlite3.connect(db_path)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(_SCHEMA)
        for t in _IMMUTABLE:
            self.conn.executescript(
                f"CREATE TRIGGER IF NOT EXISTS {t}_no_update BEFORE UPDATE ON {t} "
                f"BEGIN SELECT RAISE(ABORT, 'append-only: {t}'); END;"
                f"CREATE TRIGGER IF NOT EXISTS {t}_no_delete BEFORE DELETE ON {t} "
                f"BEGIN SELECT RAISE(ABORT, 'append-only: {t}'); END;"
            )
        self.conn.execute("INSERT OR IGNORE INTO meta VALUES('active_model', 'hash-v1')")
        self.conn.commit()
        self._embedders: Dict[str, Callable[[str], List[float]]] = {"hash-v1": make_hash_embedder()}

    def close(self) -> None:
        self.conn.close()

    # ---------------------------------------------------------------- audit log
    def _audit(self, at: str, actor: str, action: str, payload: Dict[str, Any]) -> None:
        r = self.conn.execute("SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1").fetchone()
        prev = r[0] if r else "0" * 64
        p = canon(payload)
        h = _sha256(f"{prev}|{at}|{actor}|{action}|{p}")
        self.conn.execute(
            "INSERT INTO audit_log(at, actor, action, payload_json, prev_hash, entry_hash) VALUES(?,?,?,?,?,?)",
            (at, actor, action, p, prev, h),
        )

    def audit_trail(self) -> List[Dict[str, Any]]:
        return [dict(r) for r in self.conn.execute("SELECT * FROM audit_log ORDER BY seq")]

    def _audit_chain_status(self) -> Tuple[bool, Optional[int], int]:
        prev, n = "0" * 64, 0
        for r in self.conn.execute("SELECT * FROM audit_log ORDER BY seq"):
            n += 1
            good = _sha256(f"{prev}|{r['at']}|{r['actor']}|{r['action']}|{r['payload_json']}")
            if r["prev_hash"] != prev or r["entry_hash"] != good:
                return False, r["seq"], n
            prev = r["entry_hash"]
        return True, None, n

    # ------------------------------------------------------------ record access
    def _record_row(self, rid: str) -> Optional[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM canonical_records WHERE record_id=?", (rid,)).fetchone()

    def _state(self, rid: str) -> Optional[sqlite3.Row]:
        return self.conn.execute(
            "SELECT * FROM record_state WHERE record_id=? ORDER BY seq DESC LIMIT 1", (rid,)).fetchone()

    def _set_state(self, rid: str, layer: str, status: str, decision_id: Optional[str], at: str) -> None:
        self.conn.execute(
            "INSERT INTO record_state(record_id, layer, status, decision_id, at) VALUES(?,?,?,?,?)",
            (rid, layer, status, decision_id, at))

    def _add_dep(self, subject_id: str, kind: str, aid: str) -> None:
        self.conn.execute("INSERT OR IGNORE INTO dependencies VALUES(?,?,?)", (subject_id, kind, aid))

    def _available(self, rid: str) -> bool:
        row = self._record_row(rid)
        if not row:
            return False
        return not row["encrypted"] or self.vault.get_key(row["subject_id"]) is not None

    def ingest_record(self, record_id: str, layer: str, content: str, origin: str, created_at: str,
                      trust_state: str = "unverified", subject_ref: Optional[str] = None) -> str:
        if layer not in LAYERS:
            raise ValueError(f"layer must be one of {sorted(LAYERS)}")
        if layer == "foundational":
            raise PermissionError("foundational layer changes only through governed amendment")
        created_at = ts(created_at)
        subject_id, encrypted, stored = None, 0, content
        if subject_ref is not None:
            subject_id = self.vault.pseudonym(subject_ref)
            key = self.vault.get_or_create_key(subject_id)
            stored, encrypted = _encrypt(content, key, record_id), 1
            chash = _mac(key, content)
        else:
            chash = _sha256(content)
        with self.conn:
            self.conn.execute(
                "INSERT INTO canonical_records VALUES(?,?,?,?,?,?,?,?)",
                (record_id, stored, encrypted, subject_id, origin, trust_state, chash, created_at))
            self._set_state(record_id, layer, "active", None, created_at)
            if subject_id:
                self._add_dep(subject_id, "record", record_id)
            else:
                self._index_item(record_id, "record", content)
            self._audit(created_at, "system", "ingest",
                        {"record_id": record_id, "layer": layer, "origin": origin, "private": bool(subject_id)})
        return record_id

    def read_record(self, record_id: str) -> Optional[Dict[str, Any]]:
        row = self._record_row(record_id)
        if not row:
            return None
        content = row["content"]
        if row["encrypted"]:
            key = self.vault.get_key(row["subject_id"])
            if key is None:
                return None
            content = _decrypt(content, key, record_id)
        st = self._state(record_id)
        return {"record_id": record_id, "content": content, "layer": st["layer"], "status": st["status"],
                "origin": row["origin"], "trust_state": row["trust_state"], "created_at": row["created_at"],
                "content_hash": row["content_hash"], "quarantined_at": self._quarantined_at(record_id)}

    def timeline(self, since: str, until: str, layer: Optional[str] = None) -> List[str]:
        rows = self.conn.execute(
            "SELECT record_id FROM canonical_records WHERE created_at BETWEEN ? AND ? ORDER BY created_at",
            (ts(since), ts(until))).fetchall()
        return [r[0] for r in rows if layer is None or self._state(r[0])["layer"] == layer]

    # ------------------------------------------------------------ consolidation
    def consolidate(self, record_id: str, signals: RetentionSignals, decided_at: str,
                    summary_text: Optional[str] = None, actor: str = "system") -> ConsolidationResult:
        decided_at = ts(decided_at)
        rec = self._record_row(record_id)
        if not rec:
            raise ValueError(f"record {record_id} not found")
        prior = self._state(record_id)
        decision, reason, dest, status = self.policy(signals)
        layer = dest or prior["layer"]
        decision_id = f"CDR-{uuid.uuid4().hex[:8]}"
        release_after = add_days(decided_at, self.retention_days) if decision == "archive" else None
        with self.conn:
            summary_id = None
            if decision == "consolidate" and summary_text:
                summary_id = f"S-{uuid.uuid4().hex[:8]}"
                # Honest defaults: omissions and uncertainty were NOT assessed by this code path.
                self._create_summary(summary_id, [record_id], summary_text, self.policy_version,
                                     [summary_text], None, "unassessed", decided_at)
            self._set_state(record_id, layer, status, decision_id, decided_at)
            verified = int(self._verify_decision(record_id, status, summary_id))
            self.conn.execute(
                "INSERT INTO consolidation_decisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (decision_id, record_id, rec["content_hash"], decided_at, canon(asdict(signals)), decision,
                 reason, dest, summary_id, self.policy_version, verified,
                 canon({"layer": prior["layer"], "status": prior["status"]}), release_after))
            self._audit(decided_at, actor, "consolidate",
                        {"decision_id": decision_id, "record_id": record_id, "decision": decision,
                         "reason": reason, "policy_version": self.policy_version, "verified": bool(verified)})
        return ConsolidationResult(decision_id, record_id, decision, reason, summary_id, bool(verified))

    def _verify_decision(self, rid: str, expected_status: str, summary_id: Optional[str]) -> bool:
        """Post-condition check: the record still exists, state matches, summary resolves to evidence."""
        st = self._state(rid)
        if not self._record_row(rid) or st["status"] != expected_status:
            return False
        if summary_id:
            s = self.get_summary(summary_id)
            return bool(s and s["root_evidence_ids"] and not s["missing_evidence"])
        return True

    def rollback_consolidation(self, decision_id: str, at: str, actor: str = "system") -> None:
        at = ts(at)
        d = self.conn.execute("SELECT * FROM consolidation_decisions WHERE decision_id=?", (decision_id,)).fetchone()
        if not d:
            raise ValueError(f"decision {decision_id} not found")
        if self.conn.execute("SELECT 1 FROM rollbacks WHERE decision_id=?", (decision_id,)).fetchone():
            raise ValueError("already rolled back")
        if not self._record_row(d["record_id"]):
            raise ValueError("record has been purged; rollback impossible")
        if self._state(d["record_id"])["decision_id"] != decision_id:
            raise ValueError("not the latest decision for this record")
        prior = json.loads(d["prior_state_json"])
        with self.conn:
            self.conn.execute("INSERT INTO rollbacks VALUES(?,?,?)", (decision_id, at, actor))
            self._set_state(d["record_id"], prior["layer"], prior["status"], decision_id, at)
            self._audit(at, actor, "rollback", {"decision_id": decision_id, "record_id": d["record_id"]})

    def _latest_state_join(self, statuses: Sequence[str]) -> List[sqlite3.Row]:
        marks = ",".join("?" * len(statuses))
        return self.conn.execute(
            f"""SELECT rs.record_id, rs.layer, rs.status, rs.decision_id, d.signals_json, d.release_after,
                       d.policy_version
                FROM record_state rs
                JOIN (SELECT record_id, MAX(seq) m FROM record_state GROUP BY record_id) l
                  ON rs.record_id = l.record_id AND rs.seq = l.m
                JOIN consolidation_decisions d ON d.decision_id = rs.decision_id
                WHERE rs.status IN ({marks})""", tuple(statuses)).fetchall()

    def process_staging(self, now: str) -> Dict[str, List[str]]:
        """Move archived records past their review window to cold storage (still retained).
        Deletion candidates are only REPORTED; purge needs authorize_purge()."""
        now = ts(now)
        moved = []
        with self.conn:
            for r in self._latest_state_join(["archived"]):
                if r["release_after"] and r["release_after"] <= now:
                    self._set_state(r["record_id"], r["layer"], "cold", r["decision_id"], now)
                    self._audit(now, "system", "cold_archive", {"record_id": r["record_id"]})
                    moved.append(r["record_id"])
        awaiting = [r["record_id"] for r in self._latest_state_join(["staged_for_deletion"])]
        return {"moved_to_cold": moved, "awaiting_purge_authorization": awaiting}

    def audit_discards(self, rescoring_policy: Callable[[RetentionSignals], Tuple[str, str, Optional[str], str]],
                       sample: Optional[int] = None, seed: int = 0) -> Dict[str, Any]:
        """Discard audit: re-score everything archived/staged under a LATER policy using the
        signals recorded at decision time. Lists records the new policy would have kept."""
        rows = self._latest_state_join(["archived", "cold", "staged_for_deletion"])
        if sample is not None and sample < len(rows):
            rows = random.Random(seed).sample(rows, sample)
        misses = []
        for r in rows:
            dec = rescoring_policy(RetentionSignals(**json.loads(r["signals_json"])))[0]
            if dec in ("preserve", "consolidate", "escalate"):
                misses.append({"record_id": r["record_id"], "old_policy": r["policy_version"], "new_decision": dec})
        return {"examined": len(rows), "would_now_retain": misses,
                "miss_rate": (len(misses) / len(rows)) if rows else 0.0}

    # ---------------------------------------------------------------- summaries
    def create_summary(self, summary_id: str, parent_ids: List[str], content: str, method_version: str,
                       claims_extracted: List[str], claims_omitted: Optional[List[str]],
                       uncertainty: str, created_at: str) -> str:
        with self.conn:
            return self._create_summary(summary_id, parent_ids, content, method_version,
                                        claims_extracted, claims_omitted, uncertainty, ts(created_at))

    def _create_summary(self, summary_id, parent_ids, content, method_version,
                        claims_extracted, claims_omitted, uncertainty, created_at) -> str:
        roots, missing, subjects = set(), 0, set()
        for pid in parent_ids:
            if self._quarantined_at(pid):
                raise ValueError(f"cannot summarize quarantined material: {pid}")
            ps = self.conn.execute("SELECT * FROM summaries WHERE summary_id=?", (pid,)).fetchone()
            if ps:
                roots.update(json.loads(ps["root_ids_json"]))
                if ps["subject_id"]:
                    subjects.add(ps["subject_id"])
                if self._summary_missing(ps):
                    missing = 1
            else:
                row = self._record_row(pid)
                if row:
                    roots.add(pid)
                    if row["subject_id"]:
                        subjects.add(row["subject_id"])
                if not self._available(pid):
                    missing = 1
        if not roots:
            missing = 1
        if len(subjects) > 1:
            raise ValueError("summaries mixing several private subjects are not supported "
                             "(one key must cover the whole dependency tree)")
        body = canon({"content": content, "claims_extracted": claims_extracted, "claims_omitted": claims_omitted})
        subject_id, encrypted = None, 0
        if subjects:
            subject_id = next(iter(subjects))
            key = self.vault.get_key(subject_id)
            if key is None:
                raise PermissionError("subject key destroyed; cannot derive new artifacts")
            body, encrypted = _encrypt(body, key, summary_id), 1
            self._add_dep(subject_id, "summary", summary_id)
        self.conn.execute(
            "INSERT INTO summaries VALUES(?,?,?,?,?,?,?,?,?,?)",
            (summary_id, canon(parent_ids), canon(sorted(roots)), body, encrypted, subject_id,
             method_version, uncertainty, missing, created_at))
        if not encrypted:
            self._index_item(summary_id, "summary", content)
        self._audit(created_at, "system", "summary", {"summary_id": summary_id, "roots": sorted(roots),
                                                       "missing_evidence": bool(missing)})
        return summary_id

    def _summary_missing(self, row: sqlite3.Row) -> bool:
        return bool(row["missing_at_creation"]) or any(not self._available(r) for r in json.loads(row["root_ids_json"]))

    def _summary_body(self, row: sqlite3.Row) -> Optional[Dict[str, Any]]:
        body = row["body"]
        if row["encrypted"]:
            key = self.vault.get_key(row["subject_id"])
            if key is None:
                return None
            body = _decrypt(body, key, row["summary_id"])
        return json.loads(body)

    def get_summary(self, summary_id: str) -> Optional[Dict[str, Any]]:
        row = self.conn.execute("SELECT * FROM summaries WHERE summary_id=?", (summary_id,)).fetchone()
        if not row:
            return None
        body = self._summary_body(row)
        return {
            "summary_id": summary_id, "parent_ids": json.loads(row["parent_ids_json"]),
            "root_evidence_ids": json.loads(row["root_ids_json"]),
            "content": body["content"] if body else "[erased]",
            "claims_extracted": body["claims_extracted"] if body else None,
            "claims_omitted": body["claims_omitted"] if body else None,
            "uncertainty": row["uncertainty"], "method_version": row["method_version"],
            "missing_evidence": self._summary_missing(row), "erased": body is None,
            "quarantined_at": self._quarantined_at(summary_id),
        }

    # ------------------------------------------------------ bitemporal beliefs
    def _subject_of_source(self, source_id: str) -> Optional[str]:
        r = self._record_row(source_id)
        if r:
            return r["subject_id"]
        s = self.conn.execute("SELECT subject_id FROM summaries WHERE summary_id=?", (source_id,)).fetchone()
        return s["subject_id"] if s else None

    def record_belief(self, belief_id: str, topic: str, conclusion: str, valid_from: str, tx_from: str,
                      source_id: str, confidence: float, model_version: str, revision_reason: str,
                      supersedes_belief_id: Optional[str] = None, valid_to: Optional[str] = None,
                      trust_state: str = "corroborated") -> str:
        valid_from, tx_from = ts(valid_from), ts(tx_from)
        valid_to = ts(valid_to) if valid_to else None
        if self._quarantined_at(source_id):
            raise ValueError("source is quarantined; refusing to derive a belief from it")
        subject_id = self._subject_of_source(source_id)
        stored, encrypted = conclusion, 0
        if subject_id:
            key = self.vault.get_key(subject_id)
            if key is None:
                raise PermissionError("subject key destroyed")
            stored, encrypted = _encrypt(conclusion, key, belief_id), 1
        with self.conn:
            if supersedes_belief_id:
                old = self.conn.execute("SELECT * FROM beliefs WHERE belief_id=?", (supersedes_belief_id,)).fetchone()
                if not old or old["topic"] != topic or old["tx_to"] is not None:
                    raise ValueError("can only supersede a live belief on the same topic")
                if tx_from < old["tx_from"]:
                    raise ValueError("tx_from precedes the belief being superseded")
                self.conn.execute("UPDATE beliefs SET tx_to=? WHERE belief_id=?", (tx_from, supersedes_belief_id))
            self.conn.execute(
                "INSERT INTO beliefs VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
                (belief_id, topic, stored, encrypted, subject_id, valid_from, valid_to, tx_from, source_id,
                 confidence, model_version, revision_reason, trust_state, supersedes_belief_id))
            if subject_id:
                self._add_dep(subject_id, "belief", belief_id)
            self._audit(tx_from, "system", "belief", {"belief_id": belief_id, "topic": topic, "source_id": source_id,
                                                      "supersedes": supersedes_belief_id, "model_version": model_version})
        return belief_id

    def _decode_belief(self, r: sqlite3.Row) -> Dict[str, Any]:
        d = dict(r)
        if r["encrypted"]:
            key = self.vault.get_key(r["subject_id"])
            d["conclusion"] = _decrypt(r["conclusion"], key, r["belief_id"]) if key else "[erased]"
        d["quarantined_at"] = self._quarantined_at(r["belief_id"])
        d["source_available"] = self._available(r["source_id"]) or self.conn.execute(
            "SELECT 1 FROM summaries WHERE summary_id=?", (r["source_id"],)).fetchone() is not None
        return d

    def query_belief_as_of(self, topic: str, as_of_tx: str, valid_at: str) -> List[Dict[str, Any]]:
        """AUDIT VIEW: what the system believed at as_of_tx about valid_at. Quarantined beliefs are
        returned FLAGGED (quarantined_at / quarantined_as_of_query), so history is never rewritten."""
        as_of_tx, valid_at = ts(as_of_tx), ts(valid_at)
        rows = self.conn.execute(
            """SELECT * FROM beliefs WHERE topic=? AND tx_from<=? AND (tx_to IS NULL OR tx_to>?)
               AND valid_from<=? AND (valid_to IS NULL OR valid_to>?) ORDER BY tx_from""",
            (topic, as_of_tx, as_of_tx, valid_at, valid_at)).fetchall()
        out = []
        for r in rows:
            d = self._decode_belief(r)
            d["quarantined_as_of_query"] = bool(d["quarantined_at"] and d["quarantined_at"] <= as_of_tx)
            out.append(d)
        return out

    def active_beliefs(self, topic: str, valid_at: str, now: str) -> List[Dict[str, Any]]:
        """BEHAVIOR VIEW: beliefs allowed to drive action now (not superseded, not quarantined)."""
        now = ts(now)
        return [b for b in self.query_belief_as_of(topic, now, valid_at)
                if not (b["quarantined_at"] and b["quarantined_at"] <= now)]

    # --------------------------------------------------------------- quarantine
    def _quarantined_at(self, item_id: str) -> Optional[str]:
        found: List[str] = []

        def q(target: str) -> None:
            r = self.conn.execute("SELECT at FROM quarantine WHERE target_id=?", (target,)).fetchone()
            if r:
                found.append(r[0])

        q(item_id)
        s = self.conn.execute("SELECT root_ids_json FROM summaries WHERE summary_id=?", (item_id,)).fetchone()
        if s:
            for rid in json.loads(s[0]):
                q(rid)
        b = self.conn.execute("SELECT source_id FROM beliefs WHERE belief_id=?", (item_id,)).fetchone()
        if b:
            sub = self._quarantined_at(b[0])
            if sub:
                found.append(sub)
        return min(found) if found else None

    def quarantine_record(self, record_id: str, at: str, reason: str, actor: str = "system") -> Dict[str, List[str]]:
        at = ts(at)
        if not self._record_row(record_id):
            raise ValueError("record not found")
        with self.conn:
            self.conn.execute("INSERT INTO quarantine VALUES(?,?,?,?)", (record_id, "record", at, reason))
            self._audit(at, actor, "quarantine", {"record_id": record_id, "reason": reason})
        sums = [r["summary_id"] for r in self.conn.execute(
            "SELECT summary_id, root_ids_json FROM summaries WHERE root_ids_json LIKE ?", (f'%"{record_id}"%',))
            if record_id in json.loads(r["root_ids_json"])]
        beliefs = [r["belief_id"] for r in self.conn.execute("SELECT belief_id, source_id FROM beliefs")
                   if r["source_id"] == record_id or r["source_id"] in sums]
        return {"summaries": sums, "beliefs": beliefs}

    # -------------------------------------------------------------- governance
    def _foundation_row(self) -> Optional[sqlite3.Row]:
        return self.conn.execute("SELECT * FROM constitution ORDER BY version DESC LIMIT 1").fetchone()

    def foundation_current(self) -> Optional[Dict[str, Any]]:
        r = self._foundation_row()
        if not r:
            return None
        return {"version": r["version"], "principles": json.loads(r["principles_json"]),
                "stewards": json.loads(r["stewards_json"]), "effective_at": r["effective_at"]}

    def initialize_foundation(self, principles: Dict[str, Any], stewards: Dict[str, str], effective_at: str) -> int:
        """stewards = {steward_id: ed25519_public_key_hex}. One-time; AI identities refused."""
        if self._foundation_row():
            raise PermissionError("constitution already initialized; use governed amendments")
        if not stewards or any(s.startswith("ai:") for s in stewards):
            raise PermissionError("stewards must be non-empty and human (no 'ai:' identities)")
        effective_at = ts(effective_at)
        with self.conn:
            cur = self.conn.execute(
                "INSERT INTO constitution(principles_json, stewards_json, rationale, proposal_id, approvals_json, "
                "effective_at) VALUES(?,?,?,?,?,?)",
                (canon(principles), canon(stewards), "Initial constitution", None, "[]", effective_at))
            self._audit(effective_at, "human_founder", "constitution_init", {"stewards": sorted(stewards)})
        return int(cur.lastrowid)

    def propose_foundational_amendment(self, proposer: str, proposed_principles: Dict[str, Any], rationale: str,
                                       impact_assessment: str, created_at: str,
                                       proposed_stewards: Optional[Dict[str, str]] = None,
                                       consequential: bool = True) -> str:
        """Anyone (including the AI) may propose. Proposing changes nothing."""
        cur = self.foundation_current()
        if not cur:
            raise PermissionError("no constitution")
        stewards = proposed_stewards if proposed_stewards is not None else cur["stewards"]
        if not stewards or any(s.startswith("ai:") for s in stewards):
            raise PermissionError("resulting steward roster must be non-empty and human")
        created_at = ts(created_at)
        pid = f"PROP-{uuid.uuid4().hex[:8]}"
        digest = _sha256(canon({"proposal_id": pid, "principles": proposed_principles, "stewards": stewards,
                                "rationale": rationale, "created_at": created_at, "consequential": consequential}))
        with self.conn:
            self.conn.execute("INSERT INTO proposals VALUES(?,?,?,?,?,?,?,?,?)",
                              (pid, proposer, canon(proposed_principles), canon(stewards), rationale,
                               impact_assessment, int(consequential), created_at, digest))
            self._audit(created_at, proposer, "amendment_proposed", {"proposal_id": pid, "digest": digest})
        return pid

    def proposal_digest(self, proposal_id: str) -> str:
        return self.conn.execute("SELECT digest FROM proposals WHERE proposal_id=?", (proposal_id,)).fetchone()[0]

    def _verify_quorum(self, digest_hex: str, approvals: Sequence[Tuple[str, str]], consequential: bool) -> List[str]:
        cur = self.foundation_current()
        if not cur:
            raise PermissionError("no constitution")
        stewards, n = cur["stewards"], len(cur["stewards"])
        need = math.ceil(2 * n / 3) if consequential else n // 2 + 1
        valid = set()
        for sid, sig in approvals:
            if sid.startswith("ai:") or sid not in stewards:
                continue
            try:
                Ed25519PublicKey.from_public_bytes(bytes.fromhex(stewards[sid])).verify(
                    bytes.fromhex(sig), bytes.fromhex(digest_hex))
                valid.add(sid)
            except (InvalidSignature, ValueError):
                continue
        if len(valid) < need:
            raise PermissionError(f"quorum not met: {len(valid)}/{need} valid signatures from the CURRENT stewards")
        return sorted(valid)

    def approve_amendment(self, proposal_id: str, approvals: Sequence[Tuple[str, str]], effective_at: str) -> int:
        p = self.conn.execute("SELECT * FROM proposals WHERE proposal_id=?", (proposal_id,)).fetchone()
        if not p:
            raise ValueError("unknown proposal")
        if self.conn.execute("SELECT 1 FROM constitution WHERE proposal_id=?", (proposal_id,)).fetchone():
            raise ValueError("proposal already applied")
        effective_at = ts(effective_at)
        signers = self._verify_quorum(p["digest"], approvals, bool(p["consequential"]))
        if p["consequential"] and effective_at < add_days(p["created_at"], COOLING_OFF_DAYS):
            raise PermissionError(f"cooling-off: consequential amendments take effect >= {COOLING_OFF_DAYS} days after proposal")
        with self.conn:
            cur = self.conn.execute(
                "INSERT INTO constitution(principles_json, stewards_json, rationale, proposal_id, approvals_json, "
                "effective_at) VALUES(?,?,?,?,?,?)",
                (p["principles_json"], p["stewards_json"], p["rationale"], proposal_id,
                 canon([[s, sig] for s, sig in approvals if s in signers]), effective_at))
            self._audit(effective_at, "stewards", "amendment_applied",
                        {"proposal_id": proposal_id, "signers": signers, "version": cur.lastrowid})
        return int(cur.lastrowid)

    # ------------------------------------------------------ purge and erasure
    def purge_digest(self, record_id: str, reason_class: str) -> str:
        rec = self._record_row(record_id)
        return _sha256(f"purge|{record_id}|{rec['content_hash']}|{reason_class}")

    def authorize_purge(self, record_id: str, approvals: Sequence[Tuple[str, str]], at: str, reason_class: str) -> str:
        """Permanent deletion of a (non-private-erasure) record. Only archived/staged material; steward quorum."""
        at = ts(at)
        if not self._record_row(record_id):
            raise ValueError("record not found")
        st = self._state(record_id)
        if st["status"] not in ("staged_for_deletion", "archived", "cold"):
            raise PermissionError("preserved, active or held material is protected from purge")
        signers = self._verify_quorum(self.purge_digest(record_id, reason_class), approvals, True)
        pv = self.conn.execute("SELECT policy_version FROM consolidation_decisions WHERE decision_id=?",
                               (st["decision_id"],)).fetchone()[0]
        tid = f"T-{uuid.uuid4().hex[:8]}"
        with self.conn:
            self.conn.execute("UPDATE purge_gate SET open=1")
            self.conn.execute("DELETE FROM canonical_records WHERE record_id=?", (record_id,))
            self.conn.execute("UPDATE purge_gate SET open=0")
            self.conn.execute("DELETE FROM idx WHERE item_id=?", (record_id,))
            self.conn.execute("INSERT INTO tombstones VALUES(?,?,?,?,?,?,?)",
                              (tid, st["layer"], reason_class, pv, st["decision_id"], canon(signers), at))
            self._audit(at, "stewards", "purge", {"tombstone_id": tid, "record_class": st["layer"],
                                                  "reason_class": reason_class, "policy_version": pv})
        return tid

    def erase_subject(self, subject_ref: str, at: str, reason_class: str = "subject_request",
                      external_copies_exist: bool = False, actor: str = "system") -> Dict[str, Any]:
        """Cryptographic erasure: destroy the subject's key (and scrub registered vault backups).
        Records, summaries and beliefs derived from the subject all become unreadable together."""
        at = ts(at)
        sid = self.vault.pseudonym(subject_ref)
        counts = {r[0]: r[1] for r in self.conn.execute(
            "SELECT artifact_type, COUNT(*) FROM dependencies WHERE subject_id=? GROUP BY artifact_type", (sid,))}
        v = self.vault.destroy(sid, at)
        complete = (not external_copies_exist) and not v["backups_unreachable"]
        status = {
            "subject_id": sid, "cryptographic_keys_destroyed": v["destroyed"], "artifacts_covered": counts,
            "vault_backups_scrubbed": v["backups_scrubbed"], "vault_backups_unreachable": v["backups_unreachable"],
            "complete_erasure_guaranteed": complete,
            "residual_risks": [
                "Ciphertext remains in the primary DB and in main-DB backups; unreadable without the destroyed key.",
                "Plaintext copied or exported outside managed stores cannot be reached by this system.",
                "Anyone holding the vault salt can re-derive this pseudonym from a guessed subject_ref.",
            ],
        }
        with self.conn:
            self.conn.execute("DELETE FROM idx WHERE item_id IN (SELECT artifact_id FROM dependencies WHERE subject_id=?)", (sid,))
            self.conn.execute("INSERT INTO deletion_receipts VALUES(?,?,?,?)",
                              (f"RCPT-{uuid.uuid4().hex[:8]}", sid,
                               canon({"reason_class": reason_class, "artifacts_covered": counts,
                                      "keys_destroyed": v["destroyed"], "complete": complete,
                                      "policy_version": self.policy_version}), at))
            self._audit(at, actor, "erase_subject", {"subject_id": sid, "reason_class": reason_class,
                                                     "artifacts_covered": counts, "complete": complete})
        return status

    def reconcile_erasures(self) -> List[str]:
        """After restoring an OLD main-DB backup: the vault remembers erasures the backup doesn't."""
        done = []
        with self.conn:
            for pseud, at in self.vault.erased_list():
                if not self.conn.execute("SELECT 1 FROM deletion_receipts WHERE subject_id=?", (pseud,)).fetchone():
                    self.conn.execute("INSERT INTO deletion_receipts VALUES(?,?,?,?)",
                                      (f"RCPT-{uuid.uuid4().hex[:8]}", pseud,
                                       canon({"reconciled_after_restore": True, "keys_destroyed": True}), at))
                    self._audit(at, "system", "erasure_reconciled", {"subject_id": pseud})
                    done.append(pseud)
        return done

    # ------------------------------------------------------ retrieval + models
    def register_embedder(self, version: str, fn: Callable[[str], List[float]]) -> None:
        self._embedders[version] = fn

    def active_model(self) -> str:
        return self.conn.execute("SELECT v FROM meta WHERE k='active_model'").fetchone()[0]

    def _index_item(self, item_id: str, kind: str, text: str, version: Optional[str] = None) -> None:
        version = version or self.active_model()
        fn = self._embedders.get(version)
        if fn is None:
            raise RuntimeError(f"embedder for {version!r} not registered; call register_embedder()")
        self.conn.execute("INSERT OR REPLACE INTO idx VALUES(?,?,?,?)", (item_id, kind, version, json.dumps(fn(text))))

    def search_index(self, query: str, k: int = 5, model_version: Optional[str] = None) -> List[str]:
        version = model_version or self.active_model()
        fn = self._embedders.get(version)
        if fn is None:
            raise RuntimeError(f"embedder for {version!r} not registered; call register_embedder()")
        qv = fn(query)
        scored = []
        for r in self.conn.execute("SELECT item_id, kind, vec_json FROM idx WHERE model_version=?", (version,)):
            if self._quarantined_at(r["item_id"]):
                continue
            if r["kind"] == "record" and not self._available(r["item_id"]):
                continue
            score = sum(a * b for a, b in zip(qv, json.loads(r["vec_json"])))
            if score >= 0.1:
                scored.append((-score, r["item_id"]))
        return [i for _, i in sorted(scored)[:k]]

    def replace_model_and_rebuild_index(self, new_version: str, embedder: Optional[Callable[[str], List[float]]] = None,
                                        golden_queries: Sequence[str] = (), k: int = 5, force: bool = False) -> Dict[str, Any]:
        """Rebuild the derived index from canonical text. Goes live only if golden queries return the
        same top-k sets under old and new models (or force=True)."""
        if embedder:
            self.register_embedder(new_version, embedder)
        old = self.active_model()
        items = [(r["record_id"], "record", r["content"]) for r in
                 self.conn.execute("SELECT record_id, content FROM canonical_records WHERE encrypted=0")]
        for r in self.conn.execute("SELECT * FROM summaries WHERE encrypted=0"):
            items.append((r["summary_id"], "summary", self._summary_body(r)["content"]))
        with self.conn:
            self.conn.execute("DELETE FROM idx WHERE model_version=?", (new_version,))
            for iid, kind, text in items:
                self._index_item(iid, kind, text, new_version)
        mismatches = []
        for q in golden_queries:
            a, b = set(self.search_index(q, k, old)), set(self.search_index(q, k, new_version))
            if a != b:
                mismatches.append({"query": q, "old": sorted(a), "new": sorted(b)})
        switched = force or not mismatches
        with self.conn:
            if switched:
                self.conn.execute("UPDATE meta SET v=? WHERE k='active_model'", (new_version,))
            self._audit(datetime.utcnow().strftime(_TS_OUT), "system", "model_swap",
                        {"from": old, "to": new_version, "switched": switched, "mismatches": len(mismatches)})
        return {"rebuilt": len(items), "switched": switched, "mismatches": mismatches, "from": old, "to": new_version}

    def trace(self, item_id: str) -> Optional[Dict[str, Any]]:
        b = self.conn.execute("SELECT * FROM beliefs WHERE belief_id=?", (item_id,)).fetchone()
        if b:
            return {"kind": "belief", "source": b["source_id"], "supersedes": b["supersedes"],
                    "source_trace": self.trace(b["source_id"])}
        s = self.get_summary(item_id)
        if s:
            return {"kind": "summary", "parents": s["parent_ids"], "roots": s["root_evidence_ids"],
                    "missing_evidence": s["missing_evidence"]}
        r = self._record_row(item_id)
        if r:
            return {"kind": "record", "origin": r["origin"], "created_at": r["created_at"],
                    "content_hash": r["content_hash"]}
        return None

    # --------------------------------------------------- integrity + recovery
    def verify_integrity(self) -> Dict[str, Any]:
        bad, unverifiable, n = [], [], 0
        for r in self.conn.execute("SELECT * FROM canonical_records").fetchall():
            n += 1
            try:
                if r["encrypted"]:
                    key = self.vault.get_key(r["subject_id"])
                    if key is None:
                        unverifiable.append(r["record_id"])
                        continue
                    ok = _mac(key, _decrypt(r["content"], key, r["record_id"])) == r["content_hash"]
                else:
                    ok = _sha256(r["content"]) == r["content_hash"]
            except (InvalidTag, ValueError):
                ok = False
            if not ok:
                bad.append(r["record_id"])
        chain_ok, bad_seq, entries = self._audit_chain_status()
        return {"records_checked": n, "hash_mismatches": bad, "unverifiable_erased": unverifiable,
                "audit_chain_ok": chain_ok, "audit_first_bad_seq": bad_seq, "audit_entries": entries,
                "ok": not bad and chain_ok}

    def backup_to_file(self, path: str) -> str:
        """Snapshot of the MAIN database only (no keys). Returns the SHA-256 to pin."""
        self.conn.commit()
        dest = sqlite3.connect(path)
        self.conn.backup(dest)
        dest.close()
        return _file_sha256(path)

    @classmethod
    def restore_from_file(cls, backup_path: str, restored_path: str, expected_sha256: str,
                          vault: KeyVault, **kwargs: Any) -> "CenturyMemorySystem":
        if _file_sha256(backup_path) != expected_sha256:
            raise ValueError("backup checksum mismatch; refusing to restore")
        shutil.copyfile(backup_path, restored_path)
        mem = cls(restored_path, vault=vault, **kwargs)
        mem.reconciled_erasures = mem.reconcile_erasures()
        mem.restore_report = mem.verify_integrity()
        return mem


# ----------------------------------------------------------------------------
# Honest limits (read these)
#  1. Triggers stop the application and casual mistakes. Anyone with raw DB write access can drop
#     them. The hash-chained audit log and verify_integrity() DETECT that; true enforcement needs
#     WORM storage / a separate DB role / off-site anchoring of the latest audit hash.
#  2. Erasure covers what this system manages. It cannot reach copies made elsewhere, and a
#     main-DB backup keeps ciphertext (useless without the destroyed key).
#  3. Vault backups protect keys but must be scrubbed on erasure; unreachable ones are reported.
#  4. Private records are NOT indexed for semantic search (embeddings leak content).
#  5. Quarantine propagates to summaries and beliefs sourced from the record; beliefs derived
#     from other beliefs are not traced transitively.
#  6. Consolidation signals (novelty, relevance...) are still supplied by the caller. This code
#     governs and audits the decision; it does not judge importance. audit_discards() lets a later
#     policy catch earlier misses, but only for signals that were recorded correctly.
#  7. Steward private keys must live offline, outside this process.
#  8. The hash-trick embedder is a stand-in; plug in a real model via register_embedder().
# ----------------------------------------------------------------------------
