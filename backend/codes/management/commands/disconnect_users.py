import time
from django.core.management.base import BaseCommand
from channels.layers import get_channel_layer
from asgiref.sync import async_to_sync
from codes.consumers import DRAINING_KEY
from codes.tasks import snapshot_dirty_projects, cleanup_ghost_projects
from utils.redis_helpers import SYNC_REDIS, ACTIVE_PROJECTS_SET


class Command(BaseCommand):
    help = "Disconnect active websockets and snapshot dirty project text to DB (Redis CRDT state is kept)"

    def handle(self, *args, **options):
        self.stdout.write("Starting safe update")

        # Block new WS handshakes during drain -> snapshot so clients don't slip in
        SYNC_REDIS.set(DRAINING_KEY, "1", ex=30)
        try:
            # 1. Force disconnect all active websockets first so no new edits arrive mid-snapshot
            self.stdout.write("Forcing disconnect of all active websockets...")
            channel_layer = get_channel_layer()
            async_to_sync(channel_layer.group_send)(
                "global_connection_group",
                {"type": "force_disconnect"}
            )

            # 2. Wait briefly for in-flight receive() and disconnect() handlers to drain to Redis
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                active_rooms = SYNC_REDIS.scard(ACTIVE_PROJECTS_SET)
                ws_count_raw = SYNC_REDIS.get("current_ws_connections")
                ws_count = int(ws_count_raw) if ws_count_raw else 0
                if active_rooms == 0 and ws_count <= 0:
                    break
                time.sleep(0.25)

            self.stdout.write(self.style.SUCCESS("Active websockets drained"))

            # 3. Snapshot all dirty and active projects after disconnects complete
            self.stdout.write("Snapshotting dirty projects...")
            result = snapshot_dirty_projects(wait_for_locks=True)
            cleanup_ghost_projects()
            self.stdout.write(
                self.style.SUCCESS(
                    f"Snapshot complete (processed={len(result['processed'])}, skipped={len(result['skipped'])})"
                )
            )

            if result["skipped"]:
                # Not fatal anymore: CRDT state lives only in Redis and is
                # NOT flushed, and skipped projects stay in the dirty set
                # for the autosave drain. Text in Postgres may lag for
                # these projects until the next successful persist.
                self.stderr.write(
                    self.style.ERROR(
                        f"{len(result['skipped'])} project(s) failed to persist text "
                        f"(state kept in Redis, dirty set retained): {result['skipped']}"
                    )
                )

            # 4. Do NOT flush Redis: it holds the only copy of CRDT state
            # (Postgres stores durable text only). AOF + RDB on a named
            # volume carry state across the container recreation, so
            # reconnecting clients keep their epoch and history.
            self.stdout.write(self.style.SUCCESS("Redis state retained (no flush)"))
            self.stdout.write(self.style.SUCCESS("Safe update procedure finished"))
        finally:
            try:
                SYNC_REDIS.delete(DRAINING_KEY)
            except Exception:
                pass
