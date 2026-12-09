import copy
import unittest
from sdpn_server.demo import request_for, run
from sdpn_server.state import State, ConflictError
from sdpn_server.engine import ValidationError
from bench.run_benchmark import run as benchmark


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.state = State()

    def evaluate(self, scenario="public"):
        return self.state.evaluate(request_for(scenario))

    def test_public_complex_external(self):
        self.assertEqual(self.evaluate()["decision"], "ALLOW_EXT")

    def test_sensitive_never_external(self):
        self.assertEqual(self.evaluate("sensitive")["target_model"], "int-ai-model")

    def test_classified_has_no_route(self):
        d = self.evaluate("classified")
        self.assertEqual(d["decision"], "BLOCK")
        self.assertIsNone(d["target_model"])

    def test_budget_selects_local(self):
        self.assertEqual(self.evaluate("budget")["target_model"], "int-ai-model")

    def test_latency_budget_does_not_silently_relax(self):
        self.assertEqual(self.evaluate("latency")["decision"], "HOLD")

    def test_pii_mask_is_not_claimed_complete(self):
        self.assertEqual(self.evaluate("mask")["decision"], "MASK_REQUIRED")

    def test_pii_approval_is_not_bypassed(self):
        self.assertEqual(self.evaluate("approval")["decision"], "APPROVAL_REQUIRED")

    def test_high_trust_cannot_override_sensitivity(self):
        b=request_for("public");b["routing_context"]["sensitivity"]="confidential"
        self.assertEqual(self.state.evaluate(b)["target_model"],"int-ai-model")

    def test_unknown_grade_fails_validation(self):
        b=request_for("public");b["gateway_eval"]["aggregate_grade"]="X"
        with self.assertRaises(ValidationError):self.state.evaluate(b)

    def test_nonfinite_and_boolean_numbers_rejected(self):
        for value in [float('nan'),float('inf'),True,-1]:
            b=request_for("public");b["payload_bytes"]=value
            with self.assertRaises(ValidationError):self.state.evaluate(b)

    def test_missing_flow_is_not_fake_perfect_baseline(self):
        b=request_for("public");del b["flow"]
        d=self.state.evaluate(b)
        self.assertIsNone(d["scores"]["ts_flow_baseline"])
        self.assertEqual(d["target_model"], "int-ai-model")

    def test_partial_flow_keeps_known_error_signal(self):
        b = request_for("public")
        b["flow"].pop("duration")
        b["flow"].update(serror_rate=1, rerror_rate=1)
        d = self.state.evaluate(b)
        self.assertLess(d["scores"]["ts_combined"], .5)
        self.assertIn("INCOMPLETE_FLOW", d["candidates"][1]["exclusions"])
        self.assertEqual(d["target_model"], "int-ai-model")

    def test_model_start_rechecks_suspension(self):
        b = request_for("public")
        self.state.evaluate(b)
        self.state.suspended = True
        with self.assertRaises(ConflictError):
            self.state.start_model({**b, "destination": "ext-ai"})

    def test_model_start_only_once(self):
        b = request_for("sensitive")
        self.state.evaluate(b)
        self.state.start_model({**b, "destination": "int-ai"})
        with self.assertRaises(ConflictError):
            self.state.start_model({**b, "destination": "int-ai"})

    def test_any_hard_deny_remains_denied(self):
        b=request_for("sensitive");b["gateway_eval"].update(action="BLOCK",codes=["B-GRD","B-RSK"])
        self.assertEqual(self.state.evaluate(b)["decision"],"BLOCK")

    def test_grade_only_block_can_request_local_reevaluation(self):
        b=request_for("sensitive");b["gateway_eval"].update(action="BLOCK",codes=["B-GRD"])
        d=self.state.evaluate(b)
        self.assertEqual(d["target_model"],"int-ai-model")
        self.assertTrue(d["requires_gateway_reevaluation"])

    def test_high_water_mark_survives_next_turn(self):
        b=request_for("sensitive");self.state.evaluate(b)
        c=request_for("public");c.update(session_id=b["session_id"],terminal_id=b["terminal_id"])
        d=self.state.evaluate(c)
        self.assertEqual(d["effective_grade"],"S")
        self.assertNotEqual(d["target_model"],"ext-ai-model")

    def test_session_isolation_between_terminals(self):
        b=request_for("sensitive");self.state.evaluate(b)
        c=request_for("public");c["session_id"]=b["session_id"]
        self.assertEqual(self.state.evaluate(c)["effective_grade"],"O")

    def test_request_idempotence_does_not_double_count(self):
        b=request_for("quarantine");first=self.state.evaluate(b)
        count=self.state.sequence
        self.assertEqual(first,self.state.evaluate(copy.deepcopy(b)))
        self.assertEqual(count,self.state.sequence)

    def test_conflicting_request_id_rejected(self):
        b=request_for("public");self.state.evaluate(b);b["payload_bytes"]+=1
        with self.assertRaises(ConflictError):self.state.evaluate(b)

    def test_cached_external_allow_rejected_after_suspension(self):
        b=request_for("public");self.state.evaluate(b)
        self.state.suspended=True
        with self.assertRaises(ConflictError):self.state.evaluate(b)

    def test_cached_external_allow_rejected_after_grade_rise(self):
        b=request_for("public");self.state.evaluate(b)
        c=request_for("sensitive");c.update(session_id=b["session_id"],terminal_id=b["terminal_id"])
        self.state.evaluate(c)
        with self.assertRaises(ConflictError):self.state.evaluate(b)

    def test_quarantine_is_not_falsely_reported_applied(self):
        d=self.evaluate("quarantine")
        self.assertEqual(d["decision"],"QUARANTINE")
        self.assertFalse(d["quarantine_applied"])
        self.assertEqual(d["enforcement_status"],"pending_pep")

    def telemetry(self,b,**extra):
        return {"contract_version":"1.0","request_id":b["request_id"],"session_id":b["session_id"],
            "routed_destination":"ext-ai","final_action":"BLOCK","final_codes":["D-EVI"],
            "response_bytes":512,"timings_ms":{"total":20},**extra}

    def test_tamper_suspends_destination_and_falls_back(self):
        b=request_for("public");self.state.evaluate(b);self.state.telemetry(self.telemetry(b))
        self.assertTrue(self.state.suspended)
        self.assertEqual(self.evaluate()["target_model"],"int-ai-model")

    def test_two_person_resume(self):
        self.state.suspended=True
        self.state.govern("request_resume","alice")
        with self.assertRaises(ConflictError):self.state.govern("approve_resume","alice")
        self.assertTrue(self.state.suspended)
        self.state.govern("approve_resume","bob")
        self.assertFalse(self.state.suspended)

    def test_telemetry_unknown_request_rejected(self):
        with self.assertRaises(ValidationError):self.state.telemetry(self.telemetry(request_for("public")))

    def test_duplicate_telemetry_counts_once(self):
        b=request_for("public");self.state.evaluate(b);t=self.telemetry(b)
        self.state.telemetry(t);n=self.state.sequence;self.state.telemetry(t)
        self.assertEqual(n,self.state.sequence)
        t["final_codes"]=["D-DRF"]
        with self.assertRaises(ConflictError):self.state.telemetry(t)

    def test_mock_telemetry_is_labeled(self):
        b = request_for("public")
        self.state.evaluate(b)
        self.state.telemetry(self.telemetry(b, final_codes=["MOCK_GATEWAY"]))
        self.assertEqual(self.state.snapshot()["requests"][0]["telemetry"]["source"], "mock_gateway")

    def test_route_mismatch_is_reported(self):
        b=request_for("sensitive");self.state.evaluate(b)
        r=self.state.telemetry(self.telemetry(b,final_codes=["PASS"],final_action="PASS"))
        self.assertTrue(r["route_mismatch"])
        self.assertTrue(self.state.suspended)

    def test_raw_content_never_in_observations(self):
        import json
        b=request_for("public");b["prompt"]="secret-canary"
        self.state.evaluate(b);t=self.telemetry(b);t["response"]="secret-canary"
        self.state.telemetry(t)
        self.assertNotIn("secret-canary",json.dumps(self.state.snapshot()))

    def test_benchmark_is_reproducible_and_labeled(self):
        a,b=benchmark(),benchmark()
        self.assertEqual(a["rows"],b["rows"])
        self.assertEqual(a["kind"],"synthetic_policy_smoke")
        self.assertIn("answer_quality",a["not_measured"])
        self.assertEqual(a["rows"][2]["sensitive_external_requests"],0)

    def test_benchmark_extended_aggregations_and_workloads(self):
        res = benchmark(seed=42, count=120, workload="high_security", pii_policy="mask")
        self.assertEqual(len(res["rows"]), 3)
        self.assertEqual(res["rows"][2]["sensitive_external_requests"], 0)
        # H5 grade x sensitivity matrix: C and S never route externally
        matrix = {(m["grade"], m["sensitivity"]): m for m in res["grade_sensitivity_matrix"]}
        self.assertEqual(matrix[("C", "all")]["external"], 0)
        self.assertEqual(matrix[("C", "all")]["blocked"], matrix[("C", "all")]["total"])
        self.assertEqual(matrix[("S", "all")]["external"], 0)
        # H6 complexity buckets cover 5 bands
        self.assertEqual(len(res["complexity_buckets"]), 5)
        # RQ3 policy layer summary covers all 4 pii_policy modes with 0 unmasked external sends
        self.assertEqual(len(res["policy_layer_summary"]), 4)
        for item in res["policy_layer_summary"]:
            self.assertEqual(item["external_unmasked_sent"], 0)
        with self.assertRaises(ValidationError):
            benchmark(workload="unknown")

    def test_admin_suspend_and_two_person_resume(self):
        self.state.govern("suspend", "alice")
        self.assertTrue(self.state.suspended)
        with self.assertRaises(ConflictError):
            self.state.govern("suspend", "bob")
        self.state.govern("request_resume", "alice")
        self.state.govern("approve_resume", "bob")
        self.assertFalse(self.state.suspended)

    def test_custom_demo_evaluation(self):
        from sdpn_server.demo import run_custom
        d = run_custom(self.state, {"grade": "O", "sensitivity": "pii", "pii_policy": "mask", "complexity": 0.9})
        self.assertEqual(d["decision"], "MASK_REQUIRED")
        d2 = run_custom(self.state, {"grade": "S", "sensitivity": "public", "complexity": 0.95})
        self.assertEqual(d2["target_model"], "int-ai-model")


if __name__=="__main__":unittest.main()
