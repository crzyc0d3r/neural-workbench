// Run against a disposable local Brain instance. Inserts synthetic memories.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';

const base = process.env.BRAIN_URL;
const allowed = base && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname)
  && process.env.BRAIN_HISTORY_FIXTURES === '1';

async function request(path, data, expected = 200, method = data ? 'POST' : 'GET') {
  const response = await fetch(base + '/api/connectors' + path, {
    method, headers: {
      'content-type': 'application/json',
      ...(process.env.BRAIN_API_KEY ? { Authorization: 'Bearer ' + process.env.BRAIN_API_KEY } : {}),
    }, body: data ? JSON.stringify(data) : undefined,
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result).slice(0, 240));
  return result;
}

test('history paging, pause, resume, dates, incremental updates and cancellation', {skip: !allowed}, async t => {
  const tag = randomUUID();
  const recordings = Array.from({length: 7}, (_, i) => ({
    recording_id: tag + '-' + i, title: 'Fixture ' + i, transcript: 'Transcript ' + i,
    recorded_at: '2026-11-0' + (i + 1) + 'T10:00:00Z',
  }));
  recordings.push({recording_id: tag + '-pending', recorded_at: '2026-11-08T12:00:00Z'});
  const c = await request('', {name: 'History ' + tag, connector_type: 'plaud',
    topic_slug: 'history-' + tag, config: { recordings, max_items: 2 }, enabled: false}, 201);
  const path = '/' + c.id;
  const command = (data, status) => request(path+'/history', data, status);
  let job;
  t.after(async () => {
    if (job) await command({action: 'cancel', id: job.id}).catch(()=>{});
    await request(path, null, 200, 'DELETE').catch(()=>{});
  });
  const start = (opts={}) => command({action:'start',mode:'full',...opts});
  async function until(predicate) {
    for (let i=0;i<165;i++) {
      const data = await request('');
      job = data.sync_jobs.find(row => row.connector_id === c.id);
      for (const field of ['watermark','cursor_data','page_receipts','source_key']) assert.ok(!(field in job));
      assert.ok(!['retrying','failed'].includes(job.status), JSON.stringify(job));
      if (predicate(job)) return job;
      await wait(250);
    }
    assert.fail(JSON.stringify(job));
  }
  const finished = () => until(j=>j.status==='completed');
  await command({action:'start',mode:'full',batch_size:201},400);
  await command({action:'start',mode:'full',since:'2026-01-03',until:'2026-01-02'},400);
  await command({action:'start',mode:'incremental',max_items:5,follow_updates:true},400);
  job=await start();
  assert.equal(job.batch_size,2);
  await command({action:'start',mode:'full'},409);
  await request(path+'/sync',{},409);
  await request(path,{name:'Busy'},409,'PATCH');
  await until(j=>j.scanned===2 && j.status==='queued');
  job=await command({action:'pause',id:job.id});
  assert.equal(job.status,'paused');
  await wait(2200);
  await until(j=>j.status==='paused' && j.scanned===2);
  await command({action:'resume',id:job.id});
  await finished();
  assert.deepEqual([job.scanned, job.created, job.skipped, job.deferred],[8,7,0,1]);
  const old=job.id;
  job=await start({batch_size:4,since:'2026-11-02',until:'2026-11-03'});
  await command({action:'cancel',id:old},409);
  await finished();
  assert.deepEqual([job.created,job.skipped,job.deferred],[0,2,0]);
  job=await start({mode:'reindex',max_items:3,batch_size:2});
  await finished();
  assert.deepEqual([job.scanned,job.updated,job.created],[3,3,0]);
  recordings[0].transcript='An updated transcript';
  await request(path,{config:{recordings}},200,'PATCH');
  job=await start({mode:'incremental',batch_size:10,follow_updates:true});
  await finished();
  assert.deepEqual([job.scanned,job.updated,job.skipped,job.created],[8,1,6,0]);
  assert.equal((await command({action:'unfollow',id:job.id})).follow_updates,false);
  await request(path,{config:{recordings:[recordings[0], recordings[0]]}},200,'PATCH');
  job=await start({batch_size:2});
  await finished();
  assert.deepEqual([job.scanned,job.processed,job.created,job.skipped],[2,2,0,2]);
  job=await start({batch_size:1});
  await command({action:'cancel',id:job.id});
  await until(j=>j.status==='cancelled');
  assert.equal((await request('')).connectors.find(row=>row.id===c.id).items_ingested,7);
});

test('Graph keeps its checkpoint through throttling and retries only the failed page', {skip: !allowed}, async t => {
  const http = await import('node:http');
  const tag = randomUUID();
  const visits = [];
  const server = http.createServer((req,res) => {
    const url = new URL(req.url, 'http://' + req.headers.host);
    const step = Number(url.searchParams.get('$skip') || 0);
    visits.push(step);
    res.setHeader('Content-Type','application/json');
    if (step===2 && visits.length === 2) {
      res.writeHead(429, {'Retry-After':'11'});
      res.end(JSON.stringify({error:'Sensitive provider response ' + tag}));
      return;
    }
    const value = [step,step+1].map(i=>({
      id:tag+'-'+i, subject:'Subject '+i, receivedDateTime:'2026-12-15T10:55:02Z',
      conversationId:tag, body:{contentType:'text',content:'Mail body '+i},
      from:{emailAddress:{address:'history@example.invalid'}},
    }));
    const n = new URL(url);
    n.pathname = "/v1.0/me/mailFolders('Inbox')/messages";
    n.searchParams.set('$skip','2');
    res.end(JSON.stringify({value,'@odata.count':4,...(step ? {} : {'@odata.nextLink':n.toString()})}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const c=await request('',{connector_type:'email_m365',name:'Graph '+tag,enabled:false,
    topic_slug:'mail-test-'+tag,config:{access_token:'fixture',folder:'Inbox',
      graph_base_url:'http://127.0.0.1:'+server.address().port}},201);
  const path='/'+c.id;
  const job=await request(path+'/history',{action:'start',mode:'full',batch_size:2});
  t.after(async()=>{
    await request(path+'/history',{action:'cancel',id:job.id}).catch(()=>{});
    await request(path,null,200,'DELETE').catch(()=>{});
  });
  let delayed=false;
  for (let i=0;i<150;i++) {
    const j=(await request('')).sync_jobs.find(row=>row.id===job.id);
    assert.ok(!JSON.stringify(j).includes(tag));
    if (j.status==='retrying') {
      delayed=true;
      assert.equal(j.scanned,2);
      assert.ok(Date.parse(j.next_retry_at)-Date.parse(j.updated_at)>=11000);
    }
    if (j.status==='completed') {
      assert.ok(delayed);
      assert.deepEqual(visits,[0,2,2]);
      assert.deepEqual([j.scanned,j.created,j.failed,j.available],[4,4,1,4]);
      return;
    }
    await wait(250);
  }
  assert.fail('Graph did not recover from a rate limit');
});

test('IMAP recovers pre-cursor history and carries new UID overflow to the next sync', {skip: !allowed}, async t => {
  const {createServer} = await import('node:net');
  const tag = randomUUID();
  let high = 7;
  const fetched = [];
  const mail = uid => [
    'From: test@example.invalid', 'To: inbox@example.invalid',
    'Date: Tue, 03 Nov 2026 12:00:00 +0000', 'Subject: Fixture ' + uid,
    'Message-ID: <' + tag + '-' + uid + '@example.invalid>', '', 'Synthetic message ' + uid, '',
  ].join('\r\n');
  const server = createServer(socket => {
    socket.write('* OK Test server\r\n');
    let input='';
    socket.on('data', data => {
      input += data.toString();
      while (input.includes('\r\n')) {
        const index = input.indexOf('\r\n');
        const command = input.slice(0,index);
        input = input.slice(index+2);
        const seq=command.split(' ')[0];
        if (command.includes(' SELECT ')) socket.write('* OK [UIDVALIDITY 483] mailbox\r\n');
        if (command.includes(' UID SEARCH ')) {
          const range = command.match(/UID SEARCH UID (\d+):(\d+|\*)/);
          const low = range ? Number(range[1]) : 1;
          const end = !range || range[2]==='*' ? high : Number(range[2]);
          const ids = Array.from({length:high}, (_,i)=>i+1).filter(n=>n>=low && n<=end);
          socket.write('* SEARCH ' + ids.join(' ') + '\r\n');
        }
        if (command.includes(' UID FETCH ')) {
          const ids=command.split(' ')[3].split(',').map(Number);
          fetched.push(...ids);
          for (const uid of ids) {
            const body=mail(uid);
            socket.write('* ' + uid + ' FETCH (UID ' + uid + ' BODY[] {' +
              Buffer.byteLength(body) + '}\r\n' + body + ')\r\n');
          }
        }
        socket.write(seq + ' OK done\r\n');
      }
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const c=await request('',{name:'Mailbox '+tag,connector_type:'email_imap',enabled:false,
    topic_slug:'imap-test-'+tag,config:{host:'127.0.0.1',port:server.address().port,tls:false,
      username:'inbox@example.invalid',password:'fixture',max_messages:3}},201);
  const path='/'+c.id;
  t.after(async()=>{await request(path,null,200,'DELETE').catch(()=>{});});
  assert.equal((await request(path+'/sync',{})).memories_created,3);
  assert.deepEqual(fetched.splice(0),[5,6,7]);
  const job=await request(path+'/history',{action:'start',mode:'full',batch_size:3});
  let j;
  for (let i=0;i<100;i++) {
    j=(await request('')).sync_jobs.find(row=>row.id===job.id);
    assert.ok(!j.failed, JSON.stringify(j));
    if (j.status==='completed') break;
    await wait(250);
  }
  assert.equal(j.status,'completed');
  assert.deepEqual([j.scanned,j.created,j.skipped],[7,4,3]);
  assert.deepEqual(fetched.splice(0),[1,2,3,4,5,6,7]);
  high=12;
  assert.equal((await request(path+'/sync',{})).memories_created,3);
  assert.equal((await request(path+'/sync',{})).memories_created,2);
  assert.deepEqual(fetched,[8,9,10,11,12]);
});
