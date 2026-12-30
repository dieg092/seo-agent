"""Cliente de Google Ads con las credenciales locales (~/.config/miwebdeboda)."""
import json, os
from google.ads.googleads.client import GoogleAdsClient

CFG = os.path.expanduser("~/.config/miwebdeboda")

def env():
    out = {}
    for line in open(f"{CFG}/google-ads.env"):
        if "=" in line:
            k, v = line.strip().split("=", 1)
            out[k] = v
    return out

def client(login=True):
    oauth = json.load(open(f"{CFG}/google-ads-oauth.json"))["installed"]
    tok = json.load(open(f"{CFG}/google-ads-token.json"))
    cfg = {
        "client_id": oauth["client_id"],
        "client_secret": oauth["client_secret"],
        "refresh_token": tok["refresh_token"],
        "use_proto_plus": True,
    }
    # Token de desarrollador (Centro de API de la MCC). Sin él la API va con acceso de exploración,
    # que no permite el Planificador de palabras clave.
    dev = env().get("GOOGLE_ADS_DEVELOPER_TOKEN", "").strip()
    if dev:
        cfg["developer_token"] = dev
    if login:
        cfg["login_customer_id"] = env()["GOOGLE_ADS_LOGIN_CUSTOMER_ID"]
    return GoogleAdsClient.load_from_dict(cfg)
