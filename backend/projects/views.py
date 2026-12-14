from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated, AllowAny
from rest_framework.response import Response
from rest_framework import status
from django.core import signing
from django.conf import settings
from django.db.models import F
from django.db.models.functions import Coalesce
from decouple import config

from .models import Project
from usergroups.models import Group
from codes.models import Code
from .serializers import ProjectDetailSerializer, ProjectCreateSerializer, ProjectUpdateSerializer
from utils.redis_helpers import active_set_key, cleanup_project_redis_keys, SYNC_REDIS

# Helper functions
def get_group_or_error(group_id):
    try:
        return Group.objects.get(id=group_id)
    except Group.DoesNotExist:
        return None

def get_project_or_error(project_id):
    try:
        # Annotate the code timestamp so serializers never fetch the
        # Code row (content + ydoc_state) to read updated_at.
        return Project.objects.annotate(
            code_updated_at=F("code__updated_at")
        ).get(id=project_id)
    except Project.DoesNotExist:
        return None

def check_membership_or_error(user, group):
    return group.group_members.filter(id=user.id).exists()

# Standard CRUD Routes
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def list_projects(request, group_id):
    group = get_group_or_error(group_id)
    if not group:
        return Response({"error": "Invalid group_id"}, status=400)
    if not check_membership_or_error(request.user, group):
        return Response({"error": "You are not in this group"}, status=403)

    projects = Project.objects.filter(group=group).annotate(
        code_updated_at=F("code__updated_at")
    )
    serializer = ProjectDetailSerializer(projects, many=True)

    project_data = serializer.data
    
    # inject active users in serializer
    if project_data:
        pipeline = SYNC_REDIS.pipeline()
        for p in project_data:
            pipeline.hlen(active_set_key(p['id']))
        
        counts = pipeline.execute()
        
        for idx, p in enumerate(project_data):
            p['active_users'] = counts[idx]

    return Response(serializer.data, status=200)

@api_view(["GET"])
@permission_classes([IsAuthenticated])
def get_project(request, group_id, project_id):
    group = get_group_or_error(group_id)
    project = get_project_or_error(project_id)

    if not group or not project: 
        return Response({"error": "Not found"}, status=404)
        
    if project.group_id != group.id:
        return Response({"error": "Project does not belong to this group"}, status=400)

    if not check_membership_or_error(request.user, group):
        return Response({"error": "Not authorized"}, status=403)

    serializer = ProjectDetailSerializer(project)
    return Response(serializer.data, status=200)

@api_view(["POST"])
@permission_classes([IsAuthenticated])
def create_project(request, group_id):
    group = get_group_or_error(group_id)
    if not group:
        return Response({"error": "Invalid group_id"}, status=400)
    
    if not check_membership_or_error(request.user, group):
        return Response({"error": "You are not in this group"}, status=403)

    serializer = ProjectCreateSerializer(data=request.data, context={"request": request})
    
    if serializer.is_valid():
        project = serializer.save(group=group)
        
        return Response(ProjectDetailSerializer(project).data, status=201)

    return Response(serializer.errors, status=400)

@api_view(["PUT"])
@permission_classes([IsAuthenticated])
def edit_project(request, group_id, project_id):
    group = get_group_or_error(group_id)
    project = get_project_or_error(project_id)

    if not group: return Response({"error": "Invalid group"}, status=400)
    if not project: return Response({"error": "Project not found"}, status=404)
    if project.group_id != group.id:
        return Response({"error": "Project does not belong to this group"}, status=400)
    if not check_membership_or_error(request.user, group):
        return Response({"error": "Not authorized"}, status=403)

    serializer = ProjectUpdateSerializer(data=request.data, context={"request": request})
    if serializer.is_valid():
        if "project_name" in serializer.validated_data:
            project.project_name = serializer.validated_data["project_name"]
            project.save(update_fields=["project_name"])
        return Response(ProjectDetailSerializer(project).data, status=200)

    return Response(serializer.errors, status=400)

@api_view(["DELETE"])
@permission_classes([IsAuthenticated])
def delete_project(request, group_id, project_id):
    group = get_group_or_error(group_id)
    project = Project.objects.filter(id=project_id).only("id", "group_id").first()

    if not group or not project: return Response({"error": "Not found"}, status=404)
    if project.group_id != group.id:
        return Response({"error": "Project does not belong to this group"}, status=400)
    if not check_membership_or_error(request.user, group):
        return Response({"error": "Not authorized"}, status=403)

    # make sure nobody is editing the project
    active_users = SYNC_REDIS.hlen(active_set_key(project.id))
    if active_users > 0:
        return Response({
            "error": f"Cannot delete project while {active_users} user(s) are actively editing it."
        }, status=400)

    # Code row cascades with the project; clear cached Redis state too
    pid = project.id
    project.delete()
    try:
        cleanup_project_redis_keys(pid)
    except Exception as e:
        print(f"Non-fatal Redis cleanup error for deleted project {pid}: {e}")
    return Response({"message": "Project deleted"}, status=200)


# SHARE LINKS & SNIPPETS
@api_view(['GET'])
@permission_classes([IsAuthenticated])
def generate_share_link(request, group_id, project_id):
    """
    Generates a link for REAL-TIME COLLABORATION (Edit Mode).
    User must be logged in to use this link.
    """
    group = get_group_or_error(group_id)
    if not group: return Response({"error": "Group not found"}, status=404)
    
    if not check_membership_or_error(request.user, group):
        return Response({"error": "Not authorized"}, status=403)
            
    signer = signing.TimestampSigner()
    share_payload = {
        "pid": project_id,
        "gid": group_id,
        "type": "share_link"
    }
    token = signer.sign_object(share_payload)
    
    naked_origin = config('NAKED_ORIGIN', default=None)
    domain = config('DOMAIN', default=None)

    if naked_origin:
        base_url = naked_origin
    elif domain:
        base_url = f"http://{domain}"
    else:
        base_url = "http://localhost:5173"
        
    return Response({
        "share_url": f"{base_url}/join-shared/{token}" 
    })

@api_view(['POST'])
@permission_classes([IsAuthenticated])
def validate_share_link(request):
    """
    Exchanges a token for Project Details.
    Used when a guest clicks the /join-shared/:token link.
    """
    token = request.data.get('token')
    if not token:
        return Response({"error": "Token required"}, status=400)

    signer = signing.TimestampSigner()
    try:
        data = signer.unsign_object(token)
        
        if data.get('type') != 'share_link':
            return Response({"error": "Invalid token type"}, status=400)

        project = Project.objects.only("id", "project_name").get(id=data['pid'])
        
        return Response({
            "project_id": project.id,
            "project_name": project.project_name,
            "group_id": data['gid'],
            "valid": True
        })
    except (signing.BadSignature, signing.SignatureExpired, Project.DoesNotExist):
        return Response({"error": "Invalid or expired link"}, status=400)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def generate_snippet_link(request, group_id, project_id):
    """
    Generates a READ-ONLY link for the Offline Playground.
    Anyone can open this link (no login required).
    """
    group = get_group_or_error(group_id)
    if not check_membership_or_error(request.user, group):
        return Response({"error": "Not authorized"}, status=403)

    signer = signing.TimestampSigner()
    snippet_payload = {
        "pid": project_id,
        "type": "snippet" # Distinguishes this from edit links
    }
    token = signer.sign_object(snippet_payload)
    
    naked_origin = config('NAKED_ORIGIN', default=None)
    domain = config('DOMAIN', default=None)

    if naked_origin:
        base_url = naked_origin
    elif domain:
        base_url = f"http://{domain}"
    else:
        base_url = "http://localhost:5173"

    return Response({
        "snippet_url": f"{base_url}/snippet/{token}"
    })


@api_view(['GET'])
@permission_classes([AllowAny])
def get_snippet_content(request, token):
    """
    Fetches the code content for the Offline Playground.
    """
    signer = signing.TimestampSigner()
    try:
        data = signer.unsign_object(token)
        
        if data.get('type') != 'snippet':
            return Response({"error": "Invalid token type"}, status=400)

        # Fetch only the two values returned; a full Code row would drag
        # ydoc_state through the pooler on this public endpoint.
        project_name = (
            Project.objects.filter(id=data['pid'])
            .values_list("project_name", flat=True)
            .first()
        )
        if project_name is None:
            raise Project.DoesNotExist
        content = (
            Code.objects.filter(project_id=data['pid'])
            .values_list("content", flat=True)
            .first()
        )
        if content is None:
            raise Code.DoesNotExist

        return Response({
            "code": content,
            "name": project_name
        })
    except (signing.BadSignature, signing.SignatureExpired, Project.DoesNotExist, Code.DoesNotExist):
        return Response({"error": "Snippet not found or expired"}, status=404)

@api_view(["GET"])
@permission_classes([IsAuthenticated])
def global_project_search(request):
    """
    Search for projects across all groups the user is a member of.
    """
    try:
        query = request.GET.get('q', '').strip()
        if not query:
            return Response([], status=200)

        # Get groups the user belongs to
        user_groups = Group.objects.filter(group_members=request.user)
        
        # Find matching projects
        projects = Project.objects.filter(
            group__in=user_groups,
            project_name__icontains=query
        ).select_related('group').annotate(
            latest_update=Coalesce('code__updated_at', 'created_at')
        ).order_by('-latest_update')[:20]

        data = []
        for p in projects:
            updated = p.latest_update
            data.append({
                "id": p.id,
                "project_name": p.project_name,
                "group_id": p.group.id,
                "group_name": p.group.group_name,
                "updated_at": updated
            })

        return Response(data, status=200)
    except Exception as e:
        print(f"Global search error: {e}")
        return Response({"error": "An error occurred during search"}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)