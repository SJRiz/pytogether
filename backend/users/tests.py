from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APITestCase

from codes.models import Code
from projects.models import Project
from usergroups.models import Group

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
