import hashlib
import logging
import os
import random
import uuid
import redis
import redis.asyncio as aioredis
from y_py import YDoc, apply_update, encode_state_as_update, encode_state_vector

from django.db import IntegrityError
from django.utils import timezone
from django.conf import settings
from projects.models import Project
from codes.models import Code

logger = logging.getLogger(__name__)

REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379/0")
ASYNC_REDIS = aioredis.from_url(REDIS_URL)
SYNC_REDIS = redis.from_url(REDIS_URL)

ACTIVE_PROJECTS_SET = "projects:active"     # set of all active projects (projects with at least one active editor)
DIRTY_PROJECTS_SET = "projects:dirty"       # set of all projects that have been edited after the autosave
YDOC_TTL_SECONDS = 86400
COMPACT_EMPTY_MIN_BYTES = 16 * 1024         # minimum encoded YDoc size before room-empty compaction triggers
COMPACT_MAX_CANDIDATE_NUM = 2               # candidate must be <= 2/3 of current state size ...
COMPACT_MAX_CANDIDATE_DEN = 3
COMPACT_MIN_SAVINGS_BYTES = 8 * 1024        # ... OR save at least 8 KB

# Atomically clear dirty marker only if Redis doc bytes didn't change mid-persist
CLEAR_DIRTY_IF_UNCHANGED_LUA = """
local cur = redis.call('GET', KEYS[1])
if (not cur) or (cur == ARGV[1]) then
    return redis.call('SREM', KEYS[2], ARGV[2])
end
return 0
"""

# Atomically swap compacted state+SV+epoch(+optional saved_hash) only if room is
# still empty and YDoc bytes did not change since extraction.
# Returns: 1 = swapped, 0 = room non-empty (joiner arrived), -1 = state changed.
COMPACT_SWAP_IF_EMPTY_AND_UNCHANGED_LUA = """
if redis.call('HLEN', KEYS[5]) ~= 0 then
    return 0
end
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
    return -1
end
local ttl = tonumber(ARGV[5])
redis.call('SET', KEYS[1], ARGV[2], 'EX', ttl)
redis.call('SET', KEYS[2], ARGV[3], 'EX', ttl)
redis.call('SET', KEYS[3], ARGV[4], 'EX', ttl)
if ARGV[6] ~= '' then
    redis.call('SET', KEYS[4], ARGV[6], 'EX', ttl)
end
return 1
"""


def _write_varuint(buf, num):
    while num > 0x7F:
        buf.append((num & 0x7F) | 0x80)
        num >>= 7
    buf.append(num)


def _write_varstring(buf, text):
    raw = text.encode("utf-8")
    _write_varuint(buf, len(raw))
    buf.extend(raw)

# TODO: swap to pycrdt.. i cant believe gemini was able to find this leak AND create a workaround from scratch. crazy times we live in huh
def encode_initial_ytext_state(text, root_name="codetext", client_id=None):
    """Build a fresh Yjs v1 YText update + state vector without calling y_py.get_text().

    y-py 0.6.2 leaks the entire Rust YDoc whenever YDoc.get_text() is called;
    encoding the single-item initial doc directly in lib0 v1 avoids leaking on cold loads.
    """
    if not text:
        return b"\x00\x00", b"\x00"

    if client_id is None:
        client_id = random.randint(1, 2**31 - 1)

    buf = bytearray()
    _write_varuint(buf, 1)              # 1 client block
    _write_varuint(buf, 1)              # 1 struct
    _write_varuint(buf, client_id)      # client_id
    _write_varuint(buf, 0)              # clock = 0
    buf.append(4)                       # ContentString, no origin/right_origin/parent_sub
    buf.append(1)                       # root named shared type
    _write_varstring(buf, root_name)
    _write_varstring(buf, text)
    buf.append(0)                       # empty delete set

    # Yjs / yrs default clock length counts UTF-16 code units
    utf16_len = len(text.encode("utf-16-le")) // 2
    sv = bytearray()
    _write_varuint(sv, 1)
    _write_varuint(sv, client_id)
    _write_varuint(sv, utf16_len)
    return bytes(buf), bytes(sv)


def compute_ydoc_state_hash(bytes_val, epoch_str=""):
    return hashlib.sha256(bytes_val + b"\x00" + epoch_str.encode("utf-8")).hexdigest()


def ydoc_key(project_id):
    return f"project_ydoc:{project_id}"     # contains the ydoc bytes for a specific project

def ydoc_sv_key(project_id):
    return f"project_ydoc_sv:{project_id}"  # cached Yjs state vector for the bytes at ydoc_key

def ydoc_saved_hash_key(project_id):
    return f"project_ydoc_saved_hash:{project_id}"  # hash of last Redis state whose text was written to Postgres

def ydoc_epoch_key(project_id):
    return f"project_ydoc_epoch:{project_id}"  # tracks current YDoc history lineage

def ydoc_lock_key(project_id):
    return f"project_ydoc:{project_id}:lock"   # lock for YDoc edits/init in Redis

def persist_lock_key(project_id):
    return f"lock:project_persist:{project_id}"  # lock for DB saves per project

def active_set_key(project_id):
    return f"project_active:{project_id}"   # list of all user ids currently in a room

def voice_room_key(project_id):
    return f"voice_room:{project_id}"       # voice chat participants

def user_profile_key(user_id):
    return f"user_profile:{user_id}"        # email and color for that user


def cleanup_project_redis_keys(project_id):
    pipe = SYNC_REDIS.pipeline(transaction=False)
    pipe.delete(
        ydoc_key(project_id),
        ydoc_sv_key(project_id),
        ydoc_epoch_key(project_id),
        ydoc_saved_hash_key(project_id),
        active_set_key(project_id),
        voice_room_key(project_id),
    )
    pipe.srem(ACTIVE_PROJECTS_SET, str(project_id))
    pipe.srem(DIRTY_PROJECTS_SET, str(project_id))
    pipe.execute()


def reset_ephemeral_ws_presence():
    """Clear stale live-socket presence keys on ASGI boot after an ungraceful crash.

    Keeps project_ydoc/sv/epoch/saved_hash, projects:dirty, profiles, and daily stats intact.
    """
    try:
        keys = list(SYNC_REDIS.scan_iter("project_active:*"))
        keys.extend(SYNC_REDIS.scan_iter("voice_room:*"))
        keys.append(ACTIVE_PROJECTS_SET)
        keys.append("current_ws_connections")
        if keys:
            SYNC_REDIS.delete(*keys)
    except Exception as e:
        print(f"Non-fatal error resetting ephemeral WS presence on boot: {e}")


def clear_dirty_if_unchanged(project_id, expected_bytes):
    if expected_bytes is None:
        SYNC_REDIS.srem(DIRTY_PROJECTS_SET, str(project_id))
        return
    SYNC_REDIS.eval(
        CLEAR_DIRTY_IF_UNCHANGED_LUA,
        2,
        ydoc_key(project_id),
        DIRTY_PROJECTS_SET,
        expected_bytes,
        str(project_id),
    )


def persist_ydoc_to_db(project_id):
    """Persist the plain-text content of the Redis YDoc to PostgreSQL."""
    try:
        # Read state, epoch, and last-saved hash atomically in one RTT
        bytes_val, epoch_val, saved_hash = SYNC_REDIS.mget(
            ydoc_key(project_id),
            ydoc_epoch_key(project_id),
            ydoc_saved_hash_key(project_id),
        )
        if not bytes_val:
            return False

        epoch_str = epoch_val.decode("utf-8") if isinstance(epoch_val, bytes) else (epoch_val or "")

        state_hash = compute_ydoc_state_hash(bytes_val, epoch_str)
        if isinstance(saved_hash, bytes):
            saved_hash = saved_hash.decode("utf-8", errors="ignore")
        if saved_hash == state_hash:
            print("Skipped DB save: No changes detected (hash match, no DB read)")
            _refresh_ydoc_ttls(project_id, epoch_str)
            return True

        # Check CRDT byte cap before building a YDoc
        ydoc_byte_size = len(bytes_val)
        if ydoc_byte_size > settings.MAX_MESSAGE_SIZE:
            print(f"Skipping save: project {project_id} exceeds 70 KB cap ({ydoc_byte_size} CRDT bytes)")
            _refresh_ydoc_ttls(project_id, epoch_str)
            return False

        ydoc = YDoc()
        apply_update(ydoc, bytes_val)
        text = str(ydoc.get_text("codetext"))

        byte_size = len(text.encode("utf-8"))
        print(f"YDoc size: {byte_size} bytes (CRDT: {ydoc_byte_size} bytes)")
        if byte_size > settings.MAX_MESSAGE_SIZE:
            print(f"Skipping save: project {project_id} exceeds 70 KB cap ({byte_size}/{ydoc_byte_size} bytes)")
            _refresh_ydoc_ttls(project_id, epoch_str)
            return False

        # Blind text-only UPDATE so Postgres never sends blobs back through the pooler
        fields = {
            "content": text,
            "updated_at": timezone.now(),
        }
        updated = Code.objects.filter(project_id=project_id).update(**fields)
        if not updated:
            if not Project.objects.filter(id=project_id).exists():
                raise Project.DoesNotExist
            try:
                Code.objects.create(project_id=project_id, **fields)
            except IntegrityError:
                Code.objects.filter(project_id=project_id).update(**fields)
        print(f"Saved {len(text)} chars to DB (CRDT state stays in Redis)")

        # Record saved hash and refresh all 24h TTLs in one pipeline
        pipe = SYNC_REDIS.pipeline(transaction=False)
        pipe.set(ydoc_saved_hash_key(project_id), state_hash, ex=YDOC_TTL_SECONDS)
        pipe.expire(ydoc_key(project_id), YDOC_TTL_SECONDS)
        pipe.expire(ydoc_sv_key(project_id), YDOC_TTL_SECONDS)
        if epoch_str:
            pipe.expire(ydoc_epoch_key(project_id), YDOC_TTL_SECONDS)
        pipe.execute()
        return True

    except Project.DoesNotExist:
        # Project was permanently removed; clean up Redis keys
        print(f"Project {project_id} not found. Cleaning up Redis keys.")
        cleanup_project_redis_keys(project_id)
        return False

    except Exception as e:
        print(f"Error persisting YDoc text to DB for project {project_id}: {e}")
        raise


def _refresh_ydoc_ttls(project_id, epoch_str=""):
    """Keep the document warm in Redis for 24 hours, then expire to bound RAM."""
    pipe = SYNC_REDIS.pipeline(transaction=False)
    pipe.expire(ydoc_key(project_id), YDOC_TTL_SECONDS)
    pipe.expire(ydoc_sv_key(project_id), YDOC_TTL_SECONDS)
    pipe.expire(ydoc_saved_hash_key(project_id), YDOC_TTL_SECONDS)
    if epoch_str:
        pipe.expire(ydoc_epoch_key(project_id), YDOC_TTL_SECONDS)
    pipe.execute()


def extract_ydoc_content(bytes_val):
    """Extract current plain text and final drawings (stripping legacy _liveId partials).

    Uses y_py get_text()/get_array(), which leak Rust YDoc memory in y-py 0.6.2,
    so this must only run in the recycled Celery worker — never in Daphne.
    """
    ydoc = YDoc()
    apply_update(ydoc, bytes_val)
    text = str(ydoc.get_text("codetext"))
    raw_drawings = list(ydoc.get_array("drawings"))
    drawings = [
        item for item in raw_drawings
        if not (isinstance(item, dict) and "_liveId" in item)
    ]
    return text, drawings


def is_compaction_worthwhile(
    old_bytes_len,
    new_bytes_len,
    max_ratio_num=COMPACT_MAX_CANDIDATE_NUM,
    max_ratio_den=COMPACT_MAX_CANDIDATE_DEN,
    min_savings_bytes=COMPACT_MIN_SAVINGS_BYTES,
):
    """Decide from actual candidate bytes whether compaction saves enough to swap epochs.

    Drawings encode far more compactly in CRDT binary than as JSON, so deciding from
    actual candidate bytes avoids misjudging drawing-heavy projects.
    """
    if new_bytes_len >= old_bytes_len:
        return False
    if max_ratio_num is not None and (new_bytes_len * max_ratio_den <= old_bytes_len * max_ratio_num):
        return True
    return (old_bytes_len - new_bytes_len) >= min_savings_bytes


def build_compacted_ydoc(text, drawings):
    """Build a fresh history-free YDoc containing only current text and final drawings.

    Must only run in the recycled Celery worker (calls y_py get_text()/get_array()).
    """
    fresh = YDoc()
    if text or drawings:
        with fresh.begin_transaction() as txn:
            if text:
                fresh.get_text("codetext").extend(txn, text)
            if drawings:
                fresh.get_array("drawings").extend(txn, drawings)
    return encode_state_as_update(fresh), encode_state_vector(fresh)


def verify_compacted_ydoc(new_bytes, expected_text, expected_drawings, old_bytes_len):
    """Verify compacted YDoc matches visible content exactly and actually shrank."""
    if not new_bytes or len(new_bytes) >= old_bytes_len:
        new_len = len(new_bytes) if new_bytes else 0
        return False, f"fresh state is not smaller ({new_len} >= {old_bytes_len})"

    verify_doc = YDoc()
    apply_update(verify_doc, new_bytes)
    verify_text = str(verify_doc.get_text("codetext"))
    if verify_text != expected_text:
        return (
            False,
            f"text mismatch (expected {len(expected_text)} chars, got {len(verify_text)} chars)",
        )

    verify_drawings = list(verify_doc.get_array("drawings"))
    if verify_drawings != expected_drawings:
        return (
            False,
            f"drawings mismatch (expected {len(expected_drawings)} items, got {len(verify_drawings)} items)",
        )

    return True, None


def build_and_verify_compacted_ydoc(
    bytes_val,
    min_bytes=COMPACT_EMPTY_MIN_BYTES,
    max_ratio_num=COMPACT_MAX_CANDIDATE_NUM,
    max_ratio_den=COMPACT_MAX_CANDIDATE_DEN,
    min_savings_bytes=COMPACT_MIN_SAVINGS_BYTES,
):
    """Evaluate thresholds from actual candidate bytes, rebuild fresh YDoc, and verify losslessly."""
    old_bytes_len = len(bytes_val)
    if old_bytes_len <= min_bytes:
        return {"status": "below_threshold"}

    text, drawings = extract_ydoc_content(bytes_val)
    text_bytes = len(text.encode("utf-8"))
    new_bytes, new_sv = build_compacted_ydoc(text, drawings)

    if not is_compaction_worthwhile(
        old_bytes_len,
        len(new_bytes),
        max_ratio_num=max_ratio_num,
        max_ratio_den=max_ratio_den,
        min_savings_bytes=min_savings_bytes,
    ):
        return {"status": "below_threshold"}

    ok, reason = verify_compacted_ydoc(new_bytes, text, drawings, old_bytes_len)
    if not ok:
        return {
            "status": "verify_failed",
            "reason": reason,
            "old_bytes_len": old_bytes_len,
        }

    return {
        "status": "compacted",
        "new_bytes": new_bytes,
        "new_sv": new_sv,
        "old_bytes_len": old_bytes_len,
        "text_bytes": text_bytes,
        "drawings_count": len(drawings),
    }


def compact_ydoc_if_empty(project_id):
    """Compact an empty room's bloated Redis YDoc under the per-project edit lock.

    Runs only in recycled Celery workers. Safe against concurrent joiners: re-checks
    HLEN == 0 inside the lock and again atomically in Redis Lua at commit time alongside
    a compare-and-swap on the doc bytes so a client connecting via lock-free MGET can
    never observe a mixed lineage or edit against an obsolete epoch.

    Returns a summary dict (truthy) on swap, or None if skipped/aborted.
    """
    if SYNC_REDIS.hlen(active_set_key(project_id)) != 0:
        return None

    lock = SYNC_REDIS.lock(ydoc_lock_key(project_id), timeout=10, blocking_timeout=2)
    if not lock.acquire(blocking=True):
        return None

    try:
        if SYNC_REDIS.hlen(active_set_key(project_id)) != 0:
            return None

        bytes_val, _sv_val, epoch_val, saved_hash_val = SYNC_REDIS.mget(
            ydoc_key(project_id),
            ydoc_sv_key(project_id),
            ydoc_epoch_key(project_id),
            ydoc_saved_hash_key(project_id),
        )
        if not bytes_val:
            return None

        result = build_and_verify_compacted_ydoc(
            bytes_val,
            min_bytes=COMPACT_EMPTY_MIN_BYTES,
            max_ratio_num=COMPACT_MAX_CANDIDATE_NUM,
            max_ratio_den=COMPACT_MAX_CANDIDATE_DEN,
            min_savings_bytes=COMPACT_MIN_SAVINGS_BYTES,
        )
        if result["status"] == "below_threshold":
            return None
        if result["status"] == "verify_failed":
            logger.error(
                "YDoc compaction aborted for project %s: verification failed (%s); keeping old state (%d bytes)",
                project_id,
                result["reason"],
                result["old_bytes_len"],
            )
            return None

        old_epoch = (
            epoch_val.decode("utf-8")
            if isinstance(epoch_val, bytes)
            else (epoch_val or "")
        )
        old_saved_hash = (
            saved_hash_val.decode("utf-8", errors="ignore")
            if isinstance(saved_hash_val, bytes)
            else (saved_hash_val or "")
        )
        text_already_saved = bool(
            old_saved_hash and old_saved_hash == compute_ydoc_state_hash(bytes_val, old_epoch)
        )

        new_epoch = uuid.uuid4().hex
        new_bytes = result["new_bytes"]
        new_sv = result["new_sv"]
        new_saved_hash = (
            compute_ydoc_state_hash(new_bytes, new_epoch) if text_already_saved else ""
        )

        swapped = SYNC_REDIS.eval(
            COMPACT_SWAP_IF_EMPTY_AND_UNCHANGED_LUA,
            5,
            ydoc_key(project_id),
            ydoc_sv_key(project_id),
            ydoc_epoch_key(project_id),
            ydoc_saved_hash_key(project_id),
            active_set_key(project_id),
            bytes_val,
            new_bytes,
            new_sv,
            new_epoch,
            str(YDOC_TTL_SECONDS),
            new_saved_hash,
        )
        if swapped != 1:
            return None

        logger.info(
            "Compacted YDoc project=%s old_bytes=%d new_bytes=%d text_bytes=%d drawings=%d",
            project_id,
            result["old_bytes_len"],
            len(new_bytes),
            result["text_bytes"],
            result["drawings_count"],
        )
        return {
            "new_bytes": new_bytes,
            "new_sv": new_sv,
            "new_epoch": new_epoch,
            "old_bytes_len": result["old_bytes_len"],
            "text_bytes": result["text_bytes"],
            "drawings_count": result["drawings_count"],
            "text_saved": text_already_saved,
        }
    except Exception as e:
        logger.error("Error compacting YDoc for project %s: %s", project_id, e)
        return None
    finally:
        try:
            lock.release()
        except Exception:
            pass
