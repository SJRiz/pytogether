import requests
import jwt
from datetime import timedelta
from django.contrib.auth import get_user_model
from django.db import IntegrityError, transaction
from django.db.models import Q
from rest_framework.decorators import api_view, permission_classes, throttle_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.throttling import AnonRateThrottle
from rest_framework.response import Response
from rest_framework import status
from .serializers import RegisterSerializer, UserSerializer
from .tokens import EmailTokenObtainPairSerializer
from rest_framework_simplejwt.tokens import RefreshToken
from django.utils import timezone
from django.conf import settings
from utils.daily_logger import track_user_sync
from utils.redis_helpers import SYNC_REDIS, user_profile_key
from usergroups.models import Group
from .models import Feedback, ProWaitlistSignup
from .serializers import FeedbackSerializer, ProWaitlistSerializer

User = get_user_model()


@api_view(["POST"])
@permission_classes([AllowAny])
def google_login(request):
    """The frontend mainly handles the oauth, we just have to make sure their google login token is actually valid"""
    token = request.data.get("access_token")
    if not token:
        return Response({"error": "Missing Google token"}, status=status.HTTP_400_BAD_REQUEST)

    try:
        google_resp = requests.get(
            "https://oauth2.googleapis.com/tokeninfo",
            params={"id_token": token},
            timeout=10,
        )
    except requests.exceptions.RequestException:
        return Response({"error": "Could not connect to Google"}, status=status.HTTP_503_SERVICE_UNAVAILABLE)

    if google_resp.status_code != 200:
        return Response({"error": "Invalid Google token"}, status=status.HTTP_400_BAD_REQUEST)

    google_data = google_resp.json()
    if google_data.get("iss") not in ("accounts.google.com", "https://accounts.google.com"):
        return Response({"error": "Invalid Google token issuer"}, status=status.HTTP_400_BAD_REQUEST)

    email = google_data.get("email")
    if not email:
        return Response({"error": "Email not available"}, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(email=email).first()
    if user is None:
        user = User.objects.create_user(email=email)

    user.last_login = timezone.now()
    user.save(update_fields=['last_login'])

    # issue tokens
    refresh = RefreshToken.for_user(user)
    response = Response({"access": str(refresh.access_token), "email": user.email})

    response.set_cookie(
        key="refresh_token",
        value=str(refresh),
        httponly=True,
        secure=settings.SESSION_COOKIE_SECURE,
        samesite="Lax",
        max_age=30*24*60*60,  # 30 days
        path="/"
    )

    return response


@api_view(["POST"])
@permission_classes([AllowAny])
def microsoft_login(request):
    """Validate Microsoft ID token and log the user in (mirrors google_login)."""
    token = request.data.get("access_token")
    if not token:
        return Response({"error": "Missing Microsoft token"}, status=status.HTTP_400_BAD_REQUEST)

    try:
        decoded = jwt.decode(token, options={"verify_signature": False})
        email = decoded.get("preferred_username") or decoded.get("email")
    except Exception:
        return Response({"error": "Invalid Microsoft token"}, status=status.HTTP_400_BAD_REQUEST)

    if not email:
        return Response({"error": "Email not available from Microsoft"}, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(email=email).first()
    if user is None:
        user = User.objects.create_user(email=email)

    user.last_login = timezone.now()
    user.save(update_fields=['last_login'])

    refresh = RefreshToken.for_user(user)
    response = Response({"access": str(refresh.access_token), "email": user.email})

    response.set_cookie(
        key="refresh_token",
        value=str(refresh),
        httponly=True,
        secure=settings.SESSION_COOKIE_SECURE,
        samesite="Lax",
        max_age=30*24*60*60,
        path="/"
    )

    return response

@api_view(['POST'])
@permission_classes([AllowAny])
def email_token_obtain_pair(request):
    """ JWT login with email & password. """
    serializer = EmailTokenObtainPairSerializer(data=request.data)

    if serializer.is_valid():
        tokens = serializer.validated_data
        
        # Create response with only access token
        response = Response({
            "access": tokens["access"]
        }, status=status.HTTP_200_OK)
        
        # Set refresh token as HttpOnly cookie
        response.set_cookie(
            key="refresh_token",
            value=tokens["refresh"],
            httponly=True,
            secure=True,
            samesite='Lax',
            max_age=30*24*60*60,  # 30 days
            path="/",
        )
        
        return response
    else:
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
    
@api_view(["POST"])
@permission_classes([AllowAny])
def register(request):
    """ Register with email + password. Returns created user (without password). """
    email = request.data.get("email")
    password = request.data.get("password")
    
    if email:
        user = User.objects.filter(email=email).first()
        if user:
            # reset password
            if user.password == "" or not user.password:
                if not password or len(password) < 8:
                    return Response({"password": ["Ensure this field has at least 8 characters."]}, status=status.HTTP_400_BAD_REQUEST)
                
                user.set_password(password)
                user.save()
                
                refresh = RefreshToken.for_user(user)
                response_data = RegisterSerializer(user).data
                response_data["access"] = str(refresh.access_token)
                
                response = Response(response_data, status=status.HTTP_200_OK)
                response.set_cookie(
                    key="refresh_token",
                    value=str(refresh),
                    httponly=True,
                    secure=settings.SESSION_COOKIE_SECURE,
                    samesite='Lax',
                    max_age=30*24*60*60,
                    path="/",
                )
                return response
            else:
                return Response({"email": ["A user with this email already exists."]}, status=status.HTTP_400_BAD_REQUEST)

    serializer = RegisterSerializer(data=request.data)
    if serializer.is_valid():
        user = serializer.save()
        
        refresh = RefreshToken.for_user(user)
        response_data = RegisterSerializer(user).data
        response_data["access"] = str(refresh.access_token)
        
        response = Response(response_data, status=status.HTTP_201_CREATED)
        response.set_cookie(
            key="refresh_token",
            value=str(refresh),
            httponly=True,
            secure=True,
            samesite='Lax',
            max_age=30*24*60*60,
            path="/",
        )
        return response
    return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

@api_view(["POST"])
@permission_classes([IsAuthenticated])
def logout(request):
    """ Logout the user by clearing the refresh token cookie.
    Expects the refresh token in the cookie."""
    try:
        # Remove refresh token cookie
        response = Response({"detail": "Logged out successfully"}, status=status.HTTP_200_OK)
        response.delete_cookie("refresh_token", path="/")
        return response
    
    except Exception as e:
        return Response({"detail": str(e)}, status=status.HTTP_400_BAD_REQUEST)


@api_view(["DELETE"])
@permission_classes([IsAuthenticated])
def delete_account(request):
    """Permanently delete the authenticated user's account.

    Transfers ownership of any shared groups the user owns to another remaining
    member so shared projects are preserved, and deletes solo groups.
    """
    user = request.user
    user_id = user.id

    with transaction.atomic():
        owned_groups = Group.objects.select_for_update().filter(owner=user)
        for group in owned_groups:
            next_owner = group.group_members.exclude(id=user_id).order_by("id").first()
            if next_owner is not None:
                group.owner = next_owner
                group.save(update_fields=["owner"])
                group.group_members.remove(user)
            else:
                group.delete()

        for group in Group.objects.filter(group_members=user):
            group.group_members.remove(user)
            if group.group_members.count() == 0:
                group.delete()

        user.delete()

    try:
        SYNC_REDIS.delete(user_profile_key(str(user_id)))
    except Exception as e:
        print(f"Non-fatal Redis cleanup error for deleted user {user_id}: {e}")

    response = Response({"detail": "Account deleted successfully"}, status=status.HTTP_200_OK)
    response.delete_cookie("refresh_token", path="/")
    return response

# debug endpoint
@api_view(["GET"])
@permission_classes([IsAuthenticated])
def me(request):
    """ Protected endpoint returning current user's data. """
    track_user_sync(request.user.id)
    return Response(UserSerializer(request.user).data)

@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def feedback(request):
    """ Handle user feedback (star rating and message) """
    if request.method == "GET":
        try:
            feedback_obj = Feedback.objects.get(user=request.user)
            return Response(FeedbackSerializer(feedback_obj).data)
        except Feedback.DoesNotExist:
            return Response({"rating": 0, "message": ""})
            
    if request.method == "POST":
        rating = request.data.get("rating")
        message = request.data.get("message", "")
        
        try:
            rating_int = int(rating)
            if not (1 <= rating_int <= 5):
                raise ValueError("Rating out of bounds")
        except (ValueError, TypeError):
            return Response({"error": "Valid rating (1-5) is required"}, status=status.HTTP_400_BAD_REQUEST)
            
        feedback_obj, created = Feedback.objects.update_or_create(
            user=request.user,
            defaults={"rating": rating_int, "message": message}
        )
        
        return Response(FeedbackSerializer(feedback_obj).data)


class ProWaitlistThrottle(AnonRateThrottle):
    scope = "pro_waitlist"


@api_view(["POST"])
@permission_classes([AllowAny])
@throttle_classes([ProWaitlistThrottle])
def pro_waitlist(request):
    """Add a PyTogether Pro waitlist signup once per user/email (with honeypot + rate limit)."""
    if (request.data.get("website") or "").strip():
        return Response({"status": "ok"}, status=status.HTTP_200_OK)

    user = request.user if request.user.is_authenticated else None
    if user is not None and ProWaitlistSignup.objects.filter(user=user).exists():
        return Response(
            {"detail": "You are already on the waitlist."},
            status=status.HTTP_409_CONFLICT,
        )

    serializer = ProWaitlistSerializer(data=request.data)
    if not serializer.is_valid():
        first_error = next(iter(serializer.errors.values()))[0]
        return Response(
            {"detail": str(first_error), **serializer.errors},
            status=status.HTTP_400_BAD_REQUEST,
        )

    data = serializer.validated_data
    if ProWaitlistSignup.objects.filter(email=data["email"]).exists():
        return Response(
            {"detail": "This email is already on the waitlist."},
            status=status.HTTP_409_CONFLICT,
        )

    try:
        ProWaitlistSignup.objects.create(
            user=user,
            email=data["email"],
            role=data["role"],
            student_count_band=data["student_count_band"],
            feature_request=data["feature_request"],
            plan_interest=data["plan_interest"],
            classrooms_context=data["classrooms_context"],
            source=data["source"],
            consented_at=timezone.now(),
        )
    except IntegrityError:
        return Response(
            {"detail": "You are already on the waitlist."},
            status=status.HTTP_409_CONFLICT,
        )

    return Response({"status": "ok"}, status=status.HTTP_201_CREATED)


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def pro_waitlist_eligibility(request):
    """Return whether the authenticated user should see the Pro waitlist modal or IDE teasers."""
    already_signed_up = ProWaitlistSignup.objects.filter(
        Q(user=request.user) | Q(email=request.user.email.lower())
    ).exists()

    owned_group_ids = list(Group.objects.filter(owner=request.user).values_list("id", flat=True))
    group_id = request.query_params.get("group_id")
    if group_id is not None:
        is_group_owner = str(group_id).isdigit() and int(group_id) in owned_group_ids
    else:
        is_group_owner = len(owned_group_ids) > 0

    if already_signed_up:
        return Response({
            "eligible": False,
            "already_signed_up": True,
            "is_group_owner": is_group_owner,
            "owned_group_ids": owned_group_ids,
        })

    account_older_than_day = (timezone.now() - request.user.date_joined) > timedelta(days=1)
    return Response({
        "eligible": account_older_than_day and is_group_owner,
        "already_signed_up": False,
        "is_group_owner": is_group_owner,
        "owned_group_ids": owned_group_ids,
    })

