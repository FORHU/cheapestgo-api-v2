"""Acceptance test for the isolated monitoring/test-app.yml stack and its disposable DB."""
import json
import subprocess
import time
import os
import ssl
from pathlib import Path
import urllib.parse
import urllib.request
import uuid


def load_fixture():
    keys = Path(os.environ['MONITOR_KEYS']) / 'api'
    tls = ssl.create_default_context(cafile=str(keys/'ca.pem'))
    tls.load_cert_chain(keys/'cert.pem', keys/'key.pem')
    stamp = time.time_ns() - 10**9

    def event(index, name, **attributes):
        return {'timeUnixNano': str(stamp+index*1000), 'body': {'stringValue': name}, 'attributes': [
            {'key': key, 'value': {'stringValue': str(value)}} for key,value in attributes.items()]}

    def post(service, rows):
        resource = {'attributes': [{'key':'service.name','value':{'stringValue':service}}]}
        for offset in range(0,len(rows),200):
            payload={'resourceLogs':[{'resource':resource,'scopeLogs':[{'logRecords':rows[offset:offset+200]}]}]}
            request=urllib.request.Request('https://localhost:14318/v1/logs',data=json.dumps(payload).encode(),headers={'Content-Type':'application/json'})
            with urllib.request.urlopen(request,context=tls,timeout=5) as response:
                assert response.status==200

    post('cheapestgo-web',[event(i,'next.request', **{'http.route':'/acceptance','http.request.method':'GET','http.response.status_code':200,'duration.ms':i}) for i in range(1050)])
    post('cheapestgo-staff', [
        event(i, 'next.request', **{'http.route': '/acceptance', 'http.request.method': 'GET',
                                    'http.response.status_code': status, 'duration.ms': 10})
        for i, status in enumerate([200, 302, 404, 503])
    ])
    key='f'*24
    def supplier(i,phase,business,status,attempt):
        return event(i,'supplier.'+phase,provider='mapbox',business=business,**{'attempt.id':attempt,'http.response.status_code':status,'duration.ms':10})
    first,second=str(uuid.uuid4()),str(uuid.uuid4())
    post('cheapestgo-api', [supplier(1,'attempt','unknown',200,first),supplier(2,'result','success',200,first),
                            supplier(3,'attempt','failed',500,second),supplier(4,'result','failed',500,second),
                            event(5,'queue.retry',**{'job.outcome':'failed','delivery.key':key}),
                            event(6,'queue.retry',**{'job.outcome':'succeeded','delivery.key':key})])
    return key


def main():
    compose = ['docker', 'compose', '-f', 'monitoring/test-app.yml', 'exec', '-T']
    user, session = str(uuid.uuid4()), str(uuid.uuid4())
    subprocess.run(compose + ['db', 'psql', '-Xq', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'], check=True,
                   input=f"INSERT INTO users (id,email,role) VALUES ('{user}','reader@example.test','monitoring_reader');\n"
                         f"INSERT INTO staff_sessions(id,user_id,expires_at) VALUES ('{session}','{user}',now()+interval '5 minutes');", text=True)
    token = subprocess.check_output(compose + ['api', 'node', '-e',
        "console.log(require('jsonwebtoken').sign({sub:process.argv[1],sid:process.argv[2],role:'monitoring_reader'},process.env.JWT_SECRET,{expiresIn:'5m'}))", user, session], text=True).strip()

    def get(path, **params):
        url = 'http://127.0.0.1:14000/api/v2/admin/monitoring/' + path + '?' + urllib.parse.urlencode(params)
        with urllib.request.urlopen(urllib.request.Request(url, headers={'Authorization': 'Bearer '+token}), timeout=15) as response:
            return json.load(response)

    baseline=next((p for p in get('integrations')['rows'] if p['provider']=='mapbox'),{})
    key = load_fixture()
    cron=urllib.request.Request('http://127.0.0.1:14000/api/v2/cron/cleanup-sessions',headers={'Authorization':'Bearer local-cron-fixture','X-Job-Source':'supercronic'})
    with urllib.request.urlopen(cron,timeout=8) as response:
        assert response.status == 200
    deadline=time.monotonic()+45
    while True:
        page=get('logs',service='cheapestgo-web',search='/acceptance',sort='slowest')
        staff_requests = get('apis', service='cheapestgo-staff', endpoint='/acceptance')
        if (page['limited'] and staff_requests['total'] == 4) or time.monotonic()>deadline:
            break
        time.sleep(1)
    start=time.monotonic()
    page=get('logs',service='cheapestgo-web',search='/acceptance',sort='slowest',page=2,end=page['end'])
    assert page['limited'] and page['total']==1000 and len(page['rows'])==25 and time.monotonic()-start<8
    summary = get('overview')
    scoped = get('overview', brand='AirangGo')
    assert scoped['local']['brand'] == 'AirangGo' and scoped['traffic']['data']['failed'] >= 2, scoped
    assert all(summary[s]['available'] for s in ('traffic','alerts','host','suppliers')), summary
    assert summary['traffic']['data']['p95'] is not None and summary['traffic']['data']['failed'] >= 2, summary['traffic']
    assert summary['host']['data']['Database availability'] == 1
    window = {'service': 'cheapestgo-staff', 'range': '15m', 'end': summary['end']}
    staff = get('overview', **window)
    failures = get('apis', status='failed', **window)
    assert failures['end'] == staff['end'] == window['end']
    assert failures['total'] == staff['traffic']['data']['failed'] == 2
    assert sorted(row['status'] for row in failures['rows']) == [404, 503]
    page = get('apis', method='POST', status='failed', endpoint='/api/v2/hotels/search', category='backend', service='cheapestgo-api', end=summary['end'])
    row = page['rows'][0]
    assert row['status'] == 500 and row['category'] == 'backend' and row['requestId'] and row['traceId'], row
    trace = get('traces/'+row['traceId'])
    assert trace['retained'] and any(s['status'] == 500 for s in trace['spans']), trace
    assert any(v['requestId'] == row['requestId'] for v in get('logs', trace=row['traceId'],search='api.request',end=page['end'])['rows'])
    provider=next(p for p in get('integrations')['rows'] if p['provider']=='mapbox')
    assert [provider[k]-baseline.get(k,0) for k in ('total','successes','failures')]==[2,1,1],provider
    assert provider['p95'] is not None and provider['p95']>=0
    assert get('errors')['rows']
    jobs=get('jobs',delivery=key)
    assert [r['outcome'] for r in jobs['attempts']]==['succeeded','failed'], jobs['attempts']
    assert any(j['last'] and j['last']['last_success'] for j in jobs['jobs']) and any(j['last'] is None for j in jobs['jobs'])
    assert get('infrastructure')['series'] and len(get('jobs')['jobs']) >= 27
    print('Verified the monitoring reader, live summary, combined filters, failure trace, logs, error groups, providers, infrastructure and cron inventory')


if __name__ == '__main__':
    main()
