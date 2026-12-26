"""Kryptering av pålogging og tokens (AES-256-GCM, nøkkel i CRED_KEY). Samme format som ctl/index.ts:
base64(iv 12 byte + chiffertekst + tag), med navnet som AAD."""
import base64, os
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

def _aes():
    key = base64.b64decode(os.environ["CRED_KEY"].strip())
    if len(key) != 32:
        raise SystemExit("CRED_KEY må være 32 byte, base64-kodet")
    return AESGCM(key)

def encrypt(name, text):
    iv = os.urandom(12)
    return base64.b64encode(iv + _aes().encrypt(iv, text.encode(), name.encode())).decode()

def decrypt(name, data):
    raw = base64.b64decode(data)
    return _aes().decrypt(raw[:12], raw[12:], name.encode()).decode()
