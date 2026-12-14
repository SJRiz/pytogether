from celery import shared_task
from utils.redis_helpers import (
    persist_ydoc_to_db,
    active_set_key,
    persist_lock_key,
    SYNC_REDIS,
    DIRTY_PROJECTS_SET,
    ACTIVE_PROJECTS_SET,
)
from utils.daily_logger import get_and_log_daily_stats, get_today, record_system_resources_sync


@shared_task
def snapshot_dirty_projects(wait_for_locks=False):
    """Drain dirty projects from Redis and persist their state to the DB."""
    processed = []
    skipped = []
    to_requeue = []
    seen = set()

    while True:
        dirty_project_ids = SYNC_REDIS.spop(DIRTY_PROJECTS_SET, count=50)
        if not dirty_project_ids:
            break

        for id_bytes in dirty_project_ids:
            try:
                pid = int(id_bytes)
            except (ValueError, TypeError):
                continue

            if pid in seen:
                continue
            seen.add(pid)

            lock = SYNC_REDIS.lock(
                persist_lock_key(pid),
                timeout=10,
                blocking_timeout=5 if wait_for_locks else None,
            )
            got = lock.acquire(blocking=wait_for_locks)

            if not got:
                to_requeue.append(str(pid))
                skipped.append(pid)
                continue

            try:
                persist_ydoc_to_db(pid)
                processed.append(pid)
            except Exception as e:
                print(f"Error persisting project {pid}: {e}")
                to_requeue.append(str(pid))
                skipped.append(pid)
            finally:
                try:
                    lock.release()
                except Exception:
                    pass

    if to_requeue:
        SYNC_REDIS.sadd(DIRTY_PROJECTS_SET, *to_requeue)

    return {"processed": processed, "skipped": skipped}


@shared_task
def cleanup_ghost_projects():
    """Garbage collection: Finds projects marked as active that have no actual connected users."""
    project_ids = SYNC_REDIS.smembers(ACTIVE_PROJECTS_SET)
    cleaned_ghosts = []

    for id_bytes in project_ids:
        try:
            pid = int(id_bytes)
        except (ValueError, TypeError):
            continue

        active_count = SYNC_REDIS.hlen(active_set_key(pid))

        if active_count == 0:
            lock = SYNC_REDIS.lock(persist_lock_key(pid), timeout=10)
            got = lock.acquire(blocking=False)

            if not got:
                continue

            try:
                SYNC_REDIS.srem(DIRTY_PROJECTS_SET, str(pid))
                persist_ydoc_to_db(pid)
                if SYNC_REDIS.hlen(active_set_key(pid)) == 0:
                    SYNC_REDIS.srem(ACTIVE_PROJECTS_SET, str(pid))
                cleaned_ghosts.append(pid)
            except Exception as e:
                print(f"Error cleaning up ghost project {pid}: {e}")
                SYNC_REDIS.sadd(DIRTY_PROJECTS_SET, str(pid))
            finally:
                try:
                    lock.release()
                except Exception:
                    pass

    return {"cleaned_ghosts": cleaned_ghosts}


@shared_task
def log_daily_stats_task():
    """Generates the daily stats log and clears the temporary redis keys."""
    get_and_log_daily_stats()
    return {"status": "success", "date": get_today()}


@shared_task
def record_system_resources_task():
    """Periodically captures CPU and RAM usage to calculate daily averages."""
    record_system_resources_sync()
    return {"status": "success"}
