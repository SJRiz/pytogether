import asyncio
import uuid
import y_py as Y
from unittest.mock import AsyncMock, patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, TransactionTestCase
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from codes.consumers import YjsCodeConsumer
from codes.models import Code
from codes.tasks import snapshot_dirty_projects
from projects.models import Project
from usergroups.models import Group
from utils.redis_helpers import (
    DIRTY_PROJECTS_SET,
    YDOC_TTL_SECONDS,
    encode_initial_ytext_state,
    ydoc_epoch_key,
    ydoc_key,
    ydoc_saved_hash_key,
    ydoc_sv_key,
)

User = get_user_model()


class FakeLock:
    def acquire(self, blocking=True):
        return True

    def release(self):
        return None

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False


class FakePipeline:
    def __init__(self, fake_redis):
        self.r = fake_redis
        self.ops = []

    def set(self, key, val, ex=None):
        self.ops.append(("set", (key, val, ex)))
        return self

    def expire(self, key, ttl):
        self.ops.append(("expire", (key, ttl)))
        return self

    def delete(self, *keys):
        self.ops.append(("delete", keys))
        return self

    def sadd(self, key, *vals):
        self.ops.append(("sadd", (key, vals)))
        return self

    def srem(self, key, *vals):
        self.ops.append(("srem", (key, vals)))
        return self

    def execute(self):
        results = []
        for op, args in self.ops:
            if op == "set":
                results.append(self.r.set(args[0], args[1], ex=args[2]))
            elif op == "expire":
                results.append(self.r.expire(args[0], args[1]))
            elif op == "delete":
                results.append(self.r.delete(*args))
            elif op == "sadd":
                results.append(self.r.sadd(args[0], *args[1]))
            elif op == "srem":
                results.append(self.r.srem(args[0], *args[1]))
        self.ops.clear()
        return results


class FakeAsyncPipeline(FakePipeline):
    async def execute(self):
        return super().execute()


class FakeRedis:
    def __init__(self):
        self.kv = {}
        self.ttls = {}
        self.sets = {}
        self.hashes = {}

    def get(self, key):
        return self.kv.get(key)

    def set(self, key, val, ex=None):
        self.kv[key] = val.encode("utf-8") if isinstance(val, str) else val
        if ex is not None:
            self.ttls[key] = ex
        else:
            self.ttls.pop(key, None)
        return True

    def mget(self, *keys):
        return [self.kv.get(k) for k in keys]

    def mset(self, mapping):
        for k, v in mapping.items():
            self.set(k, v)
        return True

    def delete(self, *keys):
        for k in keys:
            self.kv.pop(k, None)
            self.ttls.pop(k, None)
            self.sets.pop(k, None)
            self.hashes.pop(k, None)

    def expire(self, key, ttl):
        if key in self.kv or key in self.sets or key in self.hashes:
            self.ttls[key] = ttl
            return True
        return False

    def exists(self, key):
        return int(key in self.kv or key in self.sets or key in self.hashes)

    def sadd(self, key, *vals):
        s = self.sets.setdefault(key, set())
        for v in vals:
            s.add(v.encode("utf-8") if isinstance(v, str) else v)

    def srem(self, key, *vals):
        s = self.sets.get(key, set())
        removed = 0
        for v in vals:
            b = v.encode("utf-8") if isinstance(v, str) else v
            if b in s:
                s.discard(b)
                removed += 1
        return removed

    def smembers(self, key):
        return set(self.sets.get(key, set()))

    def spop(self, key, count=1):
        s = self.sets.get(key, set())
        out = []
        for _ in range(count):
            if not s:
                break
            out.append(s.pop())
        return out

    def sismember(self, key, val):
        v = val.encode("utf-8") if isinstance(val, str) else val
        return v in self.sets.get(key, set())

    def hlen(self, key):
        return len(self.hashes.get(key, {}))

    def scan_iter(self, pattern):
        import fnmatch
        all_keys = set(self.kv.keys()) | set(self.sets.keys()) | set(self.hashes.keys())
        for k in all_keys:
            ks = k.decode("utf-8") if isinstance(k, bytes) else k
            if fnmatch.fnmatch(ks, pattern):
                yield k

    def eval(self, script, numkeys, *args):
        if "SREM" in script:
            ydoc_k, dirty_k, expected, member = args[0], args[1], args[2], args[3]
            cur = self.kv.get(ydoc_k)
            if cur is None or cur == expected:
                return self.srem(dirty_k, member)
            return 0
        if "HINCRBY" in script:
            hkey, field = args[0], str(args[1])
            h = self.hashes.setdefault(hkey, {})
            val = int(h.get(field, 0)) - 1
            if val <= 0:
                h.pop(field, None)
                return 0
            h[field] = val
            return val
        raise NotImplementedError(script)

    def pipeline(self, transaction=True):
        return FakePipeline(self)

    def lock(self, *args, **kwargs):
        return FakeLock()


class FakeAsyncRedis:
    def __init__(self, sync_redis):
        self.r = sync_redis

    async def get(self, key):
        return self.r.get(key)

    async def set(self, key, val, ex=None):
        return self.r.set(key, val, ex=ex)

    async def mget(self, *keys):
        return self.r.mget(*keys)

    async def mset(self, mapping):
        return self.r.mset(mapping)

    async def exists(self, key):
        return self.r.exists(key)

    async def sadd(self, key, *vals):
        return self.r.sadd(key, *vals)

    async def srem(self, key, *vals):
        return self.r.srem(key, *vals)

    async def sismember(self, key, val):
        return self.r.sismember(key, val)

    async def hlen(self, key):
        return self.r.hlen(key)

    async def eval(self, script, numkeys, *args):
        return self.r.eval(script, numkeys, *args)

    def pipeline(self, transaction=True):
        return FakeAsyncPipeline(self.r)

    def lock(self, *args, **kwargs):
        return FakeLock()


class YDocPersistenceTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(email="sync_test@example.com", password="password123")
        self.group = Group.objects.create(owner=self.user, group_name="Test Group")
        self.group.group_members.add(self.user)
        self.project = Project.objects.create(project_name="Test Project", group=self.group)
        self.fake_redis = FakeRedis()
        self.fake_async_redis = FakeAsyncRedis(self.fake_redis)

    def _encode_text_doc(self, content):
        doc = Y.YDoc()
        with doc.begin_transaction() as txn:
            doc.get_text("codetext").extend(txn, content)
        return Y.encode_state_as_update(doc)

    def test_persist_ydoc_to_db_saves_content_only_state_stays_in_redis(self):
        from utils import redis_helpers

        raw_bytes = self._encode_text_doc("print('saved')\n")
        epoch = uuid.uuid4().hex
        self.fake_redis.set(ydoc_key(self.project.id), raw_bytes)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), epoch.encode("utf-8"))

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            ok = redis_helpers.persist_ydoc_to_db(self.project.id)

        self.assertTrue(ok)
        code = Code.objects.get(project=self.project)
        self.assertEqual(code.content, "print('saved')\n")
        # Redis-only state: Postgres must not receive the CRDT blob/epoch
        self.assertIsNone(code.ydoc_state)
        self.assertEqual(code.ydoc_epoch, "")

    def test_persist_ydoc_to_db_skips_unchanged_without_db_queries(self):
        from utils import redis_helpers

        raw_bytes = self._encode_text_doc("print('same')\n")
        self.fake_redis.set(ydoc_key(self.project.id), raw_bytes)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"epoch-same")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))
            # Second persist of identical state must not touch Postgres at
            # all: no SELECT of the blob, no rewrite.
            with self.assertNumQueries(0):
                self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))

    def test_persist_ydoc_to_db_changed_state_updates_without_select(self):
        from utils import redis_helpers

        self.fake_redis.set(ydoc_key(self.project.id), self._encode_text_doc("x = 1\n"))
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"epoch-1")
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))

            self.fake_redis.set(ydoc_key(self.project.id), self._encode_text_doc("x = 2\n"))
            with CaptureQueriesContext(connection) as ctx:
                self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))

        sql = [q["sql"].lstrip().upper() for q in ctx.captured_queries]
        self.assertTrue(any(q.startswith("UPDATE") for q in sql))
        self.assertFalse(any(q.startswith("SELECT") for q in sql))
        self.assertEqual(Code.objects.get(project=self.project).content, "x = 2\n")

    def test_persist_ydoc_to_db_enforces_70kb_cap(self):
        from utils import redis_helpers

        oversized_bytes = self._encode_text_doc("a" * (settings.MAX_MESSAGE_SIZE + 100))
        self.fake_redis.set(ydoc_key(self.project.id), oversized_bytes)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"epoch-over")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            ok = redis_helpers.persist_ydoc_to_db(self.project.id)

        self.assertFalse(ok)
        self.assertFalse(Code.objects.filter(project=self.project).exists())

    def test_snapshot_dirty_projects_drains_more_than_50_and_requeues_on_db_error(self):
        from codes import tasks
        from utils import redis_helpers

        projects = [
            Project.objects.create(project_name=f"BatchProj-{i}", group=self.group)
            for i in range(55)
        ]
        for p in projects:
            self.fake_redis.set(ydoc_key(p.id), self._encode_text_doc(f"x = {p.id}\n"))
            self.fake_redis.set(ydoc_epoch_key(p.id), f"ep-{p.id}".encode("utf-8"))
            self.fake_redis.sadd(DIRTY_PROJECTS_SET, str(p.id))

        fail_pid = projects[0].id
        real_persist = redis_helpers.persist_ydoc_to_db

        def selective_fail(pid):
            if pid == fail_pid:
                raise RuntimeError("simulated db error")
            return real_persist(pid)

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             patch.object(tasks, "SYNC_REDIS", self.fake_redis), \
             patch("codes.tasks.persist_ydoc_to_db", side_effect=selective_fail):
            result = snapshot_dirty_projects(wait_for_locks=False)

        self.assertEqual(len(result["processed"]), 54)
        self.assertEqual(result["skipped"], [fail_pid])
        self.assertTrue(self.fake_redis.sismember(DIRTY_PROJECTS_SET, str(fail_pid)))
        for p in projects[1:]:
            self.assertFalse(self.fake_redis.sismember(DIRTY_PROJECTS_SET, str(p.id)))
            self.assertEqual(Code.objects.get(project=p).content, f"x = {p.id}\n")


class YjsConsumerAsyncTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(email="async_test@example.com", password="password123")
        self.group = Group.objects.create(owner=self.user, group_name="Async Test Group")
        self.group.group_members.add(self.user)
        self.project = Project.objects.create(project_name="Async Test Project", group=self.group)
        self.fake_redis = FakeRedis()
        self.fake_async_redis = FakeAsyncRedis(self.fake_redis)

    def _encode_text_doc(self, content):
        doc = Y.YDoc()
        with doc.begin_transaction() as txn:
            doc.get_text("codetext").extend(txn, content)
        return Y.encode_state_as_update(doc)

    def test_consumer_inits_from_content_after_redis_miss_with_new_epoch(self):
        from codes import consumers

        raw_bytes = self._encode_text_doc("print('from db')\n")
        Code.objects.create(
            project=self.project,
            content="print('from db')\n",
            ydoc_state=raw_bytes,
            ydoc_epoch="stable-epoch-123",
        )

        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            loaded_bytes, sv_bytes, epoch = asyncio.run(consumer._get_or_create_ydoc_bundle())

        # State is rebuilt from durable text under a fresh epoch; the
        # stale DB ydoc_state/epoch are ignored entirely.
        doc = Y.YDoc()
        Y.apply_update(doc, loaded_bytes)
        self.assertEqual(str(doc.get_text("codetext")), "print('from db')\n")
        self.assertNotEqual(epoch, "stable-epoch-123")
        self.assertTrue(len(sv_bytes) > 0)

    def test_consumer_rejects_70kb_update_without_corrupting_redis(self):
        from codes import consumers

        initial_bytes = self._encode_text_doc("print('base')\n")
        self.fake_redis.set(ydoc_key(self.project.id), initial_bytes)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"ep-cap")

        # Build a large delta pushing total YDoc over MAX_MESSAGE_SIZE
        doc = Y.YDoc()
        Y.apply_update(doc, initial_bytes)
        sv_before = Y.encode_state_vector(doc)
        with doc.begin_transaction() as txn:
            doc.get_text("codetext").extend(txn, "x" * (settings.MAX_MESSAGE_SIZE + 50))
        oversized_delta = Y.encode_state_as_update(doc, sv_before)

        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            ok, reason = asyncio.run(consumer._apply_update_to_redis_ydoc(self.project.id, oversized_delta))

        self.assertFalse(ok)
        self.assertEqual(reason, "size_limit")
        self.assertEqual(self.fake_redis.get(ydoc_key(self.project.id)), initial_bytes)

    def test_bundle_uses_cached_state_vector_without_recomputing(self):
        from codes import consumers

        raw_bytes = self._encode_text_doc("print('cached')\n")
        self.fake_redis.set(ydoc_key(self.project.id), raw_bytes)
        self.fake_redis.set(ydoc_sv_key(self.project.id), b"cached-sv-sentinel")
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"ep-sv")

        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            loaded_bytes, sv_bytes, epoch = asyncio.run(consumer._get_or_create_ydoc_bundle())

        self.assertEqual(loaded_bytes, raw_bytes)
        # Sentinel comes back verbatim: the bundle did not rebuild a YDoc to recompute it
        self.assertEqual(sv_bytes, b"cached-sv-sentinel")
        self.assertEqual(epoch, "ep-sv")

    def test_bundle_backfills_missing_state_vector_once(self):
        from codes import consumers

        raw_bytes = self._encode_text_doc("print('backfill')\n")
        self.fake_redis.set(ydoc_key(self.project.id), raw_bytes)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"ep-backfill")

        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            _, sv_bytes, _ = asyncio.run(consumer._get_or_create_ydoc_bundle())

        doc = Y.YDoc()
        Y.apply_update(doc, raw_bytes)
        self.assertEqual(sv_bytes, Y.encode_state_vector(doc))
        self.assertEqual(self.fake_redis.get(ydoc_sv_key(self.project.id)), sv_bytes)

    def test_apply_update_caches_state_vector_matching_new_state(self):
        from codes import consumers

        initial_bytes = self._encode_text_doc("print('base')\n")
        self.fake_redis.set(ydoc_key(self.project.id), initial_bytes)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"ep-apply")

        doc = Y.YDoc()
        Y.apply_update(doc, initial_bytes)
        sv_before = Y.encode_state_vector(doc)
        with doc.begin_transaction() as txn:
            doc.get_text("codetext").extend(txn, "print('more')\n")
        delta = Y.encode_state_as_update(doc, sv_before)

        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            ok, reason = asyncio.run(consumer._apply_update_to_redis_ydoc(self.project.id, delta))

        self.assertTrue(ok, reason)
        stored = self.fake_redis.get(ydoc_key(self.project.id))
        check = Y.YDoc()
        Y.apply_update(check, stored)
        self.assertEqual(
            self.fake_redis.get(ydoc_sv_key(self.project.id)),
            Y.encode_state_vector(check),
        )

    def test_consumer_rejects_connect_with_4000_while_draining(self):
        from codes import consumers

        self.fake_redis.set(consumers.DRAINING_KEY, b"1")

        consumer = YjsCodeConsumer()
        consumer.scope = {
            "url_route": {"kwargs": {"group_id": str(self.group.id), "project_id": str(self.project.id)}},
            "user": self.user,
            "query_string": b"",
        }
        consumer.channel_name = "test-channel"
        consumer.channel_layer = AsyncMock()
        consumer.accept = AsyncMock()
        consumer.close = AsyncMock()

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            asyncio.run(consumer.connect())

        consumer.accept.assert_awaited_once()
        consumer.close.assert_awaited_once_with(code=4000)
        self.assertFalse(consumer.joined_room)

    def test_encode_initial_ytext_state_matches_y_py_for_unicode_and_empty(self):
        for sample in ["", "x", "print('hello')\n", "café 😀 中文\r\nline2"]:
            cid = 424242
            ref_doc = Y.YDoc(client_id=cid)
            if sample:
                with ref_doc.begin_transaction() as txn:
                    ref_doc.get_text("codetext").extend(txn, sample)
            got_upd, got_sv = encode_initial_ytext_state(sample, client_id=cid)
            self.assertEqual(got_upd, Y.encode_state_as_update(ref_doc))
            self.assertEqual(got_sv, Y.encode_state_vector(ref_doc))

    def test_cold_init_seeds_saved_hash_and_ttls_without_readonly_db_write(self):
        from codes import consumers
        from utils import redis_helpers

        Code.objects.create(project=self.project, content="print('readonly')\n")
        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            asyncio.run(consumer._get_or_create_ydoc_bundle())

        # All four Redis keys must carry the 24h TTL immediately after cold init
        for key in (
            ydoc_key(self.project.id),
            ydoc_sv_key(self.project.id),
            ydoc_epoch_key(self.project.id),
            ydoc_saved_hash_key(self.project.id),
        ):
            self.assertEqual(self.fake_redis.ttls.get(key), YDOC_TTL_SECONDS)

        # Persisting right after a read-only cold init must hit hash-skip with 0 DB queries
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            with self.assertNumQueries(0):
                self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))

    def test_apply_update_preserves_24h_ttls(self):
        from codes import consumers

        initial_bytes, _ = encode_initial_ytext_state("x = 1\n", client_id=11)
        self.fake_redis.set(ydoc_key(self.project.id), initial_bytes, ex=YDOC_TTL_SECONDS)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), b"ep-ttl", ex=YDOC_TTL_SECONDS)

        doc = Y.YDoc()
        Y.apply_update(doc, initial_bytes)
        sv_before = Y.encode_state_vector(doc)
        with doc.begin_transaction() as txn:
            doc.get_text("codetext").extend(txn, "x = 2\n")
        delta = Y.encode_state_as_update(doc, sv_before)

        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            ok, _ = asyncio.run(consumer._apply_update_to_redis_ydoc(self.project.id, delta))

        self.assertTrue(ok)
        for key in (
            ydoc_key(self.project.id),
            ydoc_sv_key(self.project.id),
            ydoc_epoch_key(self.project.id),
        ):
            self.assertEqual(self.fake_redis.ttls.get(key), YDOC_TTL_SECONDS)

    def test_disconnect_skips_celery_when_not_dirty_or_forced_disconnect(self):
        from codes import consumers

        def make_consumer(forced=False):
            c = YjsCodeConsumer()
            c.project_id = self.project.id
            c.group_id = self.group.id
            c.room = f"project_room_g{self.group.id}_p{self.project.id}"
            c.channel_name = "chan-1"
            c.channel_layer = AsyncMock()
            c.user = self.user
            c.joined_room = True
            c.forced_disconnect = forced
            return c

        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis), \
             patch("codes.consumers.track_ws_connection_async", new=AsyncMock()), \
             patch("codes.tasks.persist_project_on_disconnect") as mock_task:
            # 1. Read-only disconnect (not in DIRTY_PROJECTS_SET) -> 0 Celery tasks
            asyncio.run(make_consumer(forced=False).disconnect(1000))
            mock_task.delay.assert_not_called()

            # 2. Dirty room but forced_disconnect (deploy) -> 0 Celery tasks
            self.fake_redis.sadd(DIRTY_PROJECTS_SET, str(self.project.id))
            asyncio.run(make_consumer(forced=True).disconnect(4000))
            mock_task.delay.assert_not_called()

            # 3. Dirty room normal disconnect -> enqueues Celery persist task
            asyncio.run(make_consumer(forced=False).disconnect(1000))
            mock_task.delay.assert_called_once_with(self.project.id)

    def test_validate_membership_uses_single_query(self):
        consumer = YjsCodeConsumer()
        # Run sync helper on the test thread so assertNumQueries captures its SQL
        with self.assertNumQueries(1):
            self.assertTrue(
                consumer._validate_membership_sync(self.user, self.group.id, self.project.id)
            )
        self.assertTrue(
            asyncio.run(consumer._validate_membership(self.user, self.group.id, self.project.id))
        )

    def test_list_groups_avoids_n_plus_1_queries(self):
        other = User.objects.create_user(email="peer@example.com", password="password123")
        for i in range(6):
            g = Group.objects.create(owner=other if i % 2 else self.user, group_name=f"Group {i}")
            g.group_members.add(self.user, other)

        client = APIClient()
        client.force_authenticate(user=self.user)
        # First call may update last_login; check steady-state query count on second call
        client.get("/groups/")
        with CaptureQueriesContext(connection) as ctx:
            resp = client.get("/groups/")

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(resp.json()), 7)
        # Constant queries (groups + owner join, prefetched members) instead of 1 + 2*7 = 15
        self.assertLessEqual(len(ctx.captured_queries), 3)

    def test_reset_ephemeral_ws_presence_clears_presence_but_keeps_ydoc_and_dirty(self):
        from utils import redis_helpers

        self.fake_redis.hashes[redis_helpers.active_set_key(self.project.id)] = {"1": 2}
        self.fake_redis.sadd(redis_helpers.voice_room_key(self.project.id), "1")
        self.fake_redis.sadd(redis_helpers.ACTIVE_PROJECTS_SET, str(self.project.id))
        self.fake_redis.set("current_ws_connections", b"5")
        self.fake_redis.set(ydoc_key(self.project.id), b"keep-ydoc")
        self.fake_redis.sadd(DIRTY_PROJECTS_SET, str(self.project.id))

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            redis_helpers.reset_ephemeral_ws_presence()

        self.assertEqual(self.fake_redis.hlen(redis_helpers.active_set_key(self.project.id)), 0)
        self.assertEqual(self.fake_redis.exists(redis_helpers.voice_room_key(self.project.id)), 0)
        self.assertEqual(self.fake_redis.exists(redis_helpers.ACTIVE_PROJECTS_SET), 0)
        self.assertIsNone(self.fake_redis.get("current_ws_connections"))
        # Durable Redis YDoc state and dirty set must remain intact
        self.assertEqual(self.fake_redis.get(ydoc_key(self.project.id)), b"keep-ydoc")
        self.assertTrue(self.fake_redis.sismember(DIRTY_PROJECTS_SET, str(self.project.id)))
