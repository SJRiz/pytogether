from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APITestCase

from codes.models import Code
from projects.models import Project
from usergroups.models import Group
from users.models import ProWaitlistSignup

User = get_user_model()


class DeleteAccountTests(APITestCase):
    def setUp(self):
        self.url = reverse("delete_account")
        self.user = User.objects.create_user(email="owner@example.com", password="password123")
        self.other_member = User.objects.create_user(email="member@example.com", password="password123")

    def test_delete_account_requires_authentication(self):
        response = self.client.delete(self.url)
        self.assertIn(response.status_code, (status.HTTP_401_UNAUTHORIZED, status.HTTP_403_FORBIDDEN))

    @patch("users.views.SYNC_REDIS.delete")
    def test_delete_account_transfers_shared_groups_and_deletes_solo_groups(self, mock_redis_delete):
        shared_group = Group.objects.create(owner=self.user, group_name="Shared Team")
        shared_group.group_members.add(self.user, self.other_member)
        shared_project = Project.objects.create(group=shared_group, project_name="Shared Proj")
        Code.objects.create(project=shared_project, content="print('shared')")

        solo_group = Group.objects.create(owner=self.user, group_name="Solo Group")
        solo_group.group_members.add(self.user)
        solo_project = Project.objects.create(group=solo_group, project_name="Solo Proj")
        Code.objects.create(project=solo_project, content="print('solo')")

        member_only_group = Group.objects.create(owner=self.other_member, group_name="Other Owned")
        member_only_group.group_members.add(self.other_member, self.user)

        self.client.force_authenticate(user=self.user)
        response = self.client.delete(self.url)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertFalse(User.objects.filter(id=self.user.id).exists())

        shared_group.refresh_from_db()
        self.assertEqual(shared_group.owner, self.other_member)
        self.assertFalse(shared_group.group_members.filter(id=self.user.id).exists())
        self.assertTrue(Project.objects.filter(id=shared_project.id).exists())

        self.assertFalse(Group.objects.filter(id=solo_group.id).exists())
        self.assertFalse(Project.objects.filter(id=solo_project.id).exists())

        member_only_group.refresh_from_db()
        self.assertFalse(member_only_group.group_members.filter(id=self.user.id).exists())
        self.assertTrue(member_only_group.group_members.filter(id=self.other_member.id).exists())

        self.assertIn("refresh_token", response.cookies)
        self.assertEqual(response.cookies["refresh_token"].value, "")
        mock_redis_delete.assert_called_once()


class ProWaitlistTests(APITestCase):
    def setUp(self):
        cache.clear()
        self.url = reverse("pro_waitlist")

    def _base_payload(self, **overrides):
        payload = {
            "email": "teacher@example.com",
            "plan_interest": "pro",
            "source": "pro_page",
            "consented": True,
        }
        payload.update(overrides)
        return payload

    def test_each_plan_interest_value_saves(self):
        cases = [
            ("pro@example.com", "pro", "", ""),
            ("classrooms@example.com", "classrooms", "3 AP CS sections, Google Classroom", "3 AP CS sections, Google Classroom"),
            ("both@example.com", "both", "2 sections + 1-on-1 tutoring", "2 sections + 1-on-1 tutoring"),
        ]
        for email, plan, sent_context, expected_context in cases:
            cache.clear()
            response = self.client.post(
                self.url,
                self._base_payload(
                    email=email,
                    plan_interest=plan,
                    classrooms_context=sent_context,
                ),
                format="json",
            )
            self.assertEqual(response.status_code, status.HTTP_201_CREATED)
            signup = ProWaitlistSignup.objects.get(email=email)
            self.assertEqual(signup.plan_interest, plan)
            self.assertEqual(signup.classrooms_context, expected_context)
            self.assertEqual(signup.source, "pro_page")

    def test_invalid_or_missing_plan_interest_rejected(self):
        missing = self.client.post(
            self.url,
            {"email": "missing@example.com", "source": "pro_page", "consented": True},
            format="json",
        )
        self.assertEqual(missing.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn("plan_interest", missing.data)

        cache.clear()
        invalid = self.client.post(
            self.url,
            self._base_payload(email="invalid@example.com", plan_interest="enterprise"),
            format="json",
        )
        self.assertEqual(invalid.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn("plan_interest", invalid.data)

    def test_classrooms_context_over_500_chars_rejected(self):
        response = self.client.post(
            self.url,
            self._base_payload(
                email="long@example.com",
                plan_interest="classrooms",
                classrooms_context="a" * 501,
            ),
            format="json",
        )
        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn("classrooms_context", response.data)

    def test_pro_plan_clears_classrooms_context(self):
        response = self.client.post(
            self.url,
            self._base_payload(
                email="pro-with-ctx@example.com",
                plan_interest="pro",
                classrooms_context="Should be discarded for Pro",
            ),
            format="json",
        )
        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        signup = ProWaitlistSignup.objects.get(email="pro-with-ctx@example.com")
        self.assertEqual(signup.plan_interest, "pro")
        self.assertEqual(signup.classrooms_context, "")

    def test_duplicate_signup_returns_409_without_updating_plan_interest(self):
        first = self.client.post(
            self.url,
            self._base_payload(email="dup@example.com", plan_interest="pro"),
            format="json",
        )
        self.assertEqual(first.status_code, status.HTTP_201_CREATED)

        cache.clear()
        second = self.client.post(
            self.url,
            self._base_payload(email="dup@example.com", plan_interest="classrooms"),
            format="json",
        )
        self.assertEqual(second.status_code, status.HTTP_409_CONFLICT)
        signup = ProWaitlistSignup.objects.get(email="dup@example.com")
        self.assertEqual(signup.plan_interest, "pro")
