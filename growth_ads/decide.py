"""Reglas deterministas del agente de Google Ads (sin E/S, sin IA).

Política (docs/growth, consenso con OpenAI de 2026-12-11):
- Solo se gasta dentro de la política firmada por el fundador: tope de pérdida
  (GROWTH_LOSS_CAP_CENTS) y caducidad (GROWTH_POLICY_EXPIRES, máx. 90 días).
- Ciclo 1 <= 20 €; ciclo 2 <= 30 € solo si la medición funcionó y los términos
  de búsqueda eran pertinentes; después, como mucho +20 % por ciclo y solo si el
  último ciclo se pagó solo (auditoría de 2026-12-15).
- Con menos de 80 clics el resultado es inconcluso: no se para por rendimiento,
  solo por el tope de pérdida.
- Lo que entra compensa lo que sale: el tope es de pérdida NETA (gasto en Ads
  con IVA menos lo cobrado por bodas que llegaron de un anuncio).
- Cada ciclo invierte como mucho una fracción de la caja libre (bankroll), que
  crece con cada venta y baja con cada gasto.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta

RELEVANT_TOKENS = (
    "web", "pagina", "página", "online", "digital", "invitaci", "rsvp",
    "confirmaci", "sitio", "app", "plantilla",
)
CYCLE_DAYS = 30
CYCLE1_MAX_CENTS = 2000
CYCLE2_MAX_CENTS = 3000
SCALE_STEP = 1.2
MIN_CYCLE_CENTS = 1000  # por debajo no merece la pena abrir un ciclo
MIN_RELEVANT_SHARE = 0.7
POLICY_MAX_CAP_CENTS = 5000  # lo que firmó el fundador; más exige cambiar este código
POLICY_MAX_DAYS = 91
VAT = 1.21  # el tope y el margen van con IVA; el presupuesto de Google, sin él
BANKROLL_FRACTION = 0.2  # parte de la caja libre que se puede jugar en un ciclo
STRIPE_FEE_PCT, STRIPE_FEE_FIXED = 0.03, 25  # estimación prudente (por encima de la real)


def net_of_fees(amount_cents: int) -> int:
    return max(0, int(amount_cents * (1 - STRIPE_FEE_PCT)) - STRIPE_FEE_FIXED)


PRIOR_WEIGHT = 20  # cuánto pesa lo orgánico como punto de partida (en registros equivalentes)
STOP_ROI = 0.25    # rendimiento esperado por debajo del cual no merece seguir ni para aprender
MIN_CLICKS_TO_JUDGE = 80  # con menos, cero ventas es lo normal aunque el canal sea rentable: inconcluso, no «parar»


def expected_roi(spent_cents: int, ad_signups: int, ad_paid: int, organic_signups: int, organic_paid: int,
                 net_price_cents: int) -> float | None:
    """Ingreso esperado por euro gastado. La conversión registro→pago se estima con un
    modelo beta: parte de lo orgánico (con peso limitado) y se corrige con lo que dé Ads.
    Así se juzga a los pocos días por los registros, sin esperar a que paguen."""
    if spent_cents <= 0:
        return None
    # Prior de Jeffreys (0,5/0,5): con +1/+1 una conversión baja salía al doble de la real.
    w = min(1.0, PRIOR_WEIGHT / organic_signups) if organic_signups else 0
    a = 0.5 + organic_paid * w + ad_paid
    b = 0.5 + (organic_signups - organic_paid) * w + (ad_signups - ad_paid)
    p_pay = a / (a + b)
    expected = max(ad_paid, ad_signups * p_pay) * net_price_cents
    return expected / spent_cents


def net_loss(ad_spend_cents: int, ad_revenue_net_cents: int) -> int:
    """Pérdida neta de Ads: gasto con IVA menos lo cobrado por bodas de anuncio."""
    return max(0, ad_spend_cents - ad_revenue_net_cents)


def stake(cap_cents: int, loss_cents: int, liquid_cents: int) -> int:
    """Cuánto se puede jugar ahora (con IVA): lo que queda bajo el tope de pérdida,
    limitado por una fracción de la caja libre."""
    return max(0, min(cap_cents - loss_cents, int(max(0, liquid_cents) * BANKROLL_FRACTION)))


def is_relevant(term: str) -> bool:
    t = term.lower()
    return any(tok in t for tok in RELEVANT_TOKENS)


def negatives_to_add(terms: list[tuple[str, int]], existing: set[str]) -> list[str]:
    """Términos con clics que no son del cluster: se excluyen en concordancia exacta."""
    out = []
    for term, clicks in terms:
        key = term.strip().lower()
        if clicks > 0 and key and not is_relevant(key) and key not in existing and key not in out:
            out.append(key)
    return out


def relevant_share(terms: list[tuple[str, int, int]]) -> float | None:
    """Parte del coste que fue a términos pertinentes. None si no hubo coste."""
    total = sum(cost for _, _, cost in terms)
    if total <= 0:
        return None
    return sum(cost for term, _, cost in terms if is_relevant(term)) / total


@dataclass
class Policy:
    cap_cents: int
    expires: date | None

    def problem(self, today: date) -> str | None:
        if self.cap_cents <= 0 or self.expires is None:
            return "la política de gasto no está firmada"
        if self.cap_cents > POLICY_MAX_CAP_CENTS:
            return f"el tope firmado ({self.cap_cents / 100:.2f} €) supera el máximo autorizado"
        if self.expires > today + timedelta(days=POLICY_MAX_DAYS):
            return "la caducidad de la política supera los 90 días"
        if today > self.expires:
            return "la política de gasto ha caducado"
        return None

    def active(self, today: date) -> bool:
        return self.problem(today) is None


def guard(policy: Policy, loss_cents: int, today: date, kill_switch: bool) -> str | None:
    """Motivo para pausar todo, o None si se puede seguir. loss_cents = pérdida neta."""
    if kill_switch:
        return "interruptor de emergencia ~/.growth/OFF activado"
    if policy.problem(today):
        return policy.problem(today)
    if loss_cents >= policy.cap_cents:
        return f"la pérdida neta ({loss_cents / 100:.2f} €) llegó al tope ({policy.cap_cents / 100:.2f} €)"
    return None


@dataclass
class CycleResult:
    number: int
    budget_cents: int
    end: date
    spent_cents: int
    relevant_share: float | None
    measurement_ok: bool
    ad_purchases: int
    clicks: int = 0
    roi: float | None = None  # expected_roi del ciclo


@dataclass
class NextCycle:
    number: int
    budget_cents: int
    start: date
    end: date


def next_cycle(prev: CycleResult | None, policy: Policy, stake_cents: int, today: date) -> tuple[NextCycle | None, str]:
    """Decide si se abre un ciclo nuevo y con qué presupuesto. Devuelve (ciclo, motivo)."""
    if not policy.active(today):
        return None, "sin política vigente"
    if prev is not None and today <= prev.end:
        return None, f"el ciclo {prev.number} sigue en curso"
    number = 1 if prev is None else prev.number + 1
    if prev is None:
        ceiling = CYCLE1_MAX_CENTS
    else:
        if not prev.measurement_ok:
            return None, "la medición no está verificada"
        if prev.relevant_share is None:
            return None, "el ciclo anterior no dejó búsquedas con coste que evaluar"
        if prev.relevant_share < MIN_RELEVANT_SHARE:
            return None, f"solo el {prev.relevant_share:.0%} del gasto fue a búsquedas pertinentes"
        if prev.clicks >= MIN_CLICKS_TO_JUDGE and prev.roi is not None and prev.roi < STOP_ROI:
            return None, (f"con {prev.clicks} clics el rendimiento esperado es {prev.roi:.0%} de lo gastado; "
                          "antes de seguir hay que mejorar el paso de registro a pago")
        if number == 2:
            ceiling = CYCLE2_MAX_CENTS
        else:
            # Escalar exige que el último ciclo se pague solo (ventas reales o registros
            # que ya lo cubren); haber vendido alguna vez o que pase el tiempo no lo prueba.
            if prev.roi is None or prev.roi < 1:
                return None, "el último ciclo no se paga solo; sin eso no se escala"
            ceiling = int(max(prev.budget_cents, prev.spent_cents) * SCALE_STEP)
    budget = min(ceiling, int(stake_cents / VAT))  # Google cobra el IVA encima del presupuesto
    if budget < MIN_CYCLE_CENTS:
        return None, f"queda poco margen bajo el tope ({stake_cents / 100:.2f} €)"
    start = today + timedelta(days=1)
    end = min(start + timedelta(days=CYCLE_DAYS - 1), policy.expires)
    if (end - start).days < 7:
        return None, "la política caduca antes de poder completar un ciclo"
    return NextCycle(number, budget, start, end), "ok"


def policy_reminder(policy: Policy, today: date) -> str | None:
    """Aviso al fundador cuando la política está a punto de caducar (lo único que no puede hacer el agente)."""
    if policy.expires is None or policy.cap_cents <= 0:
        return None
    left = (policy.expires - today).days
    if left in (14, 7, 1):
        return (f"La política de gasto caduca el {policy.expires.isoformat()} (quedan {left} días). "
                "Para seguir con Ads, renueva GROWTH_POLICY_EXPIRES (máx. 90 días) en dieg092/seo-agent.")
    return None
