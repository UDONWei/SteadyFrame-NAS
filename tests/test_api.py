import importlib
import pytest
import time
import threading
from fastapi.testclient import TestClient

@pytest.fixture
def client(tmp_path,monkeypatch):
    media=tmp_path/'media';media.mkdir();(media/'a.mp4').write_bytes(b'bad')
    monkeypatch.setenv('MEDIA_ROOT',str(media));monkeypatch.setenv('DATA_ROOT',str(tmp_path/'data'))
    from app import server
    importlib.reload(server)
    return TestClient(server.app)

def test_paths_and_options(client):
    assert client.get('/api/health').status_code==200
    assert client.get('/api/files').json()[0]['name']=='a.mp4'
    assert client.get('/api/files',params={'path':'..'}).status_code==400
    assert client.post('/api/prepare',json={'path':'../../secret'}).status_code==400
    assert client.post('/api/jobs/missing/render',json={'mode':'subject'}).status_code==422
    assert client.post('/api/jobs/missing/render',json={'start':2,'end':1}).status_code==422
    assert client.post('/api/jobs/missing/render',json={'mode':'subject','roi':[0,0,.5,.5],'start':1,'reference_time':0}).status_code==422
    assert client.post('/api/jobs/missing/render',json={'format':'webm','codec':'h264'}).status_code==422
    assert client.post('/api/jobs/missing/render',json={'mode':'subject','roi':[.9,.9,.5,.5]}).status_code==422


def test_tracking_preview_on_trimmed_clip_and_cache(client, monkeypatch):
    import cv2
    import numpy as np
    from app import engine, server
    from test_preview import wait_job
    path = server.MEDIA / 'motion.avi'
    rng = np.random.default_rng(48)
    background = rng.integers(25, 150, (180, 320, 3), dtype=np.uint8)
    patch = rng.integers(60, 245, (60, 60, 3), dtype=np.uint8)
    writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*'MJPG'), 12, (320, 180))
    for i in range(36):
        frame = background.copy()
        frame[60:120, 80+i*2:140+i*2] = patch
        writer.write(frame)
    writer.release()
    job = client.post('/api/prepare', json={'path':path.name}).json()
    wait_job(client, job['id'], 'ready')
    url = f"/api/jobs/{job['id']}/tracking"
    options = dict(mode='subject', roi=[116/320, 60/180, 60/320, 60/180], zoom=1.7,
                   start=.5, end=2.5, reference_time=1.5, smoothing=12)

    def get_track(settings):
        response = client.post(url, json=settings)
        for _ in range(200):
            assert response.status_code == 200, response.text
            result = response.json()
            assert result['state'] != 'failed', result
            if result['state'] == 'ready':
                return result
            time.sleep(.04)
            response = client.get(url, params={'token':result['token']})
        pytest.fail('tracking timed out')

    data = get_track(options)
    frames = np.asarray(data['frames'])
    assert frames.shape == (24, 12)
    assert data['first'] == 0 and data['start'] == .5 and data['fps'] == 12
    assert frames[12, :4] == pytest.approx(options['roi'], abs=.005)
    assert frames[-1, 0] - frames[0, 0] > .09
    assert frames[-1, 4] - frames[0, 4] > .08
    assert frames[:, 4:].min() >= 0 and frames[:, 4:].max() <= 1
    assert not server.results(server.getjob(job['id']))
    with monkeypatch.context() as patcher:
        patcher.setattr(engine, 'tracking_preview', lambda *a: pytest.fail('cached trajectory recomputed'))
        assert client.post(url, json={**options, 'color':{'brightness':20}}).json() == data
    repair = {'frame':20, 'roi':[.36, .3, .23, .4]}
    assert client.post(url, json={**options, 'repair':{**repair,'frame':30}}).status_code == 400
    with monkeypatch.context() as patcher:
        starts = []
        original_reader = engine.SourceFrames

        def record_reader(*args):
            starts.append(args[4])
            return original_reader(*args)

        patcher.setattr(engine, 'SourceFrames', record_reader)
        fixed = get_track({**options, 'repair':repair})
        assert starts == pytest.approx([20/12])
    assert fixed['frames'][:14] == data['frames'][:14]
    assert fixed['frames'][14][:4] == pytest.approx(repair['roi'], abs=.006)
    assert len(fixed['frames']) == len(data['frames'])
    later = {'frame':26, 'roi':[.39, .31, .22, .38]}
    twice = get_track({**options,'corrections':[repair],'repair':later})
    assert twice['frames'][:20] == fixed['frames'][:20]
    assert twice['corrections'] == [repair,later]
    saved = next(j for j in client.get('/api/jobs').json() if j['id'] == job['id'])
    assert saved['tracking_edit']['corrections'] == [repair, later]
    with monkeypatch.context() as patcher:
        patcher.setattr(engine, 'analyze_motion', lambda *a, **k: pytest.fail('export retracked a reviewed clip'))
        request = {**options,'corrections':twice['corrections']}
        assert client.post(f"/api/jobs/{job['id']}/render",json=request).status_code == 200
        done = wait_job(client, job['id'], 'done')
        assert engine.inspect(server.export_file(done['results'][0]))['frames'] == 24
    reliable = engine.subject_step
    monkeypatch.setattr(engine, 'subject_step', lambda *a: None)
    broken = get_track({**options, 'zoom':1.9})
    assert broken['lost'] == [7, 17]
    assert broken['weak'] == [8, 9, 10, 11, 13, 14, 15, 16]
    assert broken['first'] == 8 and len(broken['frames']) == 9
    monkeypatch.setattr(engine, 'subject_step', reliable)
    resumed = get_track({**options,'zoom':1.9,'repair':later})
    assert resumed['frames'][8:17] == broken['frames']
    assert resumed['lost'] == [7]
    assert all(row is not None for row in resumed['frames'][17:])
    assert resumed['weak'] == broken['weak']
    path.touch()
    assert client.post(url, json=options).status_code == 409

def test_job_lifecycle(client,monkeypatch):
    import cv2
    import numpy as np
    from app import server
    path=server.MEDIA/'demo.avi'
    rng=np.random.default_rng(9)
    frame=rng.integers(0,255,(120,160,3),dtype=np.uint8)
    writer=cv2.VideoWriter(str(path),cv2.VideoWriter_fourcc(*'MJPG'),12,(160,120))
    for i in range(12): writer.write(frame)
    writer.release()
    job=client.post('/api/prepare',json={'path':'demo.avi'}).json()
    def wait_for(state):
        for _ in range(300):
            current=next(j for j in client.get('/api/jobs').json() if j['id']==job['id'])
            if current['state']==state:return current
            assert current['state']!='failed',current
            time.sleep(.05)
        pytest.fail('job timed out')
    wait_for('ready')
    check=f"/api/jobs/{job['id']}/subject-check"
    assert client.post(check,json={'roi':[.9,.9,.5,.5]}).status_code==422
    assert client.post(check,json={'roi':[.2,.2,.01,.01]}).status_code==400
    assert client.post(check,json={'roi':[.2,.2,.5,.5],'reference_time':99}).status_code==400
    checked=client.post(check,json={'roi':[.2,.2,.5,.5],'reference_time':.5})
    assert checked.status_code==200 and checked.json()['valid']
    saved=next(j for j in client.get('/api/jobs').json() if j['id']==job['id'])
    assert saved['subject_selection']=={'roi':[.2,.2,.5,.5],'reference_time':.5}
    frame=client.get(f"/api/jobs/{job['id']}/frame?time=0.5")
    assert frame.status_code==200 and frame.headers['X-Preview-Cache']=='MISS'
    import subprocess
    with monkeypatch.context() as patch:
        patch.setattr(subprocess,'run',lambda *a,**k:pytest.fail('cache hit must not invoke FFmpeg'))
        cached=client.get(f"/api/jobs/{job['id']}/frame?time=0.5")
        assert cached.content==frame.content and cached.headers['X-Preview-Cache']=='HIT'
    with monkeypatch.context() as patch:
        patch.setattr(server.engine,'normalize',lambda *a,**k:pytest.fail('must reuse preview'))
        again=client.post('/api/prepare',json={'path':'demo.avi'}).json()
        assert again['id']==job['id'] and again['cache_hit']
    assert client.post(f"/api/jobs/{job['id']}/render",json={'export_directory':'../outside'}).status_code==400
    assert client.get(f"/api/jobs/{job['id']}/frame?time=999").status_code==400
    assert client.get(f"/api/jobs/{job['id']}/first.jpg").status_code==200
    assert client.post(f"/api/jobs/{job['id']}/render",json={'mode':'translation'}).status_code==200
    assert client.post(f"/api/jobs/{job['id']}/render",json={}).status_code==409
    done=wait_for('done')
    result=client.get(f"/api/jobs/{job['id']}/{done['result']}")
    assert result.status_code==200 and len(result.content)>1000
    first=result.content; first_name=done['result']
    exported=server.export_file(done['results'][0]);assert exported.is_file()
    assert not (server.DATA/job['id']/first_name).exists()
    assert client.post(f"/api/jobs/{job['id']}/render",json={'mode':'translation','zoom':1.2,'export_directory':'custom/subfolder'}).status_code==200
    assert client.post(f"/api/jobs/{job['id']}/delete",json={'confirmed':True}).status_code==409
    done=wait_for('done')
    assert len(done['results'])==2 and done['result']!=first_name
    second=server.export_file(done['results'][1]); assert second.parent==server.OUTPUT/'custom/subfolder'
    assert client.post('/api/prepare',json={'path':'demo.avi'}).json()['id']==job['id']
    assert client.get(f"/api/jobs/{job['id']}/{first_name}").content==first
    status=next(f for f in client.get('/api/files').json() if f['name']=='demo.avi')
    assert status['outputs']==2 and status['preview']
    endpoint=f"/api/jobs/{job['id']}/delete-output"
    assert client.post(endpoint,json={'file':first_name}).status_code==400
    assert client.post(endpoint,json={'file':'../first.jpg','confirmed':True}).status_code==404
    assert client.post(endpoint,json={'file':first_name,'confirmed':True}).status_code==200
    assert not exported.exists() and second.is_file()
    remaining=next(j for j in client.get('/api/jobs').json() if j['id']==job['id'])
    assert len(remaining['results'])==1
    assert (server.DATA/job['id']/'preview.mp4').is_file()
    assert client.get(f"/api/jobs/{job['id']}/{first_name}").status_code==404
    assert client.post(endpoint,json={'file':done['result'],'confirmed':True}).status_code==200
    empty=next(j for j in client.get('/api/jobs').json() if j['id']==job['id'])
    assert empty['results']==[] and empty['state']=='ready'
    assert (server.DATA/job['id']/'preview.mp4').is_file()
    assert client.post(f"/api/jobs/{job['id']}/delete",json={}).status_code==400
    assert client.post(f"/api/jobs/{job['id']}/delete",json={'confirmed':True}).status_code==200
    assert path.is_file() and not (server.DATA/job['id']).exists()
    assert not exported.exists() and not second.exists()
    assert client.get(f"/api/jobs/{job['id']}/{first_name}").status_code==404
    status=next(f for f in client.get('/api/files').json() if f['name']=='demo.avi')
    assert status['outputs']==0 and not status['preview']

def test_first_frame_available_before_proxy_and_export_preempts(client,monkeypatch):
    from app import server,engine
    from test_preview import wait_job
    source=server.MEDIA/'short.mp4'
    engine.run(['-y','-f','lavfi','-i','testsrc2=size=320x180:rate=12:duration=1',
                '-c:v','libx264','-threads','2',str(source)])
    started=threading.Event();stopped=threading.Event()
    def slow_preview(source,target,meta,cancelled,progress):
        started.set()
        for _ in range(200):
            if cancelled():stopped.set();raise InterruptedError('preempted')
            time.sleep(.02)
        raise RuntimeError('preview should have been interrupted')
    monkeypatch.setattr(engine,'normalize',slow_preview)
    job=client.post('/api/prepare',json={'path':'short.mp4'}).json()
    try:
        assert started.wait(5)
        j=wait_job(client,job['id'],'previewing')
        assert j['frame_ready'] and not j.get('preview_ready')
        assert client.get(f"/api/jobs/{j['id']}/first.jpg").status_code==200
        assert client.get(f"/api/jobs/{j['id']}/preview.mp4").status_code==404
        assert client.post(f"/api/jobs/{j['id']}/render",json={'mode':'translation'}).status_code==200
        assert stopped.wait(2)
        assert wait_job(client,j['id'],'done')['output']['output_width']==320
    finally:
        server.events[job['id']].set()


def test_cache_invalidation_and_restart(client,monkeypatch):
    from app import server,engine
    from test_preview import wait_job
    path=server.MEDIA/'cache.mp4'
    engine.run(['-y','-f','lavfi','-i','testsrc2=size=160x120:rate=6:duration=1',
        '-c:v','libx264','-threads','2',str(path)])
    job=client.post('/api/prepare',json={'path':path.name}).json()
    wait_job(client,job['id'],'ready')
    first=client.get(f"/api/jobs/{job['id']}/frame?time=0.5")
    server.pool.shutdown(wait=True)
    importlib.reload(server)
    again=client.post('/api/prepare',json={'path':path.name}).json()
    assert again['id']==job['id'] and again['cache_hit']
    cached=client.get(f"/api/jobs/{job['id']}/frame?time=0.5")
    assert cached.content==first.content and cached.headers['X-Preview-Cache']=='HIT'
    import os
    st=path.stat();os.utime(path,ns=(st.st_atime_ns,st.st_mtime_ns+1000000000))
    assert client.get(f"/api/jobs/{job['id']}/frame?time=0.5").status_code==409
    assert client.post(f"/api/jobs/{job['id']}/render",json={}).status_code==409
    changed=client.post('/api/prepare',json={'path':path.name}).json()
    assert changed['id']!=job['id']
    wait_job(client,changed['id'],'ready')


def test_export_host_path_and_boundaries(client,monkeypatch,tmp_path):
    from app import server
    monkeypatch.setattr(server,'OUTPUT_HOST','/nas/exports')
    assert server.export_directory('/nas/exports/trip')==server.OUTPUT/'trip'
    assert server.export_directory('trip')==server.OUTPUT/'trip'
    for invalid in ['/nas/elsewhere','../media','/nas/exports/../../private']:
        with pytest.raises(Exception):server.export_directory(invalid)
    assert client.get('/api/export-settings').json()['default']=='/nas/exports'


def test_idle_health_requests_do_not_start_workers(client,monkeypatch):
    from app import server
    monkeypatch.setattr(server.pool,'submit',lambda *a,**k:pytest.fail('idle requests must not start workers'))
    for _ in range(3):
        assert client.get('/api/health').status_code==200
        assert client.get('/api/jobs').json()==[]
        assert client.get('/api/files').status_code==200
    assert not list(server.DATA.glob('*/state.json'))


def test_successful_health_logs_are_quiet_but_errors_remain(client):
    import logging
    from app import server
    def record(path,status):
        return logging.LogRecord('uvicorn.access',20,'',0,'%s %s %s %s %s',('client','GET',path,'1.1',status),None)
    filt=server.QuietHealth()
    assert not filt.filter(record('/api/health',200))
    assert filt.filter(record('/api/health',500))
    assert filt.filter(record('/api/jobs',200))
