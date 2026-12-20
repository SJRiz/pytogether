from rest_framework import serializers
from .models import User, Feedback, ProWaitlistSignup

class RegisterSerializer(serializers.ModelSerializer):
    password = serializers.CharField(write_only=True, min_length=8)
    class Meta:
        model = User
        fields = ("id", "email", "password")

    # overwrite the .save() 
    def create(self, validated_data):
        # Ensures password is hashed via our manager
        return User.objects.create_user(**validated_data)

class UserSerializer(serializers.ModelSerializer):
    class Meta:
        model = User
        fields = ("id", "email", "date_joined")

class FeedbackSerializer(serializers.ModelSerializer):
    class Meta:
        model = Feedback
        fields = ("rating", "message")


class ProWaitlistSerializer(serializers.Serializer):
    email = serializers.EmailField()
    role = serializers.ChoiceField(
        choices=[c[0] for c in ProWaitlistSignup.ROLE_CHOICES],
        required=False,
        allow_null=True,
        allow_blank=True,
    )
    student_count_band = serializers.ChoiceField(
        choices=[c[0] for c in ProWaitlistSignup.STUDENT_BAND_CHOICES],
        required=False,
        allow_null=True,
        allow_blank=True,
    )
    feature_request = serializers.CharField(
        required=False,
        allow_blank=True,
        max_length=2000,
        default="",
    )
    plan_interest = serializers.ChoiceField(
        choices=[c[0] for c in ProWaitlistSignup.PLAN_INTEREST_CHOICES],
        required=True,
    )
    classrooms_context = serializers.CharField(
        required=False,
        allow_blank=True,
        max_length=500,
        default="",
    )
    source = serializers.ChoiceField(
        choices=[c[0] for c in ProWaitlistSignup.SOURCE_CHOICES],
        required=False,
        default="pro_page",
    )
    consented = serializers.BooleanField()
    website = serializers.CharField(required=False, allow_blank=True, default="")

    def validate_email(self, value):
        return value.strip().lower()

    def validate_consented(self, value):
        if value is not True:
            raise serializers.ValidationError("Consent is required to join the waitlist.")
        return value

    def validate(self, attrs):
        role = attrs.get("role") or None
        attrs["role"] = role
        if role not in ("teach", "interview"):
            attrs["student_count_band"] = None
        else:
            attrs["student_count_band"] = attrs.get("student_count_band") or None
        attrs["feature_request"] = (attrs.get("feature_request") or "").strip()
        if attrs.get("plan_interest") == "pro":
            attrs["classrooms_context"] = ""
        else:
            attrs["classrooms_context"] = (attrs.get("classrooms_context") or "").strip()
        if not attrs.get("source"):
            attrs["source"] = "pro_page"
        return attrs
