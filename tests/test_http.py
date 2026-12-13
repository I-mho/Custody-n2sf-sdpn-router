import json
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from sdpn_server import app
from sdpn_server.demo import request_for
from sdpn_server.state import State


class HTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.previous = app.TOKEN
        app.TOKEN = "unit-test-api-token"
        cls.server = ThreadingHTTPServer(("127.0.0.1",0),app.Handler)
        cls.server.daemon_threads = True
        cls.thread = threading.Thread(target=cls.server.serve_forever,daemon=True)
        cls.thread.start()
        cls.base = "http://127.0.0.1:"+str(cls.server.server_address[1])

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown();cls.server.server_close();cls.thread.join()
        app.TOKEN = cls.previous

    def setUp(self):
        app.LIVE, app.DEMO = State(), State()

    def call(self,path,body=None,token=None,origin=None):
        headers={}
        if body is not None:headers['Content-Type']='application/json'
        if token:headers['Authorization']='Bearer '+token
        if origin:headers['Origin']=origin
        r=Request(self.base+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
        try:
            with urlopen(r,timeout=3) as response:return response.status,json.load(response)
        except HTTPError as e:return e.code,json.load(e)

    def test_authentication_required(self):
        self.assertEqual(self.call('/v1/decide',request_for('public'))[0],401)
        self.assertEqual(self.call('/v1/snapshot?mode=gateway')[0],401)

    def test_authenticated_decision(self):
        status,data=self.call('/v1/decide',request_for('public'),app.TOKEN)
        self.assertEqual(status,200);self.assertEqual(data['decision'],'ALLOW_EXT')

    def test_simulation_does_not_suspend_live(self):
        status,_=self.call('/v1/demo',{'scenario':'tamper'})
        self.assertEqual(status,200)
        self.assertTrue(app.DEMO.suspended);self.assertFalse(app.LIVE.suspended)

    def test_cross_origin_write_rejected(self):
        status,_=self.call('/v1/demo',{'scenario':'public'},origin='https://elsewhere.invalid')
        self.assertEqual(status,401)

    def test_malformed_context_returns_400(self):
        b=request_for('public');b['routing_context']=[]
        self.assertEqual(self.call('/v1/decide',b,app.TOKEN)[0],400)

    def test_malformed_grade_returns_400(self):
        b = request_for('public')
        b['gateway_eval']['aggregate_grade'] = []
        self.assertEqual(self.call('/v1/decide', b, app.TOKEN)[0], 400)

    def test_decision_response_codes_match_routing_actions(self):
        cases = (
            ("public", "ALLOW_EXT", "S-ALW", "ext-ai-model"),
            ("sensitive", "RESTRICT_INT", "S-RST", "int-ai-model"),
            ("classified", "BLOCK", "S-BLK", None),
            ("latency", "HOLD", "S-HLD", None),
            ("mask", "MASK_REQUIRED", "S-MSK", None),
            ("approval", "APPROVAL_REQUIRED", "S-APR", None),
        )
        for scenario, decision, code, target in cases:
            with self.subTest(scenario=scenario):
                status, body = self.call("/v1/decide", request_for(scenario), app.TOKEN)
                self.assertEqual(status, 200)
                self.assertEqual((body["decision"], body["sdpn_code"], body["target_model"]),
                                 (decision, code, target))

    def test_custom_demo_malformed_grade_returns_400(self):
        self.assertEqual(self.call('/v1/demo', {'scenario': 'custom', 'grade': []})[0], 400)

    def test_admin_uses_separate_credential(self):
        self.assertEqual(self.call('/v1/admin/gov',{'operation':'request_resume'},app.TOKEN)[0],401)

    def test_sse_replays_real_request_events(self):
        b=request_for('classified');app.DEMO.evaluate(b,'simulation')
        with urlopen(self.base+'/events/stream?mode=simulation&after=0',timeout=3) as r:
            self.assertIn('text/event-stream',r.headers['Content-Type'])
            self.assertEqual(r.readline().decode().strip(),'id: 1')
            event=json.loads(r.readline().decode().removeprefix('data: '))
            self.assertEqual(event['request_id'],b['request_id'])

    def test_benchmark_endpoint_and_custom_demo(self):
        status, data = self.call('/v1/benchmark', {'workload': 'high_security', 'pii_policy': 'mask'})
        self.assertEqual(status, 200)
        self.assertEqual(len(data['rows']), 3)
        self.assertEqual(data['rows'][2]['sensitive_external_requests'], 0)
        self.assertEqual(len(data['complexity_buckets']), 5)
        self.assertEqual(len(data['policy_layer_summary']), 4)
        bad_status, _ = self.call('/v1/benchmark', {'workload': 'invalid'})
        self.assertEqual(bad_status, 400)
        c_status, c_data = self.call('/v1/demo', {'scenario': 'custom', 'grade': 'S', 'sensitivity': 'public', 'complexity': 0.9})
        self.assertEqual(c_status, 200)
        self.assertEqual(c_data['target_model'], 'int-ai-model')
        s_status, s_snap = self.call('/v1/demo/governance', {'operation': 'suspend', 'actor': 'demo-alice'})
        self.assertEqual(s_status, 200)
        self.assertTrue(s_snap['suspended'])


if __name__=='__main__':unittest.main()
