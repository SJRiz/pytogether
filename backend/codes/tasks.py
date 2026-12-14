from celery import shared_task
from utils.redis_helpers import (
    persist_ydoc_to_db,
    clear_dirty_if_unchanged,
    ydoc_key,
    active_set_key,
    persist_lock_key,
    SYNC_REDIS,
    DIRTY_PROJECTS_SET,
    ACTIVE_PROJECTS_SET,
)
from utils.daily_logger import get_and_log_daily_stats, get_today, record_system_resources_sync


@shared_task(ignore_result=True)
def snapshot_dirty_projects(wait_for_locks=False):
    """Non-destructively persist all dirty projects from Redis to PostgreSQL."""
    processed = []
    skipped = []

    dirty_project_ids = SYNC_REDIS.smembers(DIRTY_PROJECTS_SET)
    for id_bytes in dirty_project_ids:
        try:
            pid = int(id_bytes)
        except (ValueError, TypeError):
            SYNC_REDIS.srem(DIRTY_PROJECTS_SET, id_bytes)
            continue

        lock = SYNC_REDIS.lock(
            persist_lock_key(pid),
            timeout=10,
            blocking_timeout=5 if wait_for_locks else None,
        )
        got = lock.acquire(blocking=wait_for_locks)

        if not got:
            skipped.append(pid)
            continue

        try:
            before_bytes = SYNC_REDIS.get(ydoc_key(pid))
            persist_ydoc_to_db(pid)
            clear_dirty_if_unchanged(pid, before_bytes)
            processed.append(pid)
        except Exception as e:
            print(f"Error persisting project {pid}: {e}")
            skipped.append(pid)
        finally:
            try:
                lock.release()
            except Exception:
                pass

    return {"processed": processed, "skipped": skipped}


@shared_task(ignore_result=True)
def persist_project_on_disconnect(project_id):
    """Persist one project's text after its room emptied (runs in recycled Celery worker)."""
    lock = SYNC_REDIS.lock(
        persist_lock_key(project_id), timeout=10, blocking_timeout=5
    )
    if not lock.acquire(blocking=True):
        return {"processed": [], "skipped": [project_id]}
    try:
        before_bytes = SYNC_REDIS.get(ydoc_key(project_id))
        persist_ydoc_to_db(project_id)
        clear_dirty_if_unchanged(project_id, before_bytes)
        return {"processed": [project_id], "skipped": []}
    finally:
        try:
            lock.release()
        except Exception:
            pass


@shared_task(ignore_result=True)
def cleanup_ghost_projects():
    """Garbage collection: Finds projects marked as active that have no actual connected users."""
    project_ids = SYNC_REDIS.smembers(ACTIVE_PROJECTS_SET)
    cleaned_ghosts = []

    for id_bytes in project_ids:
        try:
            pid = int(id_bytes)
        except (ValueError, TypeError):
            SYNC_REDIS.srem(ACTIVE_PROJECTS_SET, id_bytes)
            continue

        active_count = SYNC_REDIS.hlen(active_set_key(pid))

        if active_count == 0:
            lock = SYNC_REDIS.lock(persist_lock_key(pid), timeout=10)
            got = lock.acquire(blocking=False)

            if not got:
                continue

            try:
                if SYNC_REDIS.sismember(DIRTY_PROJECTS_SET, str(pid)):
                    before_bytes = SYNC_REDIS.get(ydoc_key(pid))
                    persist_ydoc_to_db(pid)
                    clear_dirty_if_unchanged(pid, before_bytes)
                if SYNC_REDIS.hlen(active_set_key(pid)) == 0:
                    SYNC_REDIS.srem(ACTIVE_PROJECTS_SET, str(pid))
                cleaned_ghosts.append(pid)
            except Exception as e:
                print(f"Error cleaning up ghost project {pid}: {e}")
            finally:
                try:
                    lock.release()
                except Exception:
                    pass

    return {"cleaned_ghosts": cleaned_ghosts}


@shared_task(ignore_result=True)
def log_daily_stats_task():
    """Generates the daily stats log and clears the temporary redis keys."""
    get_and_log_daily_stats()
    return {"status": "success", "date": get_today()}


@shared_task(ignore_result=True)
def record_system_resources_task():
    """Periodically captures CPU and RAM usage to calculate daily averages."""
    record_system_resources_sync()
    return {"status": "success"}
