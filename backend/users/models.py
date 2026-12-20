from django.conf import settings
from django.db import models
from django.contrib.auth.models import AbstractBaseUser, PermissionsMixin, BaseUserManager

class UserManager(BaseUserManager):

    # special method to create a new user, hashes password and normalizes email
    def create_user(self, email, password=None, **extra_fields):
        if not email:
            raise ValueError("Users must provide an email address")
        email = self.normalize_email(email)
        user = self.model(email=email, **extra_fields)
        user.set_password(password)  # hash the password
        user.save(using=self._db)
        return user

    def create_superuser(self, email, password=None, **extra_fields):
        extra_fields.setdefault("is_superuser", True)

        # apparently django needs these, figured that out the hard way 
        extra_fields.setdefault("is_staff", True)
        extra_fields.setdefault("is_active", True)
        return self.create_user(email, password, **extra_fields)

class User(AbstractBaseUser, PermissionsMixin):
    email = models.EmailField(unique=True)
    is_active = models.BooleanField(default=True)
    is_staff  = models.BooleanField(default=False)
    date_joined = models.DateTimeField(auto_now_add=True)

    objects = UserManager()

    USERNAME_FIELD = "email"
    REQUIRED_FIELDS = []

    def __str__(self):
        return self.email

from django.core.validators import MinValueValidator, MaxValueValidator

class Feedback(models.Model):
    user = models.OneToOneField(User, on_delete=models.CASCADE, related_name="feedback")
    rating = models.IntegerField(validators=[MinValueValidator(1), MaxValueValidator(5)])
    message = models.TextField(blank=True, null=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f"Feedback from {self.user.email} - {self.rating} stars"


class ProWaitlistSignup(models.Model):
    ROLE_CHOICES = [
        ("teach", "Teach / tutor"),
        ("interview", "Interview / hire"),
        ("learn", "Learn"),
        ("other", "Other"),
    ]
    STUDENT_BAND_CHOICES = [
        ("1-5", "1-5"),
        ("6-20", "6-20"),
        ("20+", "20+"),
        ("na", "n/a"),
    ]
    SOURCE_CHOICES = [
        ("pro_page", "Pro page"),
        ("in_app_modal", "In-app modal"),
        ("in_app_banner", "In-app banner"),
        ("pro_teaser_sync", "IDE Sync teaser"),
        ("pro_teaser_permissions", "IDE Permissions teaser"),
        ("footer", "Footer"),
        ("nav", "Navbar"),
    ]
    PLAN_INTEREST_CHOICES = [
        ("pro", "Pro"),
        ("classrooms", "Classrooms"),
        ("both", "Both"),
    ]

    email = models.EmailField(unique=True)
    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="pro_waitlist_signup",
    )
    role = models.CharField(max_length=20, choices=ROLE_CHOICES, blank=True, null=True)
    student_count_band = models.CharField(max_length=10, choices=STUDENT_BAND_CHOICES, blank=True, null=True)
    feature_request = models.TextField(blank=True, default="")
    plan_interest = models.CharField(max_length=16, choices=PLAN_INTEREST_CHOICES, default="pro")
    classrooms_context = models.TextField(blank=True, default="")
    source = models.CharField(max_length=32, choices=SOURCE_CHOICES, default="pro_page")
    consented_at = models.DateTimeField()
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.email} ({self.role or 'unspecified'})"