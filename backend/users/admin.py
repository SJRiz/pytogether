from django.contrib import admin
from django.contrib.auth.admin import UserAdmin as BaseUserAdmin
from .models import User, ProWaitlistSignup
from django.utils.translation import gettext_lazy as _

@admin.register(User)
class UserAdmin(BaseUserAdmin):
    fieldsets = (
        (None, {"fields": ("email", "password")}),
        (_("Personal info"), {"fields": ()}),
        (_("Permissions"), {"fields": ("is_active", "is_staff", "is_superuser", "groups", "user_permissions")}),
        (_("Important dates"), {"fields": ("last_login", "date_joined")}),
    )
    add_fieldsets = (
        (None, {
            "classes": ("wide",),
            "fields": ("email", "password1", "password2"),
        }),
    )
    list_display = ("email", "is_staff", "is_superuser")
    search_fields = ("email",)
    ordering = ("email",)


@admin.register(ProWaitlistSignup)
class ProWaitlistSignupAdmin(admin.ModelAdmin):
    list_display = ("email", "user", "plan_interest", "role", "student_count_band", "source", "consented_at", "created_at")
    list_filter = ("plan_interest", "role", "student_count_band", "source")
    search_fields = ("email", "user__email", "feature_request", "classrooms_context")
    raw_id_fields = ("user",)
    ordering = ("-created_at",)
    readonly_fields = ("consented_at", "created_at", "updated_at")
