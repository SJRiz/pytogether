import hashlib
import os
import redis
import redis.asyncio as aioredis
from y_py import YDoc, apply_update

from django.db import IntegrityError
from django.utils import timezone
from django.conf import settings
from projects.models import Project
from codes.models import Code

REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379/0")
ASYNC_REDIS = aioredis.from_url(REDIS_URL)
SYNC_REDIS = redis.from_url(REDIS_URL)

ACTIVE_PROJECTS_SET = "projects:active"     # set of all active projects (projects with at least one active editor)
DIRTY_PROJECTS_SET = "projects:dirty"       # set of all projects that have been edited after the autosave
YDOC_TTL_SECONDS = 86400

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

def persist_ydoc_to_db(project_id):
    """Persist the plain-text content of the Redis YDoc to PostgreSQL.

    The CRDT state itself lives only in Redis (see NOTES for the combined
    fix): Postgres stores durable text, never ydoc_state/ydoc_epoch. The
    hash of the Redis state+epoch whose text was last written lets
    unchanged persists return with zero DB queries and without even
    building a YDoc. Callers hold the per-project persist lock, so the
    hash-check-then-write cannot race another persist.
    """
    try:
        # Django ORM is sync, so we use sync Redis here
        bytes_val = SYNC_REDIS.get(ydoc_key(project_id))
        if not bytes_val:
            return False

        epoch_val = SYNC_REDIS.get(ydoc_epoch_key(project_id))
        epoch_str = epoch_val.decode("utf-8") if isinstance(epoch_val, bytes) else (epoch_val or "")

        # Egress guard, checked before building anything: if this exact
        # state+epoch was already persisted, its text is already in
        # Postgres. (State changing without text changing -- e.g. canvas
        # structs -- just causes one redundant text write below.)
        state_hash = hashlib.sha256(
            bytes_val + b"\x00" + epoch_str.encode("utf-8")
        ).hexdigest()
        saved_hash = SYNC_REDIS.get(ydoc_saved_hash_key(project_id))
        if isinstance(saved_hash, bytes):
            saved_hash = saved_hash.decode("utf-8", errors="ignore")
        if saved_hash == state_hash:
            print("Skipped DB save: No changes detected (hash match, no DB read)")
            _refresh_ydoc_ttls(project_id, epoch_str)
            return True

        ydoc = YDoc()
        apply_update(ydoc, bytes_val)
        text = str(ydoc.get_text("codetext"))

        # Enforce the 70 KB cap on both plain text and binary YDoc state
        byte_size = len(text.encode("utf-8"))
        ydoc_byte_size = len(bytes_val)
        print(f"YDoc size: {byte_size} bytes (CRDT: {ydoc_byte_size} bytes)")
        if byte_size > settings.MAX_MESSAGE_SIZE or ydoc_byte_size > settings.MAX_MESSAGE_SIZE:
            print(f"Skipping save: project {project_id} exceeds 70 KB cap ({byte_size}/{ydoc_byte_size} bytes)")
            return False

        # Blind UPDATE of text only: the stored row is never read back
        # through the pooler. updated_at is set explicitly because
        # queryset update() skips auto_now. ydoc_state/ydoc_epoch columns
        # are deliberately left untouched (Redis-only state; dropping the
        # columns is a later migration).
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
                # A Code row appeared concurrently; update it instead.
                Code.objects.filter(project_id=project_id).update(**fields)
        print(f"Saved {len(text)} chars to DB (CRDT state stays in Redis)")

        # Remember which Redis state Postgres text now reflects, on the
        # same 24h TTL as the state itself.
        SYNC_REDIS.set(ydoc_saved_hash_key(project_id), state_hash)
        _refresh_ydoc_ttls(project_id, epoch_str)
        return True

    except Project.DoesNotExist:
        # Project was permanently removed; clean up Redis keys
        print(f"Project {project_id} not found. Cleaning up Redis keys.")
        SYNC_REDIS.delete(ydoc_key(project_id))
        SYNC_REDIS.delete(ydoc_sv_key(project_id))
        SYNC_REDIS.delete(ydoc_epoch_key(project_id))
        SYNC_REDIS.delete(ydoc_saved_hash_key(project_id))
        SYNC_REDIS.srem(ACTIVE_PROJECTS_SET, str(project_id))
        SYNC_REDIS.srem(DIRTY_PROJECTS_SET, str(project_id))
        SYNC_REDIS.delete(active_set_key(project_id))
        SYNC_REDIS.delete(voice_room_key(project_id))
        return False

    except Exception as e:
        print(f"Error persisting YDoc text to DB for project {project_id}: {e}")
        raise


def _refresh_ydoc_ttls(project_id, epoch_str=""):
    """Keep the document warm in Redis for 24 hours, then expire to bound RAM."""
    SYNC_REDIS.expire(ydoc_key(project_id), YDOC_TTL_SECONDS)
    SYNC_REDIS.expire(ydoc_sv_key(project_id), YDOC_TTL_SECONDS)
    SYNC_REDIS.expire(ydoc_saved_hash_key(project_id), YDOC_TTL_SECONDS)
    if epoch_str:
        SYNC_REDIS.expire(ydoc_epoch_key(project_id), YDOC_TTL_SECONDS)
