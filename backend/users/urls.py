from django.urls import path
from .views import register, me, google_login, microsoft_login, logout, delete_account, feedback, pro_waitlist, pro_waitlist_eligibility
from .tokens import CookieTokenRefreshView
from users.views import email_token_obtain_pair
from projects import views as project_views 

urlpatterns = [
    # JWT token obtain (email + password) and refresh
    path("auth/token/", email_token_obtain_pair, name="token_obtain_pair"),
    path("auth/token/refresh/", CookieTokenRefreshView.as_view(), name="token_refresh"),
    path("auth/logout/", logout, name="logout"),
    path("auth/delete-account/", delete_account, name="delete_account"),

    # Google login
    path("auth/google/", google_login, name="google_login"),

    # Microsoft login
    path("auth/microsoft/", microsoft_login, name="microsoft_login"),

    # Validates the token when a guest clicks the link
    path('validate-share-link/', project_views.validate_share_link, name='validate_share_link'),
    # Public read-only snippet content
    path('public/snippet/<str:token>/', project_views.get_snippet_content, name='get_snippet_content'),

    # others
    path("auth/register/", register, name="register"),
    path("me/", me, name="me"),
    path("feedback/", feedback, name="feedback"),
    path("pro-waitlist/", pro_waitlist, name="pro_waitlist"),
    path("pro-waitlist/eligibility/", pro_waitlist_eligibility, name="pro_waitlist_eligibility"),
]