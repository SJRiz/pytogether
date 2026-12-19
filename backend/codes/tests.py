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
from codes.tasks import persist_project_on_disconnect, snapshot_dirty_projects
from projects.models import Project
from usergroups.models import Group
from utils.redis_helpers import (
    COMPACT_EMPTY_MIN_BYTES,
    DIRTY_PROJECTS_SET,
    YDOC_TTL_SECONDS,
    active_set_key,
    compute_ydoc_state_hash,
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
        if "HLEN" in script and "KEYS[5]" in script:
            ydoc_k, sv_k, epoch_k, saved_k, active_k = args[0:5]
            expected_old, new_bytes, new_sv, new_epoch, ttl, new_saved = args[5:11]
            if self.hlen(active_k) != 0:
                return 0
            if self.kv.get(ydoc_k) != expected_old:
                return -1
            ttl_int = int(ttl)
            self.set(ydoc_k, new_bytes, ex=ttl_int)
            self.set(sv_k, new_sv, ex=ttl_int)
            self.set(epoch_k, new_epoch, ex=ttl_int)
            if new_saved:
                self.set(saved_k, new_saved, ex=ttl_int)
            return 1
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


class YDocCompactionPhase1Tests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(email="compact_test@example.com", password="password123")
        self.group = Group.objects.create(owner=self.user, group_name="Compact Group")
        self.group.group_members.add(self.user)
        self.project = Project.objects.create(project_name="Compact Project", group=self.group)
        self.fake_redis = FakeRedis()
        self.fake_async_redis = FakeAsyncRedis(self.fake_redis)

    def _build_bloated_doc(
        self,
        final_text="print('final')\n",
        final_drawings=None,
        include_live_partials=False,
        churn_rounds=1400,
    ):
        """Generate a realistic history-heavy YDoc (>16KB, >2x visible) via interleaved
        two-client text edit churn + drawing partial churn (with default YDoc gc=True)."""
        server = Y.YDoc(client_id=1)
        c1 = Y.YDoc(client_id=100)
        c2 = Y.YDoc(client_id=200)

        with c1.begin_transaction() as txn:
            c1.get_text("codetext").extend(txn, final_text)
        init_upd = Y.encode_state_as_update(c1)
        Y.apply_update(server, init_upd)
        Y.apply_update(c2, init_upd)

        # Interleaved insert/delete cycles between two clients cannot be collapsed by Yjs GC
        insert_pos = min(3, len(final_text))
        for _ in range(churn_rounds):
            sv1 = Y.encode_state_vector(c1)
            with c1.begin_transaction() as txn:
                c1.get_text("codetext").insert(txn, insert_pos, "a")
            u1 = Y.encode_state_as_update(c1, sv1)
            Y.apply_update(c2, u1)
            Y.apply_update(server, u1)

            sv2 = Y.encode_state_vector(c2)
            with c2.begin_transaction() as txn:
                c2.get_text("codetext").insert(txn, insert_pos, "b")
                c2.get_text("codetext").delete_range(txn, insert_pos, 2)
            u2 = Y.encode_state_as_update(c2, sv2)
            Y.apply_update(c1, u2)
            Y.apply_update(server, u2)

        # Drawing partial delete+push churn (historical live-stroke pattern)
        for j in range(10):
            sv1 = Y.encode_state_vector(c1)
            with c1.begin_transaction() as txn:
                ydrawings = c1.get_array("drawings")
                ydrawings.append(txn, {
                    "type": "draw",
                    "color": "#EF4444",
                    "width": 2,
                    "points": [{"x": k * 2.5, "y": j * 3.0} for k in range(8)],
                    "_liveId": f"live_churn_{j}",
                })
                ydrawings.delete_range(txn, len(ydrawings) - 1, 1)
            Y.apply_update(server, Y.encode_state_as_update(c1, sv1))

        if final_drawings or include_live_partials:
            sv1 = Y.encode_state_vector(c1)
            with c1.begin_transaction() as txn:
                ydrawings = c1.get_array("drawings")
                if final_drawings:
                    ydrawings.extend(txn, final_drawings)
                if include_live_partials:
                    ydrawings.append(txn, {
                        "type": "draw",
                        "color": "#000000",
                        "width": 2,
                        "points": [{"x": 1.0, "y": 2.0}, {"x": 3.0, "y": 4.0}],
                        "_liveId": "live_leftover_123",
                    })
            Y.apply_update(server, Y.encode_state_as_update(c1, sv1))

        raw = Y.encode_state_as_update(server)
        sv = Y.encode_state_vector(server)
        self.assertGreater(len(raw), COMPACT_EMPTY_MIN_BYTES)
        return raw, sv

    def _seed_redis(self, raw_bytes, sv_bytes, epoch="epoch-initial", saved_hash=None, dirty=False):
        self.fake_redis.set(ydoc_key(self.project.id), raw_bytes, ex=YDOC_TTL_SECONDS)
        self.fake_redis.set(ydoc_sv_key(self.project.id), sv_bytes, ex=YDOC_TTL_SECONDS)
        self.fake_redis.set(ydoc_epoch_key(self.project.id), epoch.encode("utf-8"), ex=YDOC_TTL_SECONDS)
        if saved_hash is not None:
            self.fake_redis.set(ydoc_saved_hash_key(self.project.id), saved_hash.encode("utf-8"), ex=YDOC_TTL_SECONDS)
        if dirty:
            self.fake_redis.sadd(DIRTY_PROJECTS_SET, str(self.project.id))

    def test_compaction_preserves_text_shrinks_history_and_is_idempotent(self):
        from utils import redis_helpers

        expected_text = "def greet(name):\n    return f'hello {name} 🚀'\n"
        raw, sv = self._build_bloated_doc(final_text=expected_text)
        self._seed_redis(raw, sv, epoch="epoch-old")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             self.assertLogs("utils.redis_helpers", level="INFO") as cm:
            compacted = redis_helpers.compact_ydoc_if_empty(self.project.id)

        self.assertTrue(compacted)
        new_bytes = self.fake_redis.get(ydoc_key(self.project.id))
        new_sv = self.fake_redis.get(ydoc_sv_key(self.project.id))
        new_epoch = self.fake_redis.get(ydoc_epoch_key(self.project.id)).decode("utf-8")

        self.assertLess(len(new_bytes), len(raw))
        self.assertLess(len(new_bytes), 512)
        self.assertNotEqual(new_epoch, "epoch-old")

        # Decoded state matches exact text and cached SV matches fresh doc
        check_doc = Y.YDoc()
        Y.apply_update(check_doc, new_bytes)
        self.assertEqual(str(check_doc.get_text("codetext")), expected_text)
        self.assertEqual(new_sv, Y.encode_state_vector(check_doc))

        # 24h TTL preserved on compacted keys
        for key in (
            ydoc_key(self.project.id),
            ydoc_sv_key(self.project.id),
            ydoc_epoch_key(self.project.id),
        ):
            self.assertEqual(self.fake_redis.ttls.get(key), YDOC_TTL_SECONDS)

        # One structured metric log line with project id, old/new bytes, text bytes, drawings count
        self.assertTrue(any(
            f"project={self.project.id}" in line
            and f"old_bytes={len(raw)}" in line
            and f"new_bytes={len(new_bytes)}" in line
            and f"text_bytes={len(expected_text.encode('utf-8'))}" in line
            and "drawings=0" in line
            for line in cm.output
        ))

        # Second compaction run is a no-op with epoch unchanged (idempotent)
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            second = redis_helpers.compact_ydoc_if_empty(self.project.id)
        self.assertFalse(second)
        self.assertEqual(self.fake_redis.get(ydoc_epoch_key(self.project.id)).decode("utf-8"), new_epoch)
        self.assertEqual(self.fake_redis.get(ydoc_key(self.project.id)), new_bytes)

    def test_compaction_preserves_drawings_and_strips_live_id_entries(self):
        from utils import redis_helpers

        expected_drawings = [
            {
                "type": "draw",
                "color": "#EF4444",
                "width": 2.0,
                "points": [{"x": 10.5, "y": 20.0}, {"x": 30.0, "y": 40.25}],
            },
            {
                "type": "highlight",
                "color": "rgba(255, 255, 0, 0.15)",
                "width": 20.0,
                "points": [{"x": 1.0, "y": 2.0}, {"x": 50.0, "y": 2.0}],
            },
            {
                "type": "erase",
                "color": "#EF4444",
                "width": 20.0,
                "points": [{"x": 5.0, "y": 5.0}, {"x": 15.0, "y": 15.0}],
            },
        ]
        raw, sv = self._build_bloated_doc(
            final_text="x = 42\n",
            final_drawings=expected_drawings,
            include_live_partials=True,
        )
        self._seed_redis(raw, sv, epoch="epoch-draw")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            compacted = redis_helpers.compact_ydoc_if_empty(self.project.id)

        self.assertTrue(compacted)
        new_bytes = self.fake_redis.get(ydoc_key(self.project.id))
        check_doc = Y.YDoc()
        Y.apply_update(check_doc, new_bytes)
        self.assertEqual(str(check_doc.get_text("codetext")), "x = 42\n")
        self.assertEqual(list(check_doc.get_array("drawings")), expected_drawings)

    def test_below_threshold_docs_untouched_and_epoch_unchanged(self):
        from utils import redis_helpers

        # Case 1: <= 16KB even with churn -> untouched
        small_doc = Y.YDoc(client_id=7)
        with small_doc.begin_transaction() as txn:
            small_doc.get_text("codetext").extend(txn, "x = 1\n")
        small_bytes = Y.encode_state_as_update(small_doc)
        small_sv = Y.encode_state_vector(small_doc)
        self.assertLessEqual(len(small_bytes), COMPACT_EMPTY_MIN_BYTES)
        self._seed_redis(small_bytes, small_sv, epoch="epoch-small")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertFalse(redis_helpers.compact_ydoc_if_empty(self.project.id))
        self.assertEqual(self.fake_redis.get(ydoc_key(self.project.id)), small_bytes)
        self.assertEqual(self.fake_redis.get(ydoc_epoch_key(self.project.id)), b"epoch-small")

        # Case 2: > 16KB but legitimately large visible content (<= 2x bloat) -> untouched
        large_text = "a" * (20 * 1024)
        large_doc = Y.YDoc(client_id=8)
        with large_doc.begin_transaction() as txn:
            large_doc.get_text("codetext").extend(txn, large_text)
        large_bytes = Y.encode_state_as_update(large_doc)
        large_sv = Y.encode_state_vector(large_doc)
        self.assertGreater(len(large_bytes), COMPACT_EMPTY_MIN_BYTES)
        self.assertLessEqual(len(large_bytes), 2 * len(large_text.encode("utf-8")))
        self._seed_redis(large_bytes, large_sv, epoch="epoch-large-clean")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertFalse(redis_helpers.compact_ydoc_if_empty(self.project.id))
        self.assertEqual(self.fake_redis.get(ydoc_key(self.project.id)), large_bytes)
        self.assertEqual(self.fake_redis.get(ydoc_epoch_key(self.project.id)), b"epoch-large-clean")

    def test_joiner_during_room_empty_compaction_keeps_consistent_trio_and_preserves_edits(self):
        from codes import consumers
        from utils import redis_helpers

        raw, sv = self._build_bloated_doc(final_text="base = 1\n")
        self._seed_redis(raw, sv, epoch="epoch-pre-join")

        # Simulate a client joining MID-COMPACTION (after initial HLEN==0 check inside lock,
        # while compaction is extracting/rebuilding): connect() runs HINCRBY and lock-free MGET.
        real_build = redis_helpers.build_and_verify_compacted_ydoc
        joiner_bundle = {}

        def build_while_joiner_connects(*args, **kwargs):
            res = real_build(*args, **kwargs)
            # Joiner marks presence in project_active and reads bundle via MGET
            self.fake_redis.hashes[active_set_key(self.project.id)] = {str(self.user.pk): 1}
            consumer = YjsCodeConsumer()
            consumer.project_id = self.project.id
            with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
                joiner_bundle["trio"] = asyncio.run(consumer._get_or_create_ydoc_bundle())
            return res

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             patch.object(redis_helpers, "build_and_verify_compacted_ydoc", side_effect=build_while_joiner_connects):
            compacted = redis_helpers.compact_ydoc_if_empty(self.project.id)

        # Atomic Lua swap saw HLEN != 0 and aborted cleanly — old lineage stays intact
        self.assertFalse(compacted)
        got_bytes, got_sv, got_epoch = joiner_bundle["trio"]
        self.assertEqual(got_bytes, raw)
        self.assertEqual(got_sv, sv)
        self.assertEqual(got_epoch, "epoch-pre-join")
        self.assertEqual(self.fake_redis.get(ydoc_epoch_key(self.project.id)), b"epoch-pre-join")

        # Joiner edits against synced old lineage -> applied cleanly with zero lost edits
        client_doc = Y.YDoc(client_id=202)
        Y.apply_update(client_doc, got_bytes)
        client_sv = Y.encode_state_vector(client_doc)
        with client_doc.begin_transaction() as txn:
            client_doc.get_text("codetext").extend(txn, "added = 2\n")
        delta = Y.encode_state_as_update(client_doc, client_sv)

        consumer = YjsCodeConsumer()
        consumer.project_id = self.project.id
        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            ok, reason = asyncio.run(consumer._apply_update_to_redis_ydoc(self.project.id, delta))
        self.assertTrue(ok, reason)

        final_doc = Y.YDoc()
        Y.apply_update(final_doc, self.fake_redis.get(ydoc_key(self.project.id)))
        self.assertEqual(str(final_doc.get_text("codetext")), "base = 1\nadded = 2\n")

        # Also verify joiner present BEFORE compaction starts aborts immediately
        self.assertGreater(self.fake_redis.hlen(active_set_key(self.project.id)), 0)
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertFalse(redis_helpers.compact_ydoc_if_empty(self.project.id))

        # And after room empties and compacts, an offline client sending sync_step1 with
        # the old epoch gets epoch_mismatch=True and the consistent new-epoch trio.
        self.fake_redis.hashes.pop(active_set_key(self.project.id), None)
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertTrue(redis_helpers.compact_ydoc_if_empty(self.project.id))

        new_epoch = self.fake_redis.get(ydoc_epoch_key(self.project.id)).decode("utf-8")
        new_bytes = self.fake_redis.get(ydoc_key(self.project.id))
        new_sv = self.fake_redis.get(ydoc_sv_key(self.project.id))

        sent = []
        reconnect_consumer = YjsCodeConsumer()
        reconnect_consumer.project_id = self.project.id
        reconnect_consumer.send_json = AsyncMock(side_effect=lambda payload: sent.append(payload))

        import base64
        import json as _json
        with patch.object(consumers, "ASYNC_REDIS", self.fake_async_redis):
            asyncio.run(reconnect_consumer.receive(text_data=_json.dumps({
                "type": "sync_step1",
                "sv_b64": base64.b64encode(sv).decode("ascii"),
                "doc_epoch": "epoch-pre-join",
            })))

        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]["type"], "sync")
        self.assertTrue(sent[0]["epoch_mismatch"])
        self.assertEqual(sent[0]["doc_epoch"], new_epoch)
        self.assertEqual(base64.b64decode(sent[0]["ydoc_b64"]), new_bytes)
        self.assertEqual(base64.b64decode(sent[0]["sv_b64"]), new_sv)

    def test_verification_mismatch_aborts_loudly_and_keeps_old_state_intact(self):
        from utils import redis_helpers

        raw, sv = self._build_bloated_doc(final_text="important = True\n")
        self._seed_redis(raw, sv, epoch="epoch-keep", saved_hash="saved-keep")

        # Simulate a corrupted fresh build whose text differs from extracted text
        bad_doc = Y.YDoc(client_id=999)
        with bad_doc.begin_transaction() as txn:
            bad_doc.get_text("codetext").extend(txn, "CORRUPTED")
        bad_bytes = Y.encode_state_as_update(bad_doc)
        bad_sv = Y.encode_state_vector(bad_doc)

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             patch.object(redis_helpers, "build_compacted_ydoc", return_value=(bad_bytes, bad_sv)), \
             self.assertLogs("utils.redis_helpers", level="ERROR") as cm:
            compacted = redis_helpers.compact_ydoc_if_empty(self.project.id)

        self.assertFalse(compacted)
        self.assertTrue(any("verification failed" in line for line in cm.output))
        self.assertEqual(self.fake_redis.get(ydoc_key(self.project.id)), raw)
        self.assertEqual(self.fake_redis.get(ydoc_sv_key(self.project.id)), sv)
        self.assertEqual(self.fake_redis.get(ydoc_epoch_key(self.project.id)), b"epoch-keep")
        self.assertEqual(self.fake_redis.get(ydoc_saved_hash_key(self.project.id)), b"saved-keep")

        # Also simulate drawings mismatch and non-shrinking fresh state
        ok_drw, reason_drw = redis_helpers.verify_compacted_ydoc(
            bad_bytes, "CORRUPTED", [{"type": "draw", "color": "#EF4444", "width": 2.0, "points": []}], len(raw)
        )
        self.assertFalse(ok_drw)
        self.assertIn("drawings mismatch", reason_drw)

        ok_size, reason_size = redis_helpers.verify_compacted_ydoc(raw, "important = True\n", [], len(raw))
        self.assertFalse(ok_size)
        self.assertIn("not smaller", reason_size)

    def test_saved_hash_and_dirty_semantics_for_saved_vs_unsaved_text(self):
        from codes import tasks
        from utils import redis_helpers

        # 1. Saved text path via persist_project_on_disconnect:
        #    Persists to DB, compacts, updates saved_hash to new epoch, clears dirty,
        #    and a subsequent persist_ydoc_to_db executes 0 DB queries.
        raw, sv = self._build_bloated_doc(final_text="saved_var = 1\n")
        self._seed_redis(raw, sv, epoch="epoch-saved-1", dirty=True)

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             patch.object(tasks, "SYNC_REDIS", self.fake_redis):
            res = persist_project_on_disconnect(self.project.id)

        self.assertEqual(res["processed"], [self.project.id])
        self.assertEqual(Code.objects.get(project=self.project).content, "saved_var = 1\n")
        self.assertFalse(self.fake_redis.sismember(DIRTY_PROJECTS_SET, str(self.project.id)))
        new_bytes = self.fake_redis.get(ydoc_key(self.project.id))
        new_epoch = self.fake_redis.get(ydoc_epoch_key(self.project.id)).decode("utf-8")
        self.assertNotEqual(new_epoch, "epoch-saved-1")
        self.assertLess(len(new_bytes), len(raw))
        self.assertEqual(
            self.fake_redis.get(ydoc_saved_hash_key(self.project.id)).decode("utf-8"),
            compute_ydoc_state_hash(new_bytes, new_epoch),
        )

        # Follow-up persist must skip Postgres completely (0 queries)
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            with self.assertNumQueries(0):
                self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))

        # 2. Unsaved text path: compact directly while text is NOT yet saved to DB
        #    -> compaction must NOT update saved_hash and must leave project dirty so autosave writes it.
        raw2, sv2 = self._build_bloated_doc(final_text="unsaved_var = 2\n")
        self._seed_redis(
            raw2,
            sv2,
            epoch="epoch-unsaved-1",
            saved_hash="stale-previous-hash",
            dirty=True,
        )

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertTrue(redis_helpers.compact_ydoc_if_empty(self.project.id))

        self.assertTrue(self.fake_redis.sismember(DIRTY_PROJECTS_SET, str(self.project.id)))
        self.assertEqual(
            self.fake_redis.get(ydoc_saved_hash_key(self.project.id)).decode("utf-8"),
            "stale-previous-hash",
        )

        # Next persist MUST write the unsaved text to Postgres
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))
        self.assertEqual(Code.objects.get(project=self.project).content, "unsaved_var = 2\n")

        # 3. Late edit between persist_ydoc_to_db and compact_ydoc_if_empty inside
        #    persist_project_on_disconnect -> compaction compacts newer bytes with text_saved=False
        #    and wrapper leaves project in DIRTY_PROJECTS_SET so autosave saves the late edit.
        raw3, sv3 = self._build_bloated_doc(final_text="before_late = 3\n")
        raw3_late, sv3_late = self._build_bloated_doc(final_text="after_late = 4\n")
        self._seed_redis(raw3, sv3, epoch="epoch-late-1", dirty=True)

        real_persist = redis_helpers.persist_ydoc_to_db

        def persist_then_mutate(pid):
            ok = real_persist(pid)
            self.fake_redis.set(ydoc_key(pid), raw3_late, ex=YDOC_TTL_SECONDS)
            self.fake_redis.set(ydoc_sv_key(pid), sv3_late, ex=YDOC_TTL_SECONDS)
            return ok

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             patch.object(tasks, "SYNC_REDIS", self.fake_redis), \
             patch("codes.tasks.persist_ydoc_to_db", side_effect=persist_then_mutate):
            persist_project_on_disconnect(self.project.id)

        self.assertTrue(self.fake_redis.sismember(DIRTY_PROJECTS_SET, str(self.project.id)))
        self.assertEqual(Code.objects.get(project=self.project).content, "before_late = 3\n")
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))
        self.assertEqual(Code.objects.get(project=self.project).content, "after_late = 4\n")

    def test_over_cap_bloated_state_rescued_and_persisted_in_same_job(self):
        from codes import tasks
        from utils import redis_helpers

        expected_text = "print('rescued from >70KB')\n"
        expected_drawings = [{
            "type": "draw",
            "color": "#EF4444",
            "width": 2.0,
            "points": [{"x": 1.0, "y": 2.0}, {"x": 20.0, "y": 40.0}],
        }]
        # Build a bloated state strictly over the 70 KB cap (> 71680 bytes) with tiny visible content
        raw, sv = self._build_bloated_doc(
            final_text=expected_text,
            final_drawings=expected_drawings,
            include_live_partials=True,
            churn_rounds=5200,
        )
        self.assertGreater(len(raw), settings.MAX_MESSAGE_SIZE)
        self._seed_redis(raw, sv, epoch="epoch-over-cap", dirty=True)

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             patch.object(tasks, "SYNC_REDIS", self.fake_redis):
            res = persist_project_on_disconnect(self.project.id)

        self.assertEqual(res["processed"], [self.project.id])
        # Rescued: state back well under 70 KB, new epoch, text persisted to Postgres in same job, dirty cleared
        new_bytes = self.fake_redis.get(ydoc_key(self.project.id))
        new_epoch = self.fake_redis.get(ydoc_epoch_key(self.project.id)).decode("utf-8")
        self.assertLess(len(new_bytes), 1024)
        self.assertNotEqual(new_epoch, "epoch-over-cap")
        self.assertEqual(Code.objects.get(project=self.project).content, expected_text)
        self.assertFalse(self.fake_redis.sismember(DIRTY_PROJECTS_SET, str(self.project.id)))
        self.assertEqual(
            self.fake_redis.get(ydoc_saved_hash_key(self.project.id)).decode("utf-8"),
            compute_ydoc_state_hash(new_bytes, new_epoch),
        )

        # Drawings preserved and _liveId stripped
        check_doc = Y.YDoc()
        Y.apply_update(check_doc, new_bytes)
        self.assertEqual(str(check_doc.get_text("codetext")), expected_text)
        self.assertEqual(list(check_doc.get_array("drawings")), expected_drawings)

        # Subsequent persist hits hash match (0 DB queries)
        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            with self.assertNumQueries(0):
                self.assertTrue(redis_helpers.persist_ydoc_to_db(self.project.id))

        # Counter-case: genuinely >70 KB visible content cannot be rescued -> stays uncompacted & unpersisted
        other_project = Project.objects.create(project_name="Genuinely Large", group=self.group)
        huge_doc = Y.YDoc(client_id=77)
        with huge_doc.begin_transaction() as txn:
            huge_doc.get_text("codetext").extend(txn, "z" * (settings.MAX_MESSAGE_SIZE + 500))
        huge_bytes = Y.encode_state_as_update(huge_doc)
        huge_sv = Y.encode_state_vector(huge_doc)
        self.fake_redis.set(ydoc_key(other_project.id), huge_bytes, ex=YDOC_TTL_SECONDS)
        self.fake_redis.set(ydoc_sv_key(other_project.id), huge_sv, ex=YDOC_TTL_SECONDS)
        self.fake_redis.set(ydoc_epoch_key(other_project.id), b"epoch-huge", ex=YDOC_TTL_SECONDS)
        self.fake_redis.sadd(DIRTY_PROJECTS_SET, str(other_project.id))

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis), \
             patch.object(tasks, "SYNC_REDIS", self.fake_redis):
            persist_project_on_disconnect(other_project.id)

        self.assertEqual(self.fake_redis.get(ydoc_epoch_key(other_project.id)), b"epoch-huge")
        self.assertEqual(self.fake_redis.get(ydoc_key(other_project.id)), huge_bytes)
        self.assertFalse(Code.objects.filter(project=other_project).exists())

    def test_candidate_based_threshold_for_drawing_heavy_docs_and_8kb_savings(self):
        from utils import redis_helpers

        # Unit check of candidate-based threshold rule: <= 2/3 OR saves >= 8 KB
        self.assertTrue(redis_helpers.is_compaction_worthwhile(30 * 1024, 20 * 1024))   # exact 2/3
        self.assertFalse(redis_helpers.is_compaction_worthwhile(24 * 1024, 17 * 1024))  # >2/3 and saves 7KB < 8KB
        self.assertTrue(redis_helpers.is_compaction_worthwhile(40 * 1024, 32 * 1024))   # >2/3 but saves exact 8KB
        self.assertFalse(redis_helpers.is_compaction_worthwhile(20 * 1024, 20 * 1024))  # not smaller

        # Drawing-heavy clean doc (>16 KB binary CRDT, zero bloat) -> untouched
        heavy_drawings = [
            {
                "type": "draw",
                "color": "#EF4444",
                "width": 2.0,
                "points": [{"x": float(i * 10 + j), "y": float(j * 2 + 0.5)} for j in range(60)],
            }
            for i in range(28)
        ]
        clean_doc = Y.YDoc(client_id=50)
        with clean_doc.begin_transaction() as txn:
            clean_doc.get_text("codetext").extend(txn, "print('clean drawings')\n")
            clean_doc.get_array("drawings").extend(txn, heavy_drawings)
        clean_bytes = Y.encode_state_as_update(clean_doc)
        clean_sv = Y.encode_state_vector(clean_doc)
        self.assertGreater(len(clean_bytes), COMPACT_EMPTY_MIN_BYTES)
        self._seed_redis(clean_bytes, clean_sv, epoch="epoch-clean-draw")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            self.assertFalse(redis_helpers.compact_ydoc_if_empty(self.project.id))
        self.assertEqual(self.fake_redis.get(ydoc_epoch_key(self.project.id)), b"epoch-clean-draw")

        # Drawing-heavy doc WITH >8 KB history bloat (where JSON size of drawings would far
        # exceed half of encoded state, so a JSON estimate would miss it) -> DOES compact!
        import json as _json
        bloated_bytes, bloated_sv = self._build_bloated_doc(
            final_text="print('bloated drawings')\n",
            final_drawings=heavy_drawings[:14],
            churn_rounds=1000,
        )
        drawings_json_bytes = len(_json.dumps(heavy_drawings[:14], separators=(",", ":")).encode("utf-8"))
        # Confirm this is the exact case JSON estimation misjudges (2x JSON > encoded), yet candidate saves >= 8 KB
        self.assertGreater(2 * drawings_json_bytes, len(bloated_bytes))
        self._seed_redis(bloated_bytes, bloated_sv, epoch="epoch-bloated-draw")

        with patch.object(redis_helpers, "SYNC_REDIS", self.fake_redis):
            compacted = redis_helpers.compact_ydoc_if_empty(self.project.id)
        self.assertTrue(compacted)
        self.assertGreaterEqual(len(bloated_bytes) - len(compacted["new_bytes"]), 8 * 1024)
        self.assertNotEqual(self.fake_redis.get(ydoc_epoch_key(self.project.id)), b"epoch-bloated-draw")
