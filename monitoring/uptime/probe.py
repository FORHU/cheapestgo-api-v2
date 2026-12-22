"""CloudWatch receives one completed observation per minute from outside the API hosts."""
import os
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

import boto3

ENV = os.environ["DEPLOY_ENV"]
URLS = {
    "staging": ("https://dev.cheapestgo.com/api/v2/health", "https://admin-dev.cheapestgo.com/login"),
    "production": ("https://cheapestgo.com/api/v2/health", "https://airanggo.com/api/v2/health",
                   "https://staff.cheapestgo.com/login"),
}
NAMESPACE = "CheapestGo/Uptime"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def status(url):
    request = Request(url, headers={"User-Agent": "cheapestgo-uptime-probe"})
    try:
        with build_opener(NoRedirect()).open(request, timeout=6) as response:
            return response.status
    except HTTPError as error:
        error.close()
        return error.code
    except (OSError, HTTPException):
        return 0


def observe(event, context):
    urls = URLS[ENV]
    with ThreadPoolExecutor(max_workers=len(urls)) as pool:
        statuses = dict(zip(urls, pool.map(status, urls)))
    healthy = all(code == 200 for code in statuses.values())
    boto3.client("cloudwatch").put_metric_data(
        Namespace=NAMESPACE, MetricData=[{
            "MetricName": "Healthy", "Dimensions": [{"Name": "Environment", "Value": ENV}],
            "Value": int(healthy), "Unit": "Count",
        }],
    )
    print({"environment": ENV, "statuses": statuses})
    return statuses


def notify(event, context):
    alarm = event["alarmData"]
    state = alarm["state"]["value"]
    previous = alarm["previousState"]["value"]
    if state == "ALARM":
        subject = f"[DOWN] CheapestGo {ENV} availability check failed"
        detail = "Public endpoints failed their check, or the scheduled probe stopped reporting."
    elif state == "OK" and previous == "ALARM":
        subject = f"[RECOVERED] CheapestGo {ENV} availability check is healthy"
        detail = "Public endpoints are responding and the probe is reporting again."
    else:
        return
    region = os.environ["AWS_REGION"]
    alarm_name = alarm["alarmName"]
    link = f"https://{region}.console.aws.amazon.com/cloudwatch/home?region={region}#alarmsV2:alarm/{alarm_name}"
    body = f"{detail}\n\n{alarm['state']['reason']}\n\n{link}\n\nChecked URLs:\n" + "\n".join(URLS[ENV])
    response = boto3.client("ses").send_email(
        Source=os.environ["MAIL_FROM"], Destination={"ToAddresses": [os.environ["MAIL_TO"]]},
        Message={"Subject": {"Data": subject}, "Body": {"Text": {"Data": body}}},
    )
    print(f"Submitted {state} notification {response['MessageId']}")
