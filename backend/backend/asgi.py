# ASGI handles both sync and async, perfect because we need both
import os
from django.core.asgi import get_asgi_application

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'backend.settings')

from channels.routing import ProtocolTypeRouter, URLRouter
from .jwt_auth_middleware import JWTAuthMiddleware

# function for lazy import, because i keep getting errors
def get_ws_urlpatterns():
    from codes.routing import websocket_urlpatterns
    return websocket_urlpatterns

django_asgi_app = get_asgi_application()

# Clear stale live-socket presence from any previously crashed Daphne container
if os.environ.get("MULTI_INSTANCE_ASGI", "").lower() != "true":
    from utils.redis_helpers import reset_ephemeral_ws_presence
    reset_ephemeral_ws_presence()

application = ProtocolTypeRouter({
    "http": django_asgi_app,     # do django's usual stuff for http requests
    "websocket": JWTAuthMiddleware(
        URLRouter(
            get_ws_urlpatterns()        # for websockets, check if they are authenticated, then route them to their respective room
        )
    ),
})
