"""Prove one real API request using Grafana's authenticated datasource proxies."""
import base64
import json
import os
from pathlib import Path
import secrets
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request


def main():
    keys = Path(os.environ['MONITOR_KEYS'])/'grafana'
    tls = ssl.create_default_context(cafile=str(keys/'ca.pem'))
    password = (keys/'admin-password').read_text().strip()
    auth = 'Basic '+base64.b64encode(('admin:'+password).encode()).decode()
    grafana = os.getenv('GRAFANA_URL', 'https://localhost:13000').rstrip('/')
    api = os.environ['API_BASE_URL'].rstrip('/')

    def query(path, **params):
        url = grafana+path+'?'+urllib.parse.urlencode(params)
        req = urllib.request.Request(url, headers={'Authorization': auth, 'Accept': 'application/json'})
        with urllib.request.urlopen(req, context=tls, timeout=5) as response:
            return json.load(response)

    def eventually(fn):
        deadline = time.monotonic()+100
        while True:
            try:
                result = fn()
                if result:
                    return result
            except urllib.error.HTTPError as exc:
                if exc.code not in (404, 429, 502, 503):
                    raise
            if time.monotonic() >= deadline:
                raise AssertionError(f'{fn.__name__} did not appear in Grafana')
            time.sleep(2)

    base = '/api/datasources/proxy/uid/'
    start = int(time.time())-2
    marker = 'PRIVACY_'+secrets.token_hex(12)
    # The real GET route ignores the optional JSON body. Express still receives and parses it.
    request = urllib.request.Request(api+'/api/v2/health?token='+marker, method='GET',
              data=json.dumps({'nested': [{'password': marker}]}).encode(), headers={'Authorization': 'Bearer '+marker,
              'Cookie': 'probe='+marker, 'X-Request-ID': marker, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=10) as response:
        health = json.load(response)
        assert (health['status'], health['brand']) == ('ok', 'AirangGo')
        request_id = response.headers['X-Request-ID']
    assert request_id and marker not in request_id
    assert query('/api/dashboards/uid/cheapestgo-api')['dashboard']['panels']

    def log_record():
        result = query(base+'loki/loki/api/v1/query_range', query='{service_name="cheapestgo-api"} | request_id="'+request_id+'"', start=str(start*10**9))
        return result['data']['result']

    logs = eventually(log_record)
    assert marker not in json.dumps(logs)
    record = logs[0]
    trace_id = record['stream'].get('trace_id')
    if not trace_id:
        # Loki returns structured metadata either in the third value or exposed by an explicit label_format stage.
        result = query(base+'loki/loki/api/v1/query_range', query='{service_name="cheapestgo-api"} | request_id="'+request_id+'" | label_format trace="{{.trace_id}}"', start=str(start*10**9))
        trace_id = result['data']['result'][0]['stream']['trace']
    assert len(trace_id) == 32

    def trace():
        return query(base+'tempo/api/traces/'+trace_id)

    span = eventually(trace)
    assert request_id in json.dumps(span) and marker not in json.dumps(span)

    client = urllib.request.Request(api+'/api/v2/client-events', method='POST',
        data=json.dumps({'surface': 'staff', 'kind': 'rejection', 'requestId': request_id}).encode(),
        headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(client, timeout=5) as response:
        assert response.status == 204

    def linked_client_event():
        return query(base+'loki/loki/api/v1/query_range', start=str(start*10**9),
            query='{service_name="cheapestgo-api"} |= "client.error" | client_request_id="'+request_id+'"')['data']['result']

    assert eventually(linked_client_event)

    metric = 'cheapestgo_health_requests_total'

    def exemplar():
        values = query(base+'prometheus/api/v1/query_exemplars', query=metric, start=start, end=time.time())['data']
        return next((e for series in values for e in series['exemplars'] if trace_id in e['labels'].values()), None)

    sample = eventually(exemplar)
    series = query(base+'prometheus/api/v1/series', **{'match[]': '{job="cheapestgo-api"}', 'start': start})
    assert series['data'] and marker not in json.dumps([sample, series])
    leaks = query(base+'loki/loki/api/v1/query_range', query='{service_name="cheapestgo-api"} |= "'+marker+'"', start=str(start*10**9))
    assert not leaks['data']['result']
    # The existing JSON parser rejects both requests before a supplier is called. The
    # parser exception retains the input locally; only a grouped, allowlisted event may leave.
    for _ in range(2):
        invalid = urllib.request.Request(api+'/api/v2/hotels/search?secret='+marker,
            data=('{"password":"'+marker+'"').encode(), headers={'Content-Type': 'application/json'})
        try:
            urllib.request.urlopen(invalid, timeout=5)
            raise AssertionError('Malformed JSON unexpectedly succeeded')
        except urllib.error.HTTPError as exc:
            assert exc.code == 500

    def grouped_error():
        result = query(base+'loki/loki/api/v1/query_range', start=str(start*10**9),
            query='{service_name="cheapestgo-api"} |= "error.group" | error_operation="/api/v2/hotels/search" | error_count="2"')
        return result['data']['result']

    # Verify the metric names and tenant labels actually stored by the OTLP receiver.
    for expression in ['cheapestgo_api_server_errors_total{brand="airanggo",environment="test"}',
                       'cheapestgo_provider_failures_total{brand="airanggo",environment="test",provider="duffel"}']:
        assert eventually(lambda: query(base+'prometheus/api/v1/query', query=expression)['data']['result'])
    grouped = eventually(grouped_error)
    assert marker not in json.dumps(grouped)
    # Format the full record, including structured metadata, for the marker check.
    all_records = query(base+'loki/loki/api/v1/query_range', query='{service_name="cheapestgo-api"}',
        start=str(start*10**9), limit=1000)
    assert marker not in json.dumps(all_records)
    print('Grafana verified the scrubbed parser exception, grouped twice')
    print(f'Grafana verified request {request_id}, trace {trace_id}, and its Prometheus exemplar')


if __name__ == '__main__':
    main()
