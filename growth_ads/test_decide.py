"""python3 -m unittest growth_ads.test_decide (desde la raíz de seo-agent)."""
import unittest
from datetime import date

from growth_ads.decide import (CycleResult, Policy, guard, negatives_to_add, net_loss, net_of_fees,
                               next_cycle, policy_reminder, relevant_share, stake)

TODAY = date(2027, 1, 20)
POL = Policy(cap_cents=5000, expires=date(2027, 3, 14))


def prev(**kw):
    base = dict(number=1, budget_cents=2000, end=date(2027, 1, 14), spent_cents=2000,
                relevant_share=0.9, measurement_ok=True, ad_purchases=0)
    base.update(kw)
    return CycleResult(**base)


class Guard(unittest.TestCase):
    def test_pausa_por_interruptor_tope_y_caducidad(self):
        self.assertIn("OFF", guard(POL, 0, TODAY, kill_switch=True))
        self.assertIn("tope", guard(POL, 5000, TODAY, kill_switch=False))
        self.assertIn("caducado", guard(POL, 0, date(2027, 3, 15), kill_switch=False))
        self.assertIn("máximo", guard(Policy(10000, date(2027, 3, 14)), 0, TODAY, kill_switch=False))
        self.assertIn("90 días", guard(Policy(5000, date(2028, 1, 1)), 0, TODAY, kill_switch=False))
        self.assertIn("firmada", guard(Policy(0, None), 0, TODAY, kill_switch=False))
        self.assertIsNone(guard(POL, 4999, TODAY, kill_switch=False))


class Bankroll(unittest.TestCase):
    def test_las_ventas_compensan_el_gasto(self):
        self.assertEqual(net_loss(4000, 0), 4000)
        self.assertEqual(net_loss(4000, net_of_fees(4900)), 0)  # una boda de 49 € cubre 40 € de gasto
        self.assertEqual(net_of_fees(4900), 4728)

    def test_tope_por_perdida_neta(self):
        self.assertIsNone(guard(POL, net_loss(9000, 4728 * 2), TODAY, kill_switch=False))
        self.assertIn("pérdida", guard(POL, net_loss(6000, 0), TODAY, kill_switch=False))

    def test_inversion_segun_caja(self):
        self.assertEqual(stake(5000, 0, 25829), 5000)    # caja grande: manda el tope
        self.assertEqual(stake(5000, 0, 10000), 2000)    # caja pequeña: 20 % de la caja
        self.assertEqual(stake(5000, 0, 60000), 5000)
        self.assertEqual(stake(5000, 4500, 60000), 500)  # cerca del tope de pérdida
        self.assertEqual(stake(5000, 0, -100), 0)


class Terms(unittest.TestCase):
    def test_excluye_solo_lo_ajeno_con_clics(self):
        terms = [("web de boda gratis", 3), ("vestidos de novia", 2), ("fincas boda", 0), ("Vestidos de novia", 1)]
        self.assertEqual(negatives_to_add(terms, existing=set()), ["vestidos de novia"])
        self.assertEqual(negatives_to_add(terms, existing={"vestidos de novia"}), [])

    def test_cuota_pertinente(self):
        self.assertIsNone(relevant_share([]))
        self.assertAlmostEqual(relevant_share([("web boda", 1, 300), ("vestido", 1, 100)]), 0.75)


class Cycles(unittest.TestCase):
    def test_ciclo_1_con_tope_de_20(self):
        c, _ = next_cycle(None, POL, stake_cents=5000, today=TODAY, ever_ad_purchases=0)
        self.assertEqual((c.number, c.budget_cents), (1, 2000))

    def test_no_abre_mientras_dura_el_anterior(self):
        c, why = next_cycle(prev(end=date(2027, 1, 25)), POL, 3000, TODAY, 0)
        self.assertIsNone(c)
        self.assertIn("en curso", why)

    def test_ciclo_2_hasta_30_limitado_por_el_margen(self):
        c, _ = next_cycle(prev(), POL, stake_cents=3630, today=TODAY, ever_ad_purchases=0)
        self.assertEqual((c.number, c.budget_cents), (2, 3000))
        # el margen va con IVA: 25 € de margen dan 20,66 € de presupuesto
        c, _ = next_cycle(prev(), POL, stake_cents=2500, today=TODAY, ever_ad_purchases=0)
        self.assertEqual(c.budget_cents, 2066)

    def test_bloqueos_por_medicion_terminos_y_margen(self):
        self.assertIsNone(next_cycle(prev(measurement_ok=False), POL, 3000, TODAY, 0)[0])
        self.assertIsNone(next_cycle(prev(relevant_share=None), POL, 3000, TODAY, 0)[0])
        self.assertIsNone(next_cycle(prev(relevant_share=0.5), POL, 3000, TODAY, 0)[0])
        self.assertIsNone(next_cycle(prev(), POL, 500, TODAY, 0)[0])

    def test_ciclo_3_exige_pruebas_o_madurez_y_escala_20(self):
        p2 = prev(number=2, budget_cents=3000, spent_cents=3000)
        self.assertIsNone(next_cycle(p2, POL, 9999, TODAY, ever_ad_purchases=0)[0])
        c, _ = next_cycle(p2, POL, 9999, TODAY, ever_ad_purchases=1)
        self.assertEqual((c.number, c.budget_cents), (3, 3600))
        c, _ = next_cycle(p2, POL, 3000, TODAY, ever_ad_purchases=1)
        self.assertEqual(c.budget_cents, 2479)

    def test_no_abre_si_la_politica_caduca_antes(self):
        late = Policy(5000, date(2027, 1, 24))
        self.assertIsNone(next_cycle(prev(), late, 3000, TODAY, 0)[0])
        self.assertEqual(next_cycle(prev(), POL, 3000, TODAY, 0)[0].end, date(2027, 2, 19))

    def test_aviso_de_caducidad(self):
        self.assertIsNotNone(policy_reminder(POL, date(2027, 3, 7)))
        self.assertIsNone(policy_reminder(POL, date(2027, 3, 6)))


if __name__ == "__main__":
    unittest.main()
