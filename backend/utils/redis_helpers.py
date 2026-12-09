import os
import redis
import redis.asyncio as aioredis
from y_py import YDoc, apply_update

from django.db import transaction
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

def ydoc_epoch_key(project_id):
    return f"project_ydoc_epoch:{project_id}"  # lineage identifier for the active YDoc history

def ydoc_lock_key(project_id):
    return f"project_ydoc:{project_id}:lock"   # lock serializing YDoc mutations/init in Redis

def persist_lock_key(project_id):
    return f"lock:project_persist:{project_id}"  # lock serializing DB persistence per project

def active_set_key(project_id):
    return f"project_active:{project_id}"   # list of all user ids currently in a room

def voice_room_key(project_id):
    return f"voice_room:{project_id}"       # voice chat participants

def user_profile_key(user_id):
    return f"user_profile:{user_id}"        # email and color for that user

def persist_ydoc_to_db(project_id):
    """Saves the Yjs CRDT code and binary state from Redis to PostgreSQL."""
    try:
        # Django ORM is sync, so we use sync Redis here
        bytes_val = SYNC_REDIS.get(ydoc_key(project_id))
        if not bytes_val:
            return False

        epoch_val = SYNC_REDIS.get(ydoc_epoch_key(project_id))
        epoch_str = epoch_val.decode("utf-8") if isinstance(epoch_val, bytes) else (epoch_val or "")

        ydoc = YDoc()
        apply_update(ydoc, bytes_val)
        t = ydoc.get_text("codetext")
        text = str(t)

        # Enforce the 70 KB size cap on both plain text and binary YDoc state
        byte_size = len(text.encode("utf-8"))
        ydoc_byte_size = len(bytes_val)
        print(f"YDoc size: {byte_size} bytes (CRDT: {ydoc_byte_size} bytes)")
        if byte_size > settings.MAX_MESSAGE_SIZE or ydoc_byte_size > settings.MAX_MESSAGE_SIZE:
            print(f"Skipping save: project {project_id} exceeds 70 KB cap ({byte_size}/{ydoc_byte_size} bytes)")
            return False

        # Make the DB operation atomic to prevent race conditions
        with transaction.atomic():
            project = Project.objects.select_for_update().get(id=project_id)
            code, _ = Code.objects.select_for_update().get_or_create(project=project)

            existing_state = bytes(code.ydoc_state) if code.ydoc_state is not None else None
            needs_save = (
                code.content != text
                or existing_state != bytes_val
                or (epoch_str and code.ydoc_epoch != epoch_str)
            )

            if needs_save:
                code.content = text
                code.ydoc_state = bytes_val
                if epoch_str:
                    code.ydoc_epoch = epoch_str
                code.save()
                print(f"Saved {len(text)} chars ({ydoc_byte_size} CRDT bytes) to DB")
            else:
                print("Skipped DB save: No changes detected")

        # Keep the document warm in Redis for 24 hours, then expire to bound RAM
        SYNC_REDIS.expire(ydoc_key(project_id), YDOC_TTL_SECONDS)
        if epoch_str:
            SYNC_REDIS.expire(ydoc_epoch_key(project_id), YDOC_TTL_SECONDS)
        return True

    except Project.DoesNotExist:
        # Project was permanently removed; clean up Redis keys
        print(f"Project {project_id} not found. Cleaning up Redis keys.")
        SYNC_REDIS.delete(ydoc_key(project_id))
        SYNC_REDIS.delete(ydoc_epoch_key(project_id))
        SYNC_REDIS.srem(ACTIVE_PROJECTS_SET, str(project_id))
        SYNC_REDIS.srem(DIRTY_PROJECTS_SET, str(project_id))
        SYNC_REDIS.delete(active_set_key(project_id))
        SYNC_REDIS.delete(voice_room_key(project_id))
        return False

    except Exception as e:
        print(f"Error persisting YDoc to DB for project {project_id}: {e}")
        raise
