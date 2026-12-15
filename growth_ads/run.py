"""Agente autónomo de Google Ads (LaunchAgent com.miwebdeboda.growth-ads, cada hora).

Cada hora:   guarda (interruptor ~/.growth/OFF, política firmada, tope de gasto) y latido.
Cada día:    sube ventas con clic (Data Manager), copia el gasto con IVA al libro,
             excluye búsquedas ajenas y decide si abre el siguiente ciclo.
Cada lunes:  informe por Telegram.
Solo pide algo al fundador cuando la política está a punto de caducar.

Credenciales y estado fuera del repo (público): ~/.config/miwebdeboda y
~/.local/share/miwebdeboda-growth. Uso: run.py [--dry] (no escribe en Ads ni en BD).
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import traceback
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import psycopg

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from growth_ads import decide  # noqa: E402
from growth_ads.ads_client import client, env  # noqa: E402
from growth_ads.campaigns import build_cycle_ops, cycle_name  # noqa: E402

DRY = "--dry" in sys.argv
MADRID = ZoneInfo("Europe/Madrid")
SEO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_ENV = os.path.expanduser("~/Projects/production/miwebdeboda/wedding-invite-2/.env")
STATE_PATH = os.path.expanduser("~/.local/share/miwebdeboda-growth/state.json")
KILL = os.path.expanduser("~/.growth/OFF")
VAT = 1.21  # Google factura IVA encima y hoy no se recupera
PREMIUM_CENTS = 4900  # precio de entrada de Premium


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



SEO_ENV = env_file(f"{SEO}/.env")


def load_state():
    try:
        return json.load(open(STATE_PATH))
    except FileNotFoundError:
        return {}


def save_state(s):
    if DRY:
        return
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w") as f:
        json.dump(s, f, indent=1, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, STATE_PATH)


def telegram(text, state=None, dedupe_key=None):
    """Aviso al fundador; con dedupe_key, como mucho una vez al día por motivo."""
    if dedupe_key and state is not None:
        today = date.today().isoformat()
        sent = state.setdefault("alerts", {})
        if sent.get(dedupe_key) == today:
            return
        sent[dedupe_key] = today
    print("TELEGRAM:", text.replace("\n", " | "))
    if DRY:
        return
    try:
        data = urllib.parse.urlencode({"chat_id": SEO_ENV["TELEGRAM_CHAT_ID"], "text": text, "parse_mode": "HTML"}).encode()
        urllib.request.urlopen(f"https://api.telegram.org/bot{SEO_ENV['TELEGRAM_BOT_TOKEN']}/sendMessage", data, timeout=20)
    except Exception as e:  # el aviso nunca tumba al agente
        print("telegram falló:", type(e).__name__)


def seo_db():
    return psycopg.connect(SEO_ENV["DATABASE_URL"].split("?")[0], sslmode="require")


def web_db_readonly():
    url = env_file(WEB_ENV)["BLOG_PHOTOS_DATABASE_URL"]  # producción, a propósito
    if _host(url) != _host(PROD_REF):
        raise RuntimeError("la URL de la web no es la de producción")
    conn = psycopg.connect(url.split("?")[0], sslmode="require", autocommit=True)
    conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
    return conn


def read_policy(state) -> decide.Policy:
    """Lee la firma de GitHub; si GitHub no responde usa la última leída (nunca la inventa)."""
    def gh(name):
        r = subprocess.run(["gh", "variable", "get", name, "-R", "dieg092/seo-agent"],
                           capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            raise RuntimeError(r.stderr.strip()[:200])
        return r.stdout.strip()
    try:
        cap, exp = int(gh("GROWTH_LOSS_CAP_CENTS") or 0), gh("GROWTH_POLICY_EXPIRES")
        state["policy"] = {"cap": cap, "expires": exp}
    except Exception:
        cached = state.get("policy")
        if not cached:
            return decide.Policy(0, None)
        cap, exp = cached["cap"], cached["expires"]
    return decide.Policy(cap, date.fromisoformat(exp) if exp else None)


def heartbeat(status):
    if DRY:
        return
    with seo_db() as conn:
        conn.execute(
            'INSERT INTO seo_agent."WorkflowHeartbeat" (id, "workflowName", "lastRunAt", "lastStatus", "updatedAt") '
            "VALUES (gen_random_uuid()::text, 'growth-ads', now(), %s, now()) "
            'ON CONFLICT ("workflowName") DO UPDATE SET "lastRunAt" = now(), "lastStatus" = EXCLUDED."lastStatus", "updatedAt" = now()',
            (status,))


class Ads:
    def __init__(self):
        self.c = client()
        self.cid = env()["GOOGLE_ADS_CUSTOMER_ID"]
        self.ga = self.c.get_service("GoogleAdsService")

    def q(self, query):
        return list(self.ga.search(customer_id=self.cid, query=query))

    def cycles(self):
        rows = self.q("SELECT campaign.resource_name, campaign.name, campaign.status, campaign.start_date_time, "
                      "campaign.end_date_time, campaign_budget.total_amount_micros, metrics.cost_micros "
                      "FROM campaign WHERE campaign.status != 'REMOVED' AND campaign.name LIKE 'Ciclo %'")
        out = []
        for r in rows:
            try:
                n = int(r.campaign.name.split()[1])
            except (IndexError, ValueError):
                continue
            out.append({"rn": r.campaign.resource_name, "n": n, "status": r.campaign.status.name,
                        "start": date.fromisoformat(r.campaign.start_date_time[:10]),
                        "end": date.fromisoformat(r.campaign.end_date_time[:10]),
                        "budget_cents": r.campaign_budget.total_amount_micros // 10_000,
                        "cost_cents": round(r.metrics.cost_micros / 10_000)})
        return sorted(out, key=lambda x: x["n"])

    def pause_all(self):
        active = [r.campaign.resource_name for r in self.q("SELECT campaign.resource_name FROM campaign WHERE campaign.status = 'ENABLED'")]
        if not active or DRY:
            return len(active)
        ops = []
        for rn in active:
            op = self.c.get_type("CampaignOperation")
            op.update.resource_name = rn
            op.update.status = self.c.enums.CampaignStatusEnum.PAUSED
            op.update_mask.paths.append("status")
            ops.append(op)
        self.c.get_service("CampaignService").mutate_campaigns(customer_id=self.cid, operations=ops)
        return len(active)

    def search_terms(self, campaign_rn, since=None):
        where = f"campaign.resource_name = '{campaign_rn}'"
        if since and since > date.today().isoformat():
            return []
        where += (f" AND segments.date BETWEEN '{since}' AND '{date.today().isoformat()}'" if since
                  else " AND segments.date DURING LAST_30_DAYS")
        rows = self.q(f"SELECT search_term_view.search_term, metrics.clicks, metrics.cost_micros FROM search_term_view WHERE {where}")
        return [(r.search_term_view.search_term, r.metrics.clicks, round(r.metrics.cost_micros / 10_000)) for r in rows]

    def negatives(self, campaign_rn):
        rows = self.q("SELECT campaign_criterion.keyword.text FROM campaign_criterion "
                      f"WHERE campaign.resource_name = '{campaign_rn}' AND campaign_criterion.negative = TRUE "
                      "AND campaign_criterion.type = 'KEYWORD'")
        return {r.campaign_criterion.keyword.text.lower() for r in rows}

    def add_negatives(self, campaign_rn, terms):
        if not terms or DRY:
            return
        ops = []
        for t in terms:
            op = self.c.get_type("CampaignCriterionOperation")
            op.create.campaign = campaign_rn
            op.create.negative = True
            op.create.keyword.text = t
            op.create.keyword.match_type = self.c.enums.KeywordMatchTypeEnum.EXACT
            ops.append(op)
        self.c.get_service("CampaignCriterionService").mutate_campaign_criteria(customer_id=self.cid, operations=ops)

    def daily_cost(self):
        rows = self.q("SELECT segments.date, metrics.cost_micros FROM customer WHERE segments.date DURING LAST_30_DAYS")
        return {r.segments.date: round(r.metrics.cost_micros / 10_000 * VAT) for r in rows}

    def create_cycle(self, nc: decide.NextCycle, extra_negatives):
        req = self.c.get_type("MutateGoogleAdsRequest")
        req.customer_id = self.cid
        req.mutate_operations.extend(build_cycle_ops(self.c, self.cid, nc.number, nc.budget_cents, nc.start, nc.end,
                                                     extra_negatives, enabled=True))
        req.validate_only = DRY
        self.ga.mutate(request=req)


def total_spend_cents() -> int:
    with seo_db() as conn:
        return conn.execute('SELECT COALESCE(SUM("costCents"),0) FROM seo_agent."GrowthAdSpend"').fetchone()[0]


def liquid_cents() -> int:
    """Caja libre (bankroll) del último cierre del libro: ingresos netos − reservas − Ads."""
    with seo_db() as conn:
        row = conn.execute('SELECT "liquidCents" FROM seo_agent."GrowthBalanceSnapshot" ORDER BY day DESC LIMIT 1').fetchone()
    return row[0] if row else 0


def ad_revenue_net_cents(state) -> int:
    """Lo cobrado (neto de comisión estimada) por bodas que llegaron de un anuncio.
    Si producción no responde se usa el último valor leído; nunca se inventa."""
    try:
        with web_db_readonly() as conn:
            amounts = [r[0] or 0 for r in conn.execute(
                'SELECT e."amountCents" FROM "WeddingFunnelEvent" e JOIN "WeddingPage" w ON w.id = e."weddingPageId" '
                'JOIN "UserAcquisition" a ON a."userId" = w."userId" '
                "WHERE e.type = 'pago' AND e.\"voidedAt\" IS NULL AND a.\"adClickId\" IS NOT NULL "
                'AND e."occurredAt" > a."adClickAt"').fetchall()]
        state["ad_revenue_net"] = sum(decide.net_of_fees(a) for a in amounts)
    except Exception:
        traceback.print_exc()
    return state.get("ad_revenue_net", 0)


def organic_baseline():
    """Registros reales y bodas de pago sin anuncio (ni clic ni «un anuncio en Google»)
    en el último año, con 14 días de margen para que paguen: el punto de partida de la
    conversión registro→pago. Sin cuentas de invitado: no son registros."""
    with web_db_readonly() as conn:
        return conn.execute(
            'WITH u AS (SELECT u.id FROM "User" u LEFT JOIN "UserAcquisition" a ON a."userId" = u.id '
            'WHERE a."adClickId" IS NULL AND u."createdAt" > now() - interval \'365 days\' '
            'AND u.email NOT LIKE \'%%@miwebdeboda.local\' AND u."howFoundUs" IS DISTINCT FROM \'google_ads\' '
            'AND u."createdAt" < now() - interval \'14 days\') '
            'SELECT count(*), count(DISTINCT w."userId") FILTER (WHERE e.id IS NOT NULL) FROM u '
            'LEFT JOIN "WeddingPage" w ON w."userId" = u.id '
            "LEFT JOIN \"WeddingFunnelEvent\" e ON e.\"weddingPageId\" = w.id AND e.type = 'pago' AND e.\"voidedAt\" IS NULL"
        ).fetchone()


def cycle_clicks(ads, cycle):
    if cycle["start"] > date.today():
        return 0
    rows = ads.q(f"SELECT metrics.clicks FROM campaign WHERE campaign.resource_name = '{cycle['rn']}' "
                 f"AND segments.date BETWEEN '{cycle['start']}' AND '{min(cycle['end'], date.today())}'")
    return sum(r.metrics.clicks for r in rows)


def cycle_roi(cycle, regs, paid):
    org_regs, org_paid = organic_baseline()
    return decide.expected_roi(round(cycle["cost_cents"] * VAT), regs, paid, org_regs, org_paid,
                               decide.net_of_fees(PREMIUM_CENTS))


def money(ads, state):
    """(gasto con IVA, ingreso neto de Ads, pérdida neta)."""
    spent = max(total_spend_cents(), live_spend_cents(ads))
    revenue = ad_revenue_net_cents(state)
    return spent, revenue, decide.net_loss(spent, revenue)


# Quién llegó por anuncio: el clic guardado (solo con la cookie de publicidad, que acepta una minoría
# de las visitas) o, sin él, quien lo declara al registrarse. Sirve para decidir si
# seguir; el tope de pérdida (ad_revenue_net_cents) sigue contando solo clics.
AD_USERS = (
    'SELECT u.id, coalesce(a."adClickAt", u."createdAt") AS at FROM "User" u '
    'LEFT JOIN "UserAcquisition" a ON a."userId" = u.id '
    'WHERE (a."adClickId" IS NOT NULL OR u."howFoundUs" = \'google_ads\') '
    'AND u.email NOT LIKE \'%%@miwebdeboda.local\''
)


def ad_outcomes(since: date, until: date | None = None):
    """Registros y bodas de pago que llegaron por anuncio (solo lectura)."""
    until = until or date.today() + timedelta(days=1)
    with web_db_readonly() as conn:
        regs = conn.execute(f'SELECT count(*) FROM ({AD_USERS}) x WHERE x.at >= %s AND x.at < %s',
                            (since, until)).fetchone()[0]
        paid = conn.execute(
            f'SELECT count(DISTINCT w.id) FROM ({AD_USERS}) x JOIN "WeddingPage" w ON w."userId" = x.id '
            'JOIN "WeddingFunnelEvent" e ON e."weddingPageId" = w.id '
            "WHERE e.type = 'pago' AND e.\"voidedAt\" IS NULL "
            'AND x.at >= %s AND x.at < %s AND e."occurredAt" > x.at', (since, until)).fetchone()[0]
    return regs, paid


def upload_sales(state, today):
    """Sube ventas y verifica la medición. Devuelve el resumen; nunca lanza por la subida."""
    r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "upload_conversions.py")]
                       + ([] if DRY else ["--send"]), capture_output=True, text=True, timeout=600)
    lines = r.stdout.strip().splitlines()
    print("\n".join(lines[-3:]))
    try:
        summary = json.loads(lines[-1]) if lines else {}
    except json.JSONDecodeError:
        summary = {}
    if r.returncode == 0 and summary.get("measurement_ok"):
        state["measurement_ok_at"] = today.isoformat()
    else:
        err = (r.stderr.strip().splitlines() or ["sin detalle"])[-1][:300]
        telegram(f"⚠️ <b>Growth · Ads</b>\nLa subida de ventas a Google Ads no está funcionando: {err}", state, "upload")
    if summary.get("rejected"):
        telegram(f"⚠️ <b>Growth · Ads</b>\nGoogle rechazó {summary['rejected']} venta(s) tras 3 intentos.", state, "rejected")
    return summary


def live_spend_cents(ads) -> int:
    """Gasto real de todas las campañas, con IVA, leído de Ads en el momento."""
    return round(sum(c["cost_cents"] for c in ads.cycles()) * VAT)


def sync_spend(ads):
    if DRY:
        return
    with seo_db() as conn:
        for day, cents in ads.daily_cost().items():
            conn.execute('INSERT INTO seo_agent."GrowthAdSpend" (day, "costCents", "updatedAt") VALUES (%s, %s, now()) '
                         'ON CONFLICT (day) DO UPDATE SET "costCents" = EXCLUDED."costCents", "updatedAt" = now()', (day, cents))


def hourly(ads, state, policy, today):
    """Guarda. Devuelve (gasto, motivo de bloqueo o None)."""
    try:
        spent, _, loss = money(ads, state)
    except Exception as e:  # sin dato de gasto fiable no se sigue gastando
        spent, why = None, f"no puedo comprobar el gasto ({type(e).__name__})"
    else:
        why = decide.guard(policy, loss, today, os.path.exists(KILL))
    if why:
        n = ads.pause_all()
        if n:
            telegram(f"⛔ <b>Growth · Ads</b>\nHe pausado {n} campaña(s): {why}.", state, "guard")
    return spent, why


def daily(ads, state, policy, today, blocked):
    sync_spend(ads)
    summary = upload_sales(state, today)

    cycles = ads.cycles()
    current = cycles[-1] if cycles else None
    if current:
        terms = [(t, clicks) for t, clicks, _ in ads.search_terms(current["rn"])]
        new_neg = decide.negatives_to_add(terms, ads.negatives(current["rn"]))
        ads.add_negatives(current["rn"], new_neg)
        if new_neg:
            state["learned_negatives"] = sorted(set(state.get("learned_negatives", [])) | set(new_neg))
            telegram("🧹 <b>Growth · Ads</b>\nExcluidas búsquedas ajenas: " + ", ".join(new_neg[:10]), state, "neg-" + today.isoformat())

    # Siguiente ciclo: nunca con la guarda activa ni con un ciclo a medio crear.
    if blocked or current is None:
        return  # el ciclo 1 lo activó el fundador; sin campañas no se inventa nada
    if current["status"] != "ENABLED" and today <= current["end"]:
        return  # pausado a mano o por la guarda: no se abre otro encima
    intent = state.get("creating")
    if intent:
        if any(c["n"] == intent["n"] for c in cycles):
            state.pop("creating")
            return
        if date.fromisoformat(intent["at"]) >= today - timedelta(days=1):
            telegram(f"⚠️ <b>Growth · Ads</b>\nNo sé si se creó el ciclo {intent['n']}; espero a confirmarlo antes de reintentar.",
                     state, f"intent-{intent['n']}")
            return
        state.pop("creating")
    share = decide.relevant_share(ads.search_terms(current["rn"], since=current["start"].isoformat()))
    regs_cur, paid_cur = ad_outcomes(current["start"], current["end"] + timedelta(days=1))
    clicks_cur = cycle_clicks(ads, current)
    roi = cycle_roi(current, regs_cur, paid_cur)
    ok_at = state.get("measurement_ok_at")
    measurement_ok = bool(ok_at) and date.fromisoformat(ok_at) >= today - timedelta(days=1) and not summary.get("rejected")
    prev = decide.CycleResult(number=current["n"], budget_cents=current["budget_cents"], end=current["end"],
                              spent_cents=current["cost_cents"], relevant_share=share,
                              measurement_ok=measurement_ok, ad_purchases=paid_cur, clicks=clicks_cur, roi=roi)
    _, _, loss = money(ads, state)  # releído tras sincronizar
    nc, why = decide.next_cycle(prev, policy, decide.stake(policy.cap_cents, loss, liquid_cents()), today)
    if nc is None:
        if today > current["end"]:
            telegram(f"⏸️ <b>Growth · Ads</b>\nNo abro el ciclo {current['n'] + 1}: {why}.", state, f"nocycle-{why}")
        return
    if any(c["n"] >= nc.number for c in cycles):
        return
    state["creating"] = {"n": nc.number, "at": today.isoformat()}
    save_state(state)
    ads.create_cycle(nc, state.get("learned_negatives", []))
    state.pop("creating", None)
    telegram(f"▶️ <b>Growth · Ads</b>\nAbierto el {cycle_name(nc.number)}: {nc.budget_cents / 100:.2f} € (+IVA) del "
             f"{nc.start.isoformat()} al {nc.end.isoformat()}. Ciclo anterior: {current['cost_cents'] / 100:.2f} € gastados, "
             f"{share:.0%} en búsquedas pertinentes.", state, f"cycle-{nc.number}")


def _fmt_roi(roi):
    return "sin gasto aún" if roi is None else f"{roi:.0%} de lo gastado (100 % = se paga solo)"


def weekly(ads, state, policy, today):
    spent, revenue, loss = money(ads, state)
    liquid = liquid_cents()
    cycles = ads.cycles()
    if not cycles:
        return
    since = cycles[0]["start"]
    regs, paid = ad_outcomes(since)
    clicks = sum(r.metrics.clicks for r in ads.q("SELECT metrics.clicks FROM customer WHERE segments.date DURING LAST_7_DAYS"))
    cac = f"{spent / 100 / paid:.2f} €" if paid else "sin bodas de pago aún"
    cur = cycles[-1]
    telegram(
        "📊 <b>Growth · Ads (semana)</b>\n"
        f"Ciclo {cur['n']} ({cur['status'].lower()}), {cur['start']} → {cur['end']}\n"
        f"Clics 7 días: {clicks}\n"
        f"Gasto con IVA: {spent / 100:.2f} € · cobrado por Ads (neto): {revenue / 100:.2f} €\n"
        f"Pérdida neta: {loss / 100:.2f} € de {policy.cap_cents / 100:.2f} € de tope\n"
        f"Caja libre: {liquid / 100:.2f} €\n"
        f"Desde Ads: {regs} registro(s), {paid} boda(s) de pago · CAC: {cac}\n"
        f"Rendimiento esperado del ciclo: {_fmt_roi(cycle_roi(cur, *ad_outcomes(cur['start'])))}\n"
        f"Puede jugar en el próximo ciclo: {decide.stake(policy.cap_cents, loss, liquid) / 100:.2f} € con IVA",
        state, "weekly-" + today.isoformat())


def main():
    import fcntl
    lock = open(STATE_PATH + ".lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)  # una ejecución cada vez
    except BlockingIOError:
        print("otra ejecución en marcha; salgo")
        return
    now = datetime.now(MADRID)
    today = now.date()
    status = "success"
    try:
        state = load_state()
    except Exception:
        os.replace(STATE_PATH, STATE_PATH + f".corrupto-{now:%Y%m%d%H%M%S}")
        state = {}
        telegram("⚠️ <b>Growth · Ads</b>\nEl estado local estaba corrupto; lo he apartado y sigo con uno nuevo.", state, "state")
    ads = None
    try:
        ads = Ads()
        policy = read_policy(state)
        spent, blocked = hourly(ads, state, policy, today)
        if (state.get("last_daily") != today.isoformat() and now.hour >= 9) or DRY:
            daily(ads, state, policy, today, blocked)
            if today.weekday() == 0 or DRY:
                weekly(ads, state, policy, today)
            msg = decide.policy_reminder(policy, today)
            if msg:
                telegram("🖊️ <b>Growth · Ads</b>\n" + msg, state, "policy")
            state["last_daily"] = today.isoformat()
    except Exception as e:
        status = "failure"
        traceback.print_exc()
        # Con el interruptor puesto, la pausa no depende de nada más.
        if ads is not None and os.path.exists(KILL):
            try:
                ads.pause_all()
            except Exception:
                traceback.print_exc()
        key = "err-" + hashlib.sha1(str(e)[:120].encode()).hexdigest()[:8]
        telegram(f"⚠️ <b>Growth · Ads</b>\n{type(e).__name__}: {str(e)[:300]}\nLog: ~/Library/Logs/miwebdeboda-growth-ads.log", state, key)
    finally:
        save_state(state)
        try:
            heartbeat(status)
        except Exception:
            traceback.print_exc()
    print(datetime.now(timezone.utc).isoformat(), "fin", status)


if __name__ == "__main__":
    main()
