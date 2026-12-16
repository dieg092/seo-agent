"""Construcción de un ciclo de Búsqueda «web de boda» con presupuesto total nativo."""
from __future__ import annotations

from datetime import date

# (texto, concordancia, puja en céntimos). La puja sale de la estimación de
# primera página de Google (0,84-0,96 € en dic-2026); a 0,60 € no se mostraba.
# «pagina web de boda» pedía 6,85 €: fuera.
KEYWORDS = [("web de boda", "EXACT", 110), ("web de boda", "PHRASE", 100), ("crear web de boda", "PHRASE", 100),
            ("web de boda gratis", "PHRASE", 60), ("pagina web boda", "PHRASE", 100),
            ("hacer web de boda", "PHRASE", 100), ("web de bodas", "PHRASE", 100), ("web para boda", "PHRASE", 100)]
BASE_NEGATIVES = ["trabajo", "empleo", "curso", "wordpress", "plantilla word", "bodas.net", "bodas net",
                  "zankyou", "joy", "nupcio", "descargar", "imprimir", "invitaciones papel",
                  "miwebdeboda",  # la marca ya llega gratis por orgánico
                  "wix", "canva", "google sites"]
HEADLINES = ["Web de boda gratis", "miwebdeboda.com", "Cread vuestra web de boda", "Confirmaciones en un panel",
             "Sobre animado y sello de lacre", "Alergias, menús y autobuses", "Sin caducidad, pago único",
             "Publicadla gratis hoy", "Plantillas en acuarela", "En catalán y euskera", "Premium desde 49 €",
             "Confirmación de asistencia", "Plantillas de autor gratis", "Lista cerrada de invitados",
             "Descarga en PDF y Excel"]
DESCRIPTIONS = ["Cread y publicad vuestra web de boda gratis, con confirmación de asistencia incluida.",
                "Menús, alergias y plazas de autobús ordenados en vuestro panel. Descarga en PDF y Excel.",
                "Plantillas de autor en acuarela animada, con sobre que se abre y sello de lacre.",
                "Sin suscripciones. La web no caduca y Premium se paga una vez, desde 49 €."]
MAX_CPC_MICROS = 1_000_000  # puja por defecto del grupo


def url_suffix(number: int) -> str:
    """UTM en la URL del anuncio: el canal se ve en la analítica con consentimiento."""
    return f"utm_source=google&utm_medium=cpc&utm_campaign=ciclo-{number}"


def cycle_name(number: int) -> str:
    return f"Ciclo {number} · Web de boda · Búsqueda"


def build_cycle_ops(c, cid: str, number: int, budget_cents: int, start: date, end: date,
                    extra_negatives: list[str], enabled: bool) -> list:
    name = cycle_name(number)
    budget_rn = f"customers/{cid}/campaignBudgets/-1"
    campaign_rn = f"customers/{cid}/campaigns/-2"
    adgroup_rn = f"customers/{cid}/adGroups/-3"
    ops = []

    def mop(field):
        op = c.get_type("MutateOperation")
        return op, getattr(op, field).create

    op, b = mop("campaign_budget_operation")
    b.resource_name = budget_rn
    b.name = f"{name} · total"
    b.period = c.enums.BudgetPeriodEnum.CUSTOM_PERIOD
    b.total_amount_micros = budget_cents * 10_000
    b.delivery_method = c.enums.BudgetDeliveryMethodEnum.STANDARD
    b.explicitly_shared = False
    ops.append(op)

    op, cp = mop("campaign_operation")
    cp.resource_name = campaign_rn
    cp.name = name
    cp.status = c.enums.CampaignStatusEnum.ENABLED if enabled else c.enums.CampaignStatusEnum.PAUSED
    cp.advertising_channel_type = c.enums.AdvertisingChannelTypeEnum.SEARCH
    cp.campaign_budget = budget_rn
    cp.manual_cpc.enhanced_cpc_enabled = False
    cp.final_url_suffix = url_suffix(number)
    cp.network_settings.target_google_search = True
    cp.network_settings.target_search_network = False
    cp.network_settings.target_content_network = False
    cp.network_settings.target_partner_search_network = False
    cp.geo_target_type_setting.positive_geo_target_type = c.enums.PositiveGeoTargetTypeEnum.PRESENCE
    cp.contains_eu_political_advertising = c.enums.EuPoliticalAdvertisingStatusEnum.DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING
    cp.start_date_time = f"{start.isoformat()} 00:00:00"
    cp.end_date_time = f"{end.isoformat()} 23:59:59"
    ops.append(op)

    for crit in ("geo", "lang"):
        op, cc = mop("campaign_criterion_operation")
        cc.campaign = campaign_rn
        if crit == "geo":
            cc.location.geo_target_constant = "geoTargetConstants/2724"  # España
        else:
            cc.language.language_constant = "languageConstants/1003"  # español
        ops.append(op)

    for kw, mt in [(k, "PHRASE") for k in BASE_NEGATIVES] + [(k, "EXACT") for k in extra_negatives]:
        op, cc = mop("campaign_criterion_operation")
        cc.campaign = campaign_rn
        cc.negative = True
        cc.keyword.text = kw
        cc.keyword.match_type = getattr(c.enums.KeywordMatchTypeEnum, mt)
        ops.append(op)

    op, ag = mop("ad_group_operation")
    ag.resource_name = adgroup_rn
    ag.name = "Web de boda"
    ag.campaign = campaign_rn
    ag.status = c.enums.AdGroupStatusEnum.ENABLED
    ag.type_ = c.enums.AdGroupTypeEnum.SEARCH_STANDARD
    ag.cpc_bid_micros = MAX_CPC_MICROS
    ops.append(op)

    for text, mt, cents in KEYWORDS:
        op, k = mop("ad_group_criterion_operation")
        k.ad_group = adgroup_rn
        k.status = c.enums.AdGroupCriterionStatusEnum.ENABLED
        k.cpc_bid_micros = cents * 10_000
        k.keyword.text = text
        k.keyword.match_type = getattr(c.enums.KeywordMatchTypeEnum, mt)
        ops.append(op)

    for s in HEADLINES:
        assert len(s) <= 30, s
    for s in DESCRIPTIONS:
        assert len(s) <= 90, s
    op, ad = mop("ad_group_ad_operation")
    ad.ad_group = adgroup_rn
    ad.status = c.enums.AdGroupAdStatusEnum.ENABLED
    ad.ad.final_urls.append("https://miwebdeboda.com/")
    rsa = ad.ad.responsive_search_ad
    rsa.path1 = "web-de-boda"
    rsa.path2 = "gratis"
    for s in HEADLINES:
        a = c.get_type("AdTextAsset")
        a.text = s  # sin fijar: Google combina los 15 títulos
        rsa.headlines.append(a)
    for s in DESCRIPTIONS:
        a = c.get_type("AdTextAsset")
        a.text = s
        rsa.descriptions.append(a)
    ops.append(op)
    return ops
