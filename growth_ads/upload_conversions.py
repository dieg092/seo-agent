"""Sube a Google Ads (Data Manager API) la primera compra de cada boda que llegó
por un clic de anuncio. Lee producción en transacción de SOLO LECTURA.

Uso: upload_conversions.py [--send]   (sin --send: solo valida, no registra nada)
- Unidad: boda. WeddingFunnelEvent tiene un único «pago» por boda (el primer cobro
  válido, conciliado a diario); transactionId = sha256 de la boda, estable.
- Solo clics guardados con «Publicidad» aceptada (adClick* solo existe con ese consentimiento).
- Ventana: compra posterior al clic, dentro de 90 días; compras de los últimos 89 días.
- Un evento por petición: un registro inválido no bloquea a los demás.
- Cola persistente (escritura atómica): una venta solo cuenta como subida cuando
  Google confirma SUCCESS en requestStatus; las fallidas se reintentan 3 veces.
Última línea: JSON {"measurement_ok", "sent", "done", "pending", "rejected"}.
"""
import hashlib
import json
import os
import sys
from datetime import datetime, timedelta, timezone

import psycopg
from google.auth.transport.requests import AuthorizedSession
from google.oauth2.credentials import Credentials

SEND = "--send" in sys.argv
CFG = os.path.expanduser("~/.config/miwebdeboda")
QUEUE = os.path.expanduser("~/.local/share/miwebdeboda-growth/conversions.json")
API = "https://datamanager.googleapis.com/v1"
MAX_TRIES = 3


def env_file(path):
    out = {}
    for line in open(path):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            out[k] = v.strip().strip('"').strip("'")
    return out

def _host(url):
    return url.split("@")[-1].split("/")[0].replace("-pooler", "")


# Referencia de producción: la URL de solo lectura del embudo que usa seo-agent.
PROD_REF = env_file(os.path.expanduser("~/Projects/production/miwebdeboda/seo-agent/.env"))["APP_FUNNEL_DATABASE_URL"]



def load_queue():
    try:
        return json.load(open(QUEUE))
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError:
        os.replace(QUEUE, QUEUE + f".corrupto-{datetime.now():%Y%m%d%H%M%S}")
        print("cola corrupta: apartada y reconstruida (Ads deduplica por transactionId)", file=sys.stderr)
        return {}


def save_queue(q):
    tmp = QUEUE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(q, f, indent=1, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, QUEUE)


ads_env = env_file(f"{CFG}/google-ads.env")
db_url = env_file(os.path.expanduser(
    "~/Projects/production/miwebdeboda/wedding-invite-2/.env"))["BLOG_PHOTOS_DATABASE_URL"]  # producción
if _host(db_url) != _host(PROD_REF):
    sys.exit("la URL no es la de producción; aborto")

SQL = """
SELECT e."weddingPageId", e."occurredAt", e."amountCents", a."adClickKind", a."adClickId"
FROM "WeddingFunnelEvent" e
JOIN "WeddingPage" w ON w.id = e."weddingPageId"
JOIN "UserAcquisition" a ON a."userId" = w."userId"
WHERE e.type = 'pago' AND e."voidedAt" IS NULL
  AND a."adClickId" IS NOT NULL AND a."adClickKind" IN ('gclid','gbraid','wbraid')
  AND e."occurredAt" > a."adClickAt"
  AND e."occurredAt" < a."adClickAt" + interval '90 days'
  AND e."occurredAt" > now() - interval '89 days'
ORDER BY e."occurredAt"
"""
with psycopg.connect(db_url.split("?")[0], sslmode="require", autocommit=True) as conn:
    conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
    rows = conn.execute(SQL).fetchall()

oauth = json.load(open(f"{CFG}/google-ads-oauth.json"))["installed"]
tok = json.load(open(f"{CFG}/google-ads-token.json"))
session = AuthorizedSession(Credentials(
    None, refresh_token=tok["refresh_token"], client_id=oauth["client_id"], client_secret=oauth["client_secret"],
    token_uri="https://oauth2.googleapis.com/token", scopes=["https://www.googleapis.com/auth/datamanager"]))
DEST = {
    "operatingAccount": {"accountType": "GOOGLE_ADS", "accountId": ads_env["GOOGLE_ADS_CUSTOMER_ID"]},
    "loginAccount": {"accountType": "GOOGLE_ADS", "accountId": ads_env["GOOGLE_ADS_LOGIN_CUSTOMER_ID"]},
    "productDestinationId": ads_env["GOOGLE_ADS_CONVERSION_ACTION_ID"],
}
CONSENT = {"adUserData": "CONSENT_GRANTED", "adPersonalization": "CONSENT_GRANTED"}


def iso(at):
    at = at.replace(tzinfo=timezone.utc) if at.tzinfo is None else at.astimezone(timezone.utc)
    return at.isoformat().replace("+00:00", "Z")


def ingest(event, validate_only):
    body = {"destinations": [DEST], "consent": CONSENT, "events": [event], "validateOnly": validate_only}
    return session.post(f"{API}/events:ingest", json=body, timeout=60)


now = datetime.now(timezone.utc)
queue = load_queue()
rejected = 0

# 1. Estado de lo enviado: solo SUCCESS cuenta como subida.
for tid, item in queue.items():
    if item["status"] != "sent" or not SEND:
        continue
    sent_at = datetime.fromisoformat(item["sentAt"])
    if now - sent_at < timedelta(minutes=30):
        continue
    r = session.get(f"{API}/requestStatus:retrieve", params={"requestId": item["requestId"]}, timeout=60)
    if not r.ok:
        continue
    statuses = [d.get("requestStatus") for d in r.json().get("requestStatusPerDestination", [])]
    if statuses and all(s == "SUCCESS" for s in statuses):
        item["status"] = "done"
    elif any(s in ("FAILED", "PARTIAL_SUCCESS") for s in statuses) or now - sent_at > timedelta(hours=24):
        item["status"] = "retry"
        item["lastError"] = ",".join(s or "?" for s in statuses) or "sin estado en 24 h"

# 2. Ventas nuevas o por reintentar, una por petición.
sent = 0
for wedding_id, at, cents, kind, click in rows:
    tid = hashlib.sha256(wedding_id.encode()).hexdigest()[:32]
    item = queue.get(tid, {"status": "new", "tries": 0})
    if item["status"] in ("done", "sent", "rejected"):
        continue
    if item["tries"] >= MAX_TRIES:
        if item["status"] != "rejected":
            item["status"] = "rejected"
        rejected += 1
        queue[tid] = item
        continue
    event = {"eventTimestamp": iso(at), "transactionId": tid, "conversionValue": round(cents / 100, 2),
             "currency": "EUR", "eventSource": "WEB", "adIdentifiers": {kind: click}, "consent": CONSENT}
    r = ingest(event, validate_only=not SEND)
    if not SEND:
        print("validación", tid[:8], r.status_code)
        continue
    item["tries"] += 1
    if r.ok:
        item.update(status="sent", requestId=r.json().get("requestId"), sentAt=now.isoformat())
        sent += 1
    else:
        item.update(status="retry", lastError=f"HTTP {r.status_code}")
        if r.status_code == 400:
            item["status"] = "rejected"
            rejected += 1
    queue[tid] = item
    save_queue(queue)

# 3. Prueba de permisos y destino aunque no haya ventas: así la medición se
#    verifica cada día, no solo cuando llega una venta.
probe = ingest({"eventTimestamp": iso(now - timedelta(hours=1)), "transactionId": "validacion", "conversionValue": 1,
                "currency": "EUR", "eventSource": "WEB", "adIdentifiers": {"gclid": "validacion"}, "consent": CONSENT},
               validate_only=True)
if SEND:
    save_queue(queue)

summary = {
    "measurement_ok": probe.ok and rejected == 0,
    "sent": sent,
    "done": sum(1 for i in queue.values() if i["status"] == "done"),
    "pending": sum(1 for i in queue.values() if i["status"] in ("sent", "retry", "new")),
    "rejected": sum(1 for i in queue.values() if i["status"] == "rejected"),
    "in_window": len(rows),
}
if not probe.ok:
    print("la prueba de Data Manager falló:", probe.status_code, " ".join(probe.text.split())[:300], file=sys.stderr)
print(json.dumps(summary))
sys.exit(0 if probe.ok else 1)
