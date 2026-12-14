import json
import base64
import asyncio
import random
import uuid
import y_py as Y
from urllib.parse import parse_qs

from django.contrib.auth import get_user_model
from django.conf import settings
from django.core import signing
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from channels.db import database_sync_to_async
from asgiref.sync import sync_to_async
from y_py import YDoc, apply_update

from projects.models import Project
from codes.models import Code
from utils.redis_helpers import (
    ydoc_key,
    ydoc_sv_key,
    ydoc_epoch_key,
    ydoc_lock_key,
    active_set_key,
    voice_room_key,
    user_profile_key,
    ACTIVE_PROJECTS_SET,
    DIRTY_PROJECTS_SET,
    ASYNC_REDIS,
)
from utils.daily_logger import (
    track_project_opened_async,
    track_max_room_async,
    track_max_active_rooms_async,
    track_ws_connection_async,
    track_user_async,
)

User = get_user_model()
ACTIVE_TTL_SECONDS = 90

# Atomic decrement so an F5 refresh doesn't get deleted by the closing socket's cleanup
DECR_OR_HDEL_LUA = """
local val = redis.call('HINCRBY', KEYS[1], ARGV[1], -1)
if val <= 0 then
    redis.call('HDEL', KEYS[1], ARGV[1])
    return 0
end
return val
"""

DRAINING_KEY = "pytogether:draining"

# Only materialize the full text for the size check when the encoded
# state is within 10% of the cap. Below that, the text cannot exceed
# the cap: Yjs update encoding stores inserted strings literally (no
# compression), so encoded size >= current text byte size, with the 10%
# band as headroom for encoding overhead differences. This removes a
# full-document stringify (+ UTF-8 encode) from every edit -- the top
# memory-churn candidate -- while keeping the exact cap check for
# documents anywhere near the limit.
TEXT_CHECK_GATE_BYTES = settings.MAX_MESSAGE_SIZE * 9 // 10


def update_exceeds_size_cap(ydoc, new_bytes):
    """Return (exceeds, text_byte_size_or_None) for the 70KB cap."""
    if len(new_bytes) > settings.MAX_MESSAGE_SIZE:
        return True, None
    if len(new_bytes) <= TEXT_CHECK_GATE_BYTES:
        return False, None
    text_byte_size = len(str(ydoc.get_text("codetext")).encode("utf-8"))
    return text_byte_size > settings.MAX_MESSAGE_SIZE, text_byte_size


class YjsCodeConsumer(AsyncJsonWebsocketConsumer):

    async def connect(self):
        self.group_id = int(self.scope["url_route"]["kwargs"]["group_id"])
        self.project_id = int(self.scope["url_route"]["kwargs"]["project_id"])
        self.room = f"project_room_g{self.group_id}_p{self.project_id}"
        self.forced_disconnect = False
        self.joined_room = False

        self.user = self.scope.get("user")

        if not self.user or not self.user.is_authenticated:
            # Accept first so Daphne sends the 4001 close frame instead of HTTP 403 (1006)
            await self.accept()
            await self.close(code=4001)
            return

        is_member = await self._validate_membership(self.user, self.group_id, self.project_id)
        print(self.group_id, self.project_id, self.user.email, "is_member:", is_member)
        if not is_member:
            query_string = self.scope["query_string"].decode()
            params = parse_qs(query_string)
            share_token = params.get("share_token", [None])[0]

            if not self._validate_share_token(share_token, self.group_id, self.project_id):
                print(f"Connection rejected: User {self.user.email} is not a member and invalid token.")
                await self.accept()
                await self.close(code=4003)
                return

        # Connection Accepted
        await self.channel_layer.group_add(self.room, self.channel_name)
        await self.channel_layer.group_add("global_connection_group", self.channel_name)

        # Reject new sockets while deploy drain is running so edits don't land mid-snapshot
        if await ASYNC_REDIS.exists(DRAINING_KEY):
            await self.channel_layer.group_discard(self.room, self.channel_name)
            await self.channel_layer.group_discard("global_connection_group", self.channel_name)
            await self.accept()
            await self.close(code=4000)
            return

        self.joined_room = True
        await self.accept()
        await track_user_async(self.user.pk)

        # Mark user active with HINCRBY (adds 1 to their tab count)
        current_connections = await ASYNC_REDIS.hincrby(active_set_key(self.project_id), str(self.user.pk), 1)

        await ASYNC_REDIS.expire(active_set_key(self.project_id), ACTIVE_TTL_SECONDS)
        await ASYNC_REDIS.sadd(ACTIVE_PROJECTS_SET, str(self.project_id))

        # Create the user profile in the redis cache if not exists
        if not await ASYNC_REDIS.exists(user_profile_key(str(self.user.pk))):
            color = random.choice(settings.USER_COLORS)
            await ASYNC_REDIS.hset(user_profile_key(str(self.user.pk)), mapping={
                "email": self.user.email,
                "color": color["color"],
                "colorLight": color["light"],
            })
            await ASYNC_REDIS.expire(user_profile_key(str(self.user.pk)), 86400)

        # Notify others if this is their first tab opening
        if current_connections == 1:
            await self.channel_layer.group_send(self.room, {"type": "users_changed"})
            await track_ws_connection_async(True)
        else:
            # Extra tabs still need the room roster for their own awareness state
            await self.users_changed({})

        room_users = await ASYNC_REDIS.hlen(active_set_key(self.project_id))
        await track_max_room_async(room_users)
        await track_max_active_rooms_async()

        # Send initial sync (with state vector + epoch so reconnecting clients can diff cleanly)
        ydoc_bytes, sv_bytes, doc_epoch = await self._get_or_create_ydoc_bundle()

        await self.send_json({
            "type": "sync",
            "ydoc_b64": base64.b64encode(ydoc_bytes).decode(),
            "sv_b64": base64.b64encode(sv_bytes).decode(),
            "doc_epoch": doc_epoch,
        })

        await self._send_voice_room_update()
        self.heartbeat_task = asyncio.create_task(self._heartbeat_loop())

    def _validate_share_token(self, token, current_gid, current_pid):
        """Helper to validate signed share links"""
        if not token:
            return False

        signer = signing.TimestampSigner()
        try:
            data = signer.unsign_object(token)

            if str(data.get("pid")) == str(current_pid) and \
               str(data.get("gid")) == str(current_gid) and \
               data.get("type") == "share_link":
                return True

        except (signing.BadSignature, signing.SignatureExpired):
            return False

        return False

    async def disconnect(self, close_code):
        if hasattr(self, "heartbeat_task"):
            self.heartbeat_task.cancel()

        if not getattr(self, "joined_room", False):
            return

        try:
            if self.user and self.user.is_authenticated:
                # Always remove from voice room
                await ASYNC_REDIS.srem(voice_room_key(self.project_id), str(self.user.pk))
                await self.channel_layer.group_send(self.room, {"type": "voice_room_update"})

                # Subtract 1 from their tab count atomically
                remaining_connections = int(await ASYNC_REDIS.eval(
                    DECR_OR_HDEL_LUA, 1, active_set_key(self.project_id), str(self.user.pk)
                ))

                # Broadcast disconnect if their last tab closed
                if remaining_connections <= 0:
                    await track_ws_connection_async(False)
                    await self.channel_layer.group_send(self.room, {"type": "users_changed"})
                    await self.channel_layer.group_send(
                        self.room,
                        {
                            "type": "broadcast.remove_awareness",
                            "user_id": str(self.user.pk),
                            "sender": self.channel_name,
                        },
                    )

                # Room empty: persist via Celery, not in this Daphne
                # process (persist builds a YDoc + full text; Celery
                # recycles its child every 100 tasks, Daphne never does).
                # Mark dirty first: if enqueueing fails or Celery is
                # down, the 60s autosave drain still saves the text.
                remaining_users = await ASYNC_REDIS.hlen(active_set_key(self.project_id))
                if remaining_users == 0:
                    await ASYNC_REDIS.srem(ACTIVE_PROJECTS_SET, str(self.project_id))
                    await ASYNC_REDIS.sadd(DIRTY_PROJECTS_SET, str(self.project_id))
                    try:
                        from codes.tasks import persist_project_on_disconnect
                        await sync_to_async(persist_project_on_disconnect.delay, thread_sensitive=False)(
                            self.project_id
                        )
                    except Exception as e:
                        print(
                            f"Could not enqueue disconnect persist for "
                            f"project {self.project_id} (autosave will cover): {e}"
                        )

        except Exception as e:
            print(f"Error during disconnect cleanup: {e}")

        await self.channel_layer.group_discard(self.room, self.channel_name)
        await self.channel_layer.group_discard("global_connection_group", self.channel_name)

    async def force_disconnect(self, event):
        self.forced_disconnect = True
        await self.close(code=4000)

    async def broadcast_remove_awareness(self, event):
        if event.get("sender") == self.channel_name:
            return
        await self.send_json({"type": "remove_awareness", "user_id": event["user_id"]})

    async def users_changed(self, event):
        try:
            active_user_ids = await ASYNC_REDIS.hkeys(active_set_key(self.project_id))
            active_users = []

            for uid_bytes in active_user_ids:
                uid = int(uid_bytes)
                user_data = await ASYNC_REDIS.hgetall(user_profile_key(str(uid)))
                if not user_data:
                    continue

                active_users.append({
                    "id": str(uid),
                    "email": user_data[b"email"].decode("utf-8"),
                    "color": user_data[b"color"].decode("utf-8"),
                    "colorLight": user_data[b"colorLight"].decode("utf-8"),
                })

            await self.send_json({"type": "connection", "users": active_users})
        except Exception as e:
            print(f"Error in users_changed: {e}")

    async def receive(self, text_data=None, bytes_data=None):
        if not text_data:
            return

        try:
            msg = json.loads(text_data)
            mtype = msg.get("type")
        except Exception:
            return

        if len(text_data.encode()) > settings.MAX_MESSAGE_SIZE:
            await self.send_json({
                "type": "error",
                "code": "size_limit",
                "message": "Update exceeds the 70 KB size limit and was not saved.",
                "update_id": msg.get("update_id") if isinstance(msg, dict) else None,
            })
            return

        try:
            if mtype == "update":
                update_b64 = msg.get("update_b64")
                update_id = msg.get("update_id")
                if not update_b64:
                    return
                try:
                    update_bytes = base64.b64decode(update_b64)
                except Exception:
                    return

                ok, reason = await self._apply_update_to_redis_ydoc(self.project_id, update_bytes)
                if not ok:
                    if reason == "size_limit":
                        await self.send_json({
                            "type": "error",
                            "code": "size_limit",
                            "message": "Project exceeds the 70 KB size limit. Recent changes cannot be saved.",
                            "update_id": update_id,
                        })
                    elif reason == "poison":
                        await self.send_json({
                            "type": "error",
                            "code": "invalid_update",
                            "message": "Rejected malformed sync update; resyncing.",
                            "update_id": update_id,
                        })
                        await self.close(code=4000)
                    else:
                        await self.send_json({
                            "type": "error",
                            "code": "lock_error",
                            "message": "Server busy saving project; update will retry on sync.",
                            "update_id": update_id,
                        })
                    return

                if update_id is not None:
                    await self.send_json({"type": "ack", "update_id": update_id})

                await self.channel_layer.group_send(self.room, {
                    "type": "broadcast.update",
                    "update_b64": update_b64,
                    "sender": self.channel_name,
                })

            elif mtype == "request_sync":
                ydoc_bytes, sv_bytes, doc_epoch = await self._get_or_create_ydoc_bundle()
                await self.send_json({
                    "type": "sync",
                    "ydoc_b64": base64.b64encode(ydoc_bytes).decode(),
                    "sv_b64": base64.b64encode(sv_bytes).decode(),
                    "doc_epoch": doc_epoch,
                })

            elif mtype == "sync_step1":
                sv_b64 = msg.get("sv_b64")
                client_epoch = msg.get("doc_epoch")
                ydoc_bytes, server_sv, server_epoch = await self._get_or_create_ydoc_bundle()

                if not sv_b64 or (client_epoch and client_epoch != server_epoch):
                    await self.send_json({
                        "type": "sync",
                        "ydoc_b64": base64.b64encode(ydoc_bytes).decode(),
                        "sv_b64": base64.b64encode(server_sv).decode(),
                        "doc_epoch": server_epoch,
                        "epoch_mismatch": bool(client_epoch and client_epoch != server_epoch),
                    })
                    return

                try:
                    client_sv = base64.b64decode(sv_b64)
                    server_doc = YDoc()
                    apply_update(server_doc, ydoc_bytes)
                    missing_for_client = Y.encode_state_as_update(server_doc, client_sv)
                except Exception:
                    await self.send_json({
                        "type": "sync",
                        "ydoc_b64": base64.b64encode(ydoc_bytes).decode(),
                        "sv_b64": base64.b64encode(server_sv).decode(),
                        "doc_epoch": server_epoch,
                    })
                    return

                await self.send_json({
                    "type": "sync_step2",
                    "update_b64": base64.b64encode(missing_for_client).decode(),
                    "sv_b64": base64.b64encode(server_sv).decode(),
                    "doc_epoch": server_epoch,
                })

            elif mtype == "awareness":
                update_b64 = msg.get("update_b64")
                if not update_b64:
                    return
                await self.channel_layer.group_send(self.room, {
                    "type": "broadcast.awareness",
                    "update_b64": update_b64,
                    "sender": self.channel_name,
                })

            elif mtype == "chat_message":
                message = msg.get("message", "").strip()
                if not message or len(message) > 1000:
                    return

                user_data = await ASYNC_REDIS.hgetall(user_profile_key(str(self.user.pk)))
                if user_data:
                    email = user_data[b"email"].decode("utf-8")
                    color = user_data[b"color"].decode("utf-8")
                else:
                    email = "Unknown"
                    color = "#30bced"

                await self.channel_layer.group_send(self.room, {
                    "type": "broadcast.chat_message",
                    "message": message,
                    "user_id": str(self.user.pk),
                    "user_email": email,
                    "color": color,
                    "timestamp": asyncio.get_event_loop().time(),
                })

            elif mtype == "join_voice":
                await ASYNC_REDIS.sadd(voice_room_key(self.project_id), str(self.user.pk))
                await self.channel_layer.group_send(self.room, {"type": "voice_room_update"})

            elif mtype == "leave_voice":
                await ASYNC_REDIS.srem(voice_room_key(self.project_id), str(self.user.pk))
                await self.channel_layer.group_send(self.room, {"type": "voice_room_update"})

            elif mtype == "voice_signal":
                target_user = msg.get("target_user")
                signal_data = msg.get("signal_data")
                if target_user and signal_data:
                    await self.channel_layer.group_send(self.room, {
                        "type": "broadcast.voice_signal",
                        "from_user": str(self.user.pk),
                        "target_user": target_user,
                        "signal_data": signal_data,
                        "sender": self.channel_name,
                    })

            elif mtype == "ping":
                await self.send(json.dumps({"type": "pong", "timestamp": msg.get("timestamp")}))

        except Exception as e:
            print(f"Error processing message: {e}")

    async def broadcast_update(self, event):
        if event.get("sender") == self.channel_name:
            return
        await self.send_json({"type": "update", "update_b64": event["update_b64"]})

    async def broadcast_awareness(self, event):
        if event.get("sender") == self.channel_name:
            return
        await self.send_json({"type": "awareness", "update_b64": event["update_b64"]})

    async def broadcast_chat_message(self, event):
        await self.send_json({
            "type": "chat_message",
            "message": event["message"],
            "user_id": event["user_id"],
            "user_email": event["user_email"],
            "color": event["color"],
            "timestamp": event["timestamp"],
        })

    async def voice_room_update(self, event):
        await self._send_voice_room_update()

    async def broadcast_voice_signal(self, event):
        if event.get("sender") == self.channel_name:
            return
        if event["target_user"] == str(self.user.pk):
            await self.send_json({
                "type": "voice_signal",
                "from_user": event["from_user"],
                "signal_data": event["signal_data"],
            })

    async def _send_voice_room_update(self):
        try:
            voice_user_ids = await ASYNC_REDIS.smembers(voice_room_key(self.project_id))
            voice_users = []
            for uid_bytes in voice_user_ids:
                uid = str(int(uid_bytes))
                user_data = await ASYNC_REDIS.hgetall(user_profile_key(uid))
                if user_data:
                    voice_users.append({
                        "id": uid,
                        "email": user_data[b"email"].decode("utf-8"),
                    })

            await self.send_json({"type": "voice_room_update", "participants": voice_users})
        except Exception as e:
            print(f"Error sending voice room update: {e}")

    @database_sync_to_async
    def _validate_membership(self, user, group_id, project_id):
        try:
            project = Project.objects.select_related("group").get(id=project_id)
        except Project.DoesNotExist:
            return False
        if project.group.id != group_id:
            return False
        return project.group.group_members.filter(id=user.id).exists()

    def _init_ydoc_from_content_sync(self, project_id):
        """Initialize a fresh YDoc from durable plain text in Postgres.

        CRDT state lives only in Redis; this runs on a Redis miss (first
        open, 24h TTL expiry, or Redis loss). It reads only the content
        column -- never ydoc_state -- and mints a new epoch, so clients
        holding pre-loss state get an epoch_mismatch / full sync instead
        of silently merging against a rebuilt lineage. No DB write: the
        new state is cached in Redis by the caller and its text is
        already what Postgres holds.
        """
        text = (
            Code.objects.filter(project_id=project_id)
            .values_list("content", flat=True)
            .first()
        )
        if text is None:
            if not Project.objects.filter(id=project_id).exists():
                raise Project.DoesNotExist
            text = ""

        new_ydoc = YDoc()
        ytext = new_ydoc.get_text("codetext")
        with new_ydoc.begin_transaction() as txn:
            ytext.extend(txn, text)

        new_bytes = Y.encode_state_as_update(new_ydoc)
        epoch = uuid.uuid4().hex
        return new_bytes, epoch, True, Y.encode_state_vector(new_ydoc)

    def _encode_sv_from_bytes(self, ydoc_bytes: bytes) -> bytes:
        doc = YDoc()
        apply_update(doc, ydoc_bytes)
        return Y.encode_state_vector(doc)

    async def _apply_update_to_redis_ydoc(self, project_id, update_bytes: bytes):
        key = ydoc_key(project_id)
        sv_key = ydoc_sv_key(project_id)
        epoch_redis_key = ydoc_epoch_key(project_id)
        lock_key = ydoc_lock_key(project_id)

        try:
            async with ASYNC_REDIS.lock(lock_key, timeout=5, blocking_timeout=5):
                cur = await ASYNC_REDIS.get(key)
                if cur is None:
                    cur, epoch, _, cur_sv = await database_sync_to_async(self._init_ydoc_from_content_sync)(project_id)
                    # MSET is atomic: state and its state vector can never be read as a mismatched pair
                    await ASYNC_REDIS.mset({key: cur, sv_key: cur_sv})
                    await ASYNC_REDIS.set(epoch_redis_key, epoch)

                ydoc = YDoc()
                try:
                    if cur:
                        apply_update(ydoc, cur)
                    apply_update(ydoc, update_bytes)
                except Exception as e:
                    print(f"Poison update rejected for project {project_id}: {e}")
                    return False, "poison"

                new_bytes = Y.encode_state_as_update(ydoc)
                exceeds_cap, text_byte_size = update_exceeds_size_cap(ydoc, new_bytes)
                if exceeds_cap:
                    print(
                        f"Skipping update for project {project_id}: size exceeds 70 KB cap "
                        f"({len(new_bytes)} CRDT bytes / {text_byte_size} text bytes)"
                    )
                    return False, "size_limit"

                # ydoc is already built for this edit, so encoding its SV is cheap;
                # caching it here is what lets connect/sync skip building a YDoc at all
                await ASYNC_REDIS.mset({key: new_bytes, sv_key: Y.encode_state_vector(ydoc)})
                if not await ASYNC_REDIS.exists(epoch_redis_key):
                    await ASYNC_REDIS.set(epoch_redis_key, uuid.uuid4().hex)
                await ASYNC_REDIS.sadd(DIRTY_PROJECTS_SET, str(project_id))
                return True, None

        except Exception as e:
            print(f"Failed to acquire lock or write to Redis for project {project_id}: {e}")
            return False, "lock_error"

    async def _heartbeat_loop(self):
        try:
            while True:
                await asyncio.sleep(settings.HEARTBEAT_INTERVAL)
                if self.user and self.user.is_authenticated:
                    await ASYNC_REDIS.expire(active_set_key(self.project_id), ACTIVE_TTL_SECONDS)
                    await ASYNC_REDIS.expire(voice_room_key(self.project_id), ACTIVE_TTL_SECONDS)
        except asyncio.CancelledError:
            return

    async def _get_or_create_ydoc_bundle(self):
        # Fetch (ydoc_bytes, sv_bytes, doc_epoch) from Redis, or initialize under lock from DB.
        # The state vector is cached in Redis (written atomically with the state on every
        # edit), so the hot path builds no YDoc. MGET reads the trio atomically, so a
        # concurrent edit can't hand back a state/SV pair from two different versions.
        key = ydoc_key(self.project_id)
        sv_key = ydoc_sv_key(self.project_id)
        epoch_redis_key = ydoc_epoch_key(self.project_id)

        ydoc_bytes, sv_bytes, epoch_bytes = await ASYNC_REDIS.mget(key, sv_key, epoch_redis_key)
        if ydoc_bytes and sv_bytes and epoch_bytes:
            return ydoc_bytes, sv_bytes, epoch_bytes.decode("utf-8")

        async with ASYNC_REDIS.lock(ydoc_lock_key(self.project_id), timeout=10, blocking_timeout=10):
            ydoc_bytes, sv_bytes, epoch_bytes = await ASYNC_REDIS.mget(key, sv_key, epoch_redis_key)

            if ydoc_bytes and epoch_bytes:
                if not sv_bytes:
                    # Backfill once for projects cached before SV caching existed.
                    # Under the edit lock, so no edit can slip in and be overwritten.
                    sv_bytes = self._encode_sv_from_bytes(ydoc_bytes)
                    await ASYNC_REDIS.set(sv_key, sv_bytes)
                return ydoc_bytes, sv_bytes, epoch_bytes.decode("utf-8")

            if ydoc_bytes and not epoch_bytes:
                epoch = uuid.uuid4().hex
                sv_bytes = sv_bytes or self._encode_sv_from_bytes(ydoc_bytes)
                await ASYNC_REDIS.mset({sv_key: sv_bytes, epoch_redis_key: epoch})
                await ASYNC_REDIS.sadd(DIRTY_PROJECTS_SET, str(self.project_id))
                return ydoc_bytes, sv_bytes, epoch

            new_bytes, epoch, created_fresh, sv_bytes = await database_sync_to_async(
                self._init_ydoc_from_content_sync
            )(self.project_id)
            await ASYNC_REDIS.mset({key: new_bytes, sv_key: sv_bytes, epoch_redis_key: epoch})

            if created_fresh:
                await track_project_opened_async()

            return new_bytes, sv_bytes, epoch
