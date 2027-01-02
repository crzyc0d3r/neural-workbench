// Executed by the end-to-end suite against its test project.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const hash = b => createHash('sha256').update(b).digest('hex');
const bytes = async r => Buffer.from(await r.arrayBuffer());
const original = Buffer.from([0,1,2,3,127,0,5]);
const file = { name:'bytes.bin',content_base64:original.toString('base64') };

export async function testWorkspaceBlobs({httpJson,mcpToolCall,project,authHeaders,base,secured}){
  const ws = async () => {
    const {json}=await httpJson('/api/projects/'+project+'/workspaces',{method:'POST',
      body:{name:'Files '+randomUUID(),machine_name:'file-test'},expectedStatus:[200,201]});
    return (json.workspace||json).id;
  };
  const id=await ws(), other=await ws();
  const root='/api/workspaces/'+id;
  const name='receipts/é du jour.bin';
  const route=root+'/blob?path='+encodeURIComponent(name);
  const get=(path,headers={},method='GET')=>fetch(base+path,{method,headers:authHeaders(headers)});
  const put=(path,body)=>fetch(base+path,{method:'PUT',headers:authHeaders(),body});
  if(secured) {
    assert.equal((await fetch(base+route)).status,401);
    assert.equal((await fetch(base+route,{method:'PUT',body:original})).status,401);
  }
  assert.equal((await put(root+'/blob?path=../x',original)).status,400);
  const result=await put(route,original);
  assert.equal(result.status,200);
  const uploaded=await result.json();
  const first=uploaded.snapshot.id;
  assert.equal(uploaded.blob_hash,hash(original));
  const head=await get(route,{},'HEAD');
  assert.equal(head.headers.get('content-length'),String(original.length));
  assert.equal(head.headers.get('x-blob-hash'),hash(original));
  assert.equal(head.headers.get('x-content-type-options'),'nosniff');
  assert.match(head.headers.get('content-disposition'),/^attachment/);
  assert.deepEqual(await bytes(await get(route)),original);
  const part=await get(route,{Range:'bytes=1-4'});
  assert.equal(part.status,206);
  assert.equal(part.headers.get('content-range'),'bytes 1-4/7');
  assert.deepEqual(await bytes(part),original.subarray(1,5));
  assert.equal((await get(route,{Range:'bytes=9-'})).status,416);
  const metadata=(await httpJson(root+'/pull?metadata_only=true')).json.files[0];
  assert.equal(metadata.content,undefined);
  assert.equal(metadata.is_binary,true);
  assert.equal(metadata.byte_size,original.length);
  assert.equal(metadata.encoding,'base64');
  const info=(await httpJson('/api/code/file?workspace_id='+id+'&path='+encodeURIComponent(name))).json;
  assert.equal(info.content_omitted,true);
  assert.equal(info.content,'');
  const args={workspace_id:id,file_path:name};
  assert.equal((await mcpToolCall('code_get_file',args)).parsed.content_omitted,true);
  const slice=(await mcpToolCall('code_get_file',{...args,byte_limit:3,byte_offset:1})).parsed;
  assert.equal(slice.next_offset,4);
  assert.deepEqual(Buffer.from(slice.content,'base64'),original.subarray(1,4));
  const wrong=route.replace(id,other)+'&snapshot_id='+first;
  assert.equal((await get(wrong)).status,404);
  const newer=Buffer.from([255,254,251,0,8]);
  const replaced=await put(route+'&expected_snapshot_id='+first,newer);
  assert.equal(replaced.status,200);
  const second=(await replaced.json()).snapshot.id;
  assert.equal((await put(route+'&expected_snapshot_id='+first,original)).status,409);
  assert.deepEqual(await bytes(await get(route+'&snapshot_id='+first)),original);
  assert.deepEqual(await bytes(await get(route)),newer);
  const compare=(await httpJson(root+'/snapshots/'+second+'?path='+encodeURIComponent(name))).json;
  assert.equal(compare.before.byte_size,7);
  assert.equal(compare.after.byte_size,5);
  assert.equal(compare.after.content,null);
  const old=(await httpJson(root+'/pull?snapshot_id='+first)).json.files[0];
  assert.equal(old.content,file.content_base64);
  await httpJson('/api/workspaces/'+other+'/sync-from/'+id,{method:'POST',expectedStatus:200});
  assert.deepEqual(await bytes(await get(route.replace(id,other))),newer);

  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'brain-file-test-'));
  try{
    const data=Buffer.alloc(2*1024*1024+123,0x80);
    const target=path.join(dir,'incoming');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target,'large.bin'),data);
    fs.writeFileSync(path.join(target,'empty'),'');
    const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[
      fileURLToPath(new URL('../scripts/brain-sync.mjs',import.meta.url)),...args,'--workspace',id
    ],{env:{...process.env,BRAIN_URL:base,BRAIN_API_KEY:authHeaders().Authorization?.replace(/^Bearer /,'')||''},encoding:'utf8',stdio:'pipe'}));
    cli('push','--path',target,'--all');
    cli('pull','--path',path.join(dir,'out'));
    assert.equal(hash(fs.readFileSync(path.join(dir,'out/large.bin'))),hash(data));
    assert.equal(fs.statSync(path.join(dir,'out/empty')).size,0);
    cli('blob','get','--path',name,'--snapshot',first,'--out',path.join(dir,'old.bin'));
    assert.deepEqual(fs.readFileSync(path.join(dir,'old.bin')),original);
    assert.equal((await get(route)).status,404);
    const text=Buffer.alloc(2*1024*1024+100,0x61);
    assert.equal((await put(root+'/blob?path=text.txt',text)).status,200);
    const last=(await mcpToolCall('code_get_file',{workspace_id:id,file_path:'text.txt',byte_limit:16,byte_offset:text.length-2})).parsed;
    assert.equal(last.eof,true);
    assert.equal(last.next_offset,null);
    assert.equal(Buffer.from(last.content,'base64').toString(),'aa');
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
    for(const w of [id,other])await httpJson('/api/workspaces/'+w,{method:'DELETE',expectedStatus:200});
  }
  return 'Ranges, binary and oversized text, CLI, snapshots, sync, stale and cross-workspace checks';
}

export async function testMemoryAttachments({httpJson,mcpToolCall,authHeaders,base,secured}){
  const topic='file-test-'+randomUUID();
  const store=async body=>(await mcpToolCall('memory_store_turn',{source_agent:'codex',topic,...body})).parsed;
  const stored=await store({content:'File attached',attachments:[file]});
  const memory=stored.memory_ids[0], thread=stored.thread_id;
  const url='/api/threads/'+thread+'/attachments';
  const list=async path=>(await httpJson(path,{expectedStatus:200})).json.attachments;
  const [entry]=await list(url);
  assert.equal(entry.memory_id,memory);
  assert.equal(entry.blob_hash,hash(original));
  const raw='/api/attachments/'+entry.id;
  const get=path=>fetch(base+path,{headers:authHeaders()});
  assert.deepEqual(await bytes(await get(raw)),original);
  const post=(p,name)=>fetch(base+p+'?name='+encodeURIComponent(name),{method:'POST',headers:authHeaders(),body:original});
  assert.equal((await post(url,'../bad')).status,400);
  const threadFile=await (await post(url,'test.bin')).json();
  assert.equal(threadFile.memory_id,null);
  assert.equal((await (await post(url,'test.bin')).json()).id,threadFile.id);
  assert.equal((await list(url)).length,2);
  const byMemory='/api/memories/'+memory+'/attachments';
  assert.equal((await (await post(byMemory,file.name)).json()).id,entry.id);
  assert.equal((await list(byMemory)).length,1);
  const read=async args=>(await mcpToolCall('memory_recall',args)).parsed;
  const scoped=await read({attachment_scope:'thread',thread_id:thread});
  assert.equal(scoped.attachments.length,2);
  const chunk=await read({attachment_id:entry.id,byte_limit:4});
  assert.deepEqual(Buffer.from(chunk.content,'base64'),original.subarray(0,4));
  assert.equal(chunk.next_offset,4);
  const secret=await store({content:'private file',is_private:true,attachments:[file]});
  const privatePath='/api/memories/'+secret.memory_ids[0]+'/attachments';
  assert.equal((await list(privatePath)).length,0);
  const [hidden]=await list(privatePath+'?include_private=true');
  assert.equal((await get('/api/attachments/'+hidden.id)).status,404);
  assert.deepEqual(await bytes(await get('/api/attachments/'+hidden.id+'?include_private=true')),original);
  if (secured) assert.equal((await fetch(base+raw)).status,401);
  const backup=(await httpJson('/api/export?format=json',{expectedStatus:200})).json;
  assert.equal(backup.attachments.find(a=>a.id===entry.id)?.content_base64,file.content_base64);
  assert.ok(!backup.attachments.some(a=>a.id===hidden.id));
  await httpJson(raw,{method:'DELETE',expectedStatus:200});
  assert.equal((await get(raw)).status,404);
  const restored=backup.attachments.filter(a=>a.id===entry.id);
  await httpJson('/api/restore',{method:'POST',body:{format:'brain_json',memories:[],attachments:restored},expectedStatus:200});
  assert.deepEqual(await bytes(await get(raw)),original);
  await httpJson('/api/threads/'+thread,{method:'DELETE',expectedStatus:200});
  assert.equal((await get(raw)).status,404);
  await httpJson('/api/threads/'+secret.thread_id,{method:'DELETE',expectedStatus:200});
  return 'Owner scope, privacy, MCP pages, deduplication, JSON backup and cascade';
}
