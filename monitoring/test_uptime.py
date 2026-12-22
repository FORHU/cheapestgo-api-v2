import os
import sys
import unittest
from unittest.mock import MagicMock, patch

with patch.dict(os.environ, DEPLOY_ENV="staging"), patch.dict(sys.modules, boto3=MagicMock()):
    from uptime import probe


class UptimeTest(unittest.TestCase):
    def test_every_endpoint_must_pass_in_the_same_observation(self):
        cloudwatch = MagicMock()
        with patch.object(probe.boto3, "client", return_value=cloudwatch):
            for statuses, value in [([200, 200], 1), ([200, 503], 0), ([0, 200], 0)]:
                replies = dict(zip(probe.URLS["staging"], statuses))
                with patch.object(probe, "status", side_effect=replies.__getitem__):
                    self.assertEqual(probe.observe({}, None), replies)
                metric = cloudwatch.put_metric_data.call_args.kwargs["MetricData"][0]
                self.assertEqual(metric["Value"], value)
                self.assertEqual(metric["Dimensions"], [{"Name": "Environment", "Value": "staging"}])

    def test_down_and_recovery_email_and_initial_healthy_state(self):
        ses = MagicMock()
        ses.send_email.return_value = {"MessageId": "receipt"}
        with patch.object(probe.boto3, "client", return_value=ses), patch.dict(
            os.environ, MAIL_FROM="sender@example.org", MAIL_TO="ops@example.org", AWS_REGION="ap-southeast-1"
        ):
            for old, new in [("INSUFFICIENT_DATA", "OK"), ("OK", "ALARM"), ("ALARM", "OK")]:
                probe.notify({"alarmData": {
                    "alarmName": "test", "previousState": {"value": old},
                    "state": {"value": new, "reason": "test observation"},
                }}, None)
        subjects = [c.kwargs["Message"]["Subject"]["Data"] for c in ses.send_email.call_args_list]
        self.assertEqual(subjects, ["[DOWN] CheapestGo staging availability check failed",
                                    "[RECOVERED] CheapestGo staging availability check is healthy"])
