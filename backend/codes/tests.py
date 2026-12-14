import asyncio
import uuid
import y_py as Y
from unittest.mock import AsyncMock, patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, TransactionTestCase
from django.test.utils import CaptureQueriesContext

from codes.consumers import YjsCodeConsumer
from codes.models import Code
from codes.tasks import snapshot_dirty_projects
from projects.models import Project
from usergroups.models import Group
from utils.redis_helpers import (
    DIRTY_PROJECTS_SET,
    ydoc_epoch_key,
    ydoc_key,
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


class FakeRedis:
    def __init__(self):
        self.kv = {}
        self.sets = {}

    def get(self, key):
        return self.kv.get(key)

    def set(self, key, val):
        self.kv[key] = val
        return True

    def mget(self, *keys):
        return [self.kv.get(k) for k in keys]

    def mset(self, mapping):
        self.kv.update(mapping)
        return True

    def delete(self, *keys):
        for k in keys:
            self.kv.pop(k, None)
            self.sets.pop(k, None)

    def expire(self, key, ttl):
        return key in self.kv

    def exists(self, key):
        return int(key in self.kv)

    def sadd(self, key, *vals):
        s = self.sets.setdefault(key, set())
        for v in vals:
            s.add(v.encode("utf-8") if isinstance(v, str) else v)

    def srem(self, key, *vals):
        s = self.sets.get(key, set())
        for v in vals:
            s.discard(v.encode("utf-8") if isinstance(v, str) else v)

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

    def lock(self, *args, **kwargs):
        return FakeLock()


class FakeAsyncRedis:
    def __init__(self, sync_redis):
        self.r = sync_redis

    async def get(self, key):
        return self.r.get(key)

    async def set(self, key, val):
        return self.r.set(key, val)

    async def mget(self, *keys):
        return self.r.mget(*keys)

    async def mset(self, mapping):
        return self.r.mset(mapping)

    async def exists(self, key):
        return self.r.exists(key)

    async def sadd(self, key, *vals):
        return self.r.sadd(key, *vals)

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
