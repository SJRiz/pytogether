import time
from django.core.management.base import BaseCommand
from channels.layers import get_channel_layer
from asgiref.sync import async_to_sync
from codes.consumers import DRAINING_KEY
from codes.tasks import snapshot_dirty_projects, cleanup_ghost_projects
from utils.redis_helpers import SYNC_REDIS, ACTIVE_PROJECTS_SET


class Command(BaseCommand):
    help = "Disconnect active websockets, flush all dirty projects to DB, and reset Redis"

    def handle(self, *args, **options):
        self.stdout.write("Starting safe update")

        # Block new WS handshakes during drain -> snapshot -> flushall so clients don't slip in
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
                self.stderr.write(
                    self.style.ERROR(
                        f"Skipping Redis flushall because {len(result['skipped'])} project(s) failed to persist: {result['skipped']}"
                    )
                )
                return

            # 4. Safe to flush Redis now that CRDT state is persisted in Postgres
            self.stdout.write("Flushing Redis...")
            SYNC_REDIS.flushall()
            self.stdout.write(self.style.SUCCESS("Redis flush complete"))
            self.stdout.write(self.style.SUCCESS("Safe update procedure finished"))
        finally:
            try:
                SYNC_REDIS.delete(DRAINING_KEY)
            except Exception:
                pass
