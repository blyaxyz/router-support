import base64

from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF


def vault(settings, purpose):
    key = HKDF(
        algorithm=hashes.SHA256(), length=32, salt=None, info=("router-support/" + purpose).encode()
    ).derive(settings.device_token_pepper.encode())
    return Fernet(base64.urlsafe_b64encode(key))
