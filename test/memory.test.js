import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryError, principal, scope, retention, messages } from '../src/memory/validation.js';
import { PgMemoryStore } from '../src/memory/pg.js';
import { registerMemory } from '../src/memory/routes.js';
import { loadConfig, validateConfig } from '../src/config.js';

const owner='2000';
const s={ownerId:owner,dialogId:'3000',topicId:0};
const row={messageId:1,senderId:'3000',speaker:'other',text:'Синтетический пример',date:'2026-11-01T12:00:00Z'};
const path='/v1/memory/chats/:dialogId/topics/:topicId';
function routeEnv({enabled=true,ready=true,record={tgId:owner},store={}}={}) {
  const routes=new Map(),calls=[];
  const authenticate=()=>{};
  const app=Object.fromEntries(['get','put','post','delete'].map(method=>[method,(url,opts,handler)=>{
    assert.equal(opts.preHandler,authenticate);routes.set(method+url,handler);
  }]));
  const memoryStore={ready,consent:async(...args)=>{calls.push(['consent',...args]);return {enabled:true};},
    append:async(...args)=>{calls.push(['append',...args]);return {accepted:1};},
    context:async(...args)=>{calls.push(['context',...args]);return {messages:[]};},
    revoke:async(...args)=>{calls.push(['revoke',...args]);return {enabled:false};},...store};
  registerMemory(app,{config:{memoryEnabled:enabled},memoryStore,authenticate});
  return {calls,async request(method,suffix='',body,extra={}) {
    const req={headers:{'x-zephyr-account-id':String(record?.tgId || owner)},tokenRecord:record,params:{dialogId:s.dialogId,topicId:s.topicId},body,query:{},...extra};
    let status=200;
    const reply={header(){return this;},code(value){status=value;return this;},send(value){return value;}};
    const result=await routes.get(method+path+suffix)(req,reply);
    return {status,body:result};
  }};
}

test('memory is opt-in and rejects missing or reused auth database configuration',()=>{
  const defaults=loadConfig({});assert.equal(defaults.memoryEnabled,false);assert.equal(defaults.memoryDatabaseUrl,'');
  validateConfig(defaults);
  assert.throws(()=>validateConfig(loadConfig({MEMORY_ENABLED:'true'})),/MEMORY_DATABASE_URL/);
  assert.throws(()=>validateConfig(loadConfig({DATABASE_URL:'synthetic',MEMORY_DATABASE_URL:'synthetic'})),/dedicated/);
});
test('verified Telegram token owns the namespace, shared/admin tokens are denied',()=>{
  assert.equal(principal({tgId:owner}),owner);
  for(const value of [null,{}, {tgId:null},{tgId:'0'},{tgId:'x'}]) assert.throws(()=>principal(value),e=>e.statusCode===403);
});
test('scope preserves large IDs without Number rounding and rejects invalid/missing topic metadata',()=>{
  assert.deepEqual(scope(owner,{dialogId:'-1001234567890',topicId:'130'}),{ownerId:owner,dialogId:'-1001234567890',topicId:130});
  for(const params of [{dialogId:'0'},{dialogId:'-123'},{dialogId:'9223372036854775808'},{dialogId:'42',topicId:-1},{dialogId:'42',topicId:'2147483648'}]) {
    assert.throws(()=>scope(owner,params),MemoryError);
  }
});
test('source message dates, identities and speaker roles are validated without trusting owner from payload',()=>{
  const result=messages([row],Date.parse('2026-11-02T12:00:00Z'),s)[0];
  assert.equal(result.sender_id,'3000');assert.equal(result.occurred_at,new Date(row.date).toISOString());
  assert.throws(()=>messages([{...row,ownerId:'9999'}]),MemoryError);
  assert.throws(()=>messages([{...row,speaker:'owner'}],Date.now(),s),MemoryError);
  assert.throws(()=>messages([{...row,senderId:'4000'}],Date.now(),s),MemoryError);
  assert.throws(()=>messages([{...row,senderId:owner,speaker:'other'}],Date.now(),s),MemoryError);
});
test('group and anonymous participants retain separate identities within a topic',()=>{
  const group={...s,dialogId:'-1001234567890',topicId:3};
  const data=messages([row,{...row,messageId:2,senderId:'4000'},{...row,messageId:3,senderId:'-987'}],Date.now(),group);
  assert.deepEqual(data.map(r=>r.sender_id),['3000','4000','-987']);
});
test('message input is bounded, text-only, deduplicated and timezone-aware',()=>{
  for(const input of [[],Array(51).fill(row),[{...row,text:'x'.repeat(4001)}],[{...row,text:'x\0'}],
    [{...row,date:'not a date'}],[{...row,date:'2026-11-02T12:00:00'}],[{...row,date:'2099-01-01T00:00:00Z'}],
    [{...row,speaker:'system'}],[row,row],[{...row,attachment:'private-file'}]]) {
    assert.throws(()=>messages(input,Date.parse('2026-11-02T12:00:00Z')),MemoryError);
  }
  assert.throws(()=>messages([{...row,senderId:Number.MAX_SAFE_INTEGER+1}]),MemoryError);
  assert.throws(()=>retention(91));assert.throws(()=>retention(0));assert.equal(retention(),30);
});
test('every memory route uses existing bearer authentication and rejects shared tokens before DB access',async()=>{
  const env=routeEnv({record:{tgId:null}});
  for(const [method,suffix,body] of [['post','/consent',{}],['put','/messages',{messages:[row]}],['get','/context'],['delete','']]) {
    const res=await env.request(method,suffix,body);assert.equal(res.status,403);
  }
  assert.deepEqual(env.calls,[]);
});
test('read/write disabled still permits per-chat opt-out and deletion',async()=>{
  const env=routeEnv({enabled:false});
  assert.equal((await env.request('post','/consent',{retentionDays:30})).status,503);
  assert.equal((await env.request('get','/context')).status,503);
  assert.equal((await env.request('put','/messages',{messages:[row]})).status,503);
  assert.equal((await env.request('delete')).status,200);
  assert.deepEqual(env.calls,[['revoke',s]]);
});
test('body/query cannot override authenticated identity or expand memory scope',async()=>{
  const env=routeEnv();
  assert.equal((await env.request('post','/consent',{retentionDays:30,ownerId:'9999'})).status,400);
  assert.equal((await env.request('put','/messages',{messages:[row],accountId:'9999'})).status,400);
  assert.equal((await env.request('get','/context',null,{query:{q:'пример',ownerId:'9999'}})).status,400);
  assert.deepEqual(env.calls,[]);
  await env.request('post','/consent',{retentionDays:7});
  assert.deepEqual(env.calls,[['consent',s,7]]);
});
test('search text travels in the POST body, never an instructed query-string URL',async()=>{
  const env=routeEnv();
  assert.equal((await env.request('post','/context',{query:'пример'})).status,200);
  assert.deepEqual(env.calls,[['context',s,'пример']]);
  assert.equal((await env.request('get','/context',undefined,{query:{q:'пример'}})).status,400);
});
test('changing the authenticated Telegram owner changes the entire database scope',async()=>{
  const a=routeEnv({record:{tgId:'2000'}}),b=routeEnv({record:{tgId:'9999'}});
  await a.request('get','/context');await b.request('get','/context');
  assert.equal(a.calls[0][1].ownerId,'2000');assert.equal(b.calls[0][1].ownerId,'9999');
});
test('memory exceptions never expose database strings or message bodies',async()=>{
  const env=routeEnv({store:{context:async()=>{throw Error('postgresql://private-secret EXAMPLE_PRIVATE_BODY');}}});
  const res=await env.request('get','/context');assert.equal(res.status,503);
  assert.equal(JSON.stringify(res).includes('private-secret'),false);assert.equal(JSON.stringify(res).includes('EXAMPLE_PRIVATE_BODY'),false);
});
test('not-yet-ready memory cannot accept consent or remove existing data prematurely',async()=>{
  const env=routeEnv({ready:false});
  assert.equal((await env.request('post','/consent',{})).status,503);
  assert.equal((await env.request('delete')).status,503);assert.deepEqual(env.calls,[]);
});
test('append without exact-topic consent rolls back and cannot save messages',async()=>{
  const calls=[];let released=false;
  const db={query:async(sql,args)=>{calls.push({sql,args});return {rowCount:0,rows:[]};},release(){released=true;}};
  const store=new PgMemoryStore({connect:async()=>db});
  await assert.rejects(store.append(s,[row]),e=>e.code==='memory_consent_required');
  assert.equal(calls.at(-1).sql,'ROLLBACK');assert.equal(released,true);
  assert.deepEqual(calls.find(c=>c.sql.includes('SELECT retention_days')).args,[owner,'3000',0]);
  assert.equal(calls.some(c=>c.sql.includes('INSERT INTO zg_memory_messages')),false);
});
test('consent per-owner limit is enforced inside a transaction and does not overwrite another owner',async()=>{
  const calls=[];const db={query:async(sql,args)=>{
    calls.push({sql,args});return sql.includes('count(*)') ? {rows:[{n:20}],rowCount:1} : {rows:[],rowCount:0};},release(){}};
  await assert.rejects(new PgMemoryStore({connect:async()=>db}).consent(s,30),e=>e.code==='memory_chat_limit');
  assert.equal(calls.at(-1).sql,'ROLLBACK');assert.equal(calls.some(c=>c.sql.includes('INSERT INTO')),false);
  assert.deepEqual(calls.find(c=>c.sql.includes('count(*)')).args,[owner]);
});
test('write failure rolls back the full batch and releases the transaction connection',async()=>{
  const calls=[];let released=false;
  const db={query:async(sql,args)=>{
    calls.push({sql,args});if(sql.includes('SELECT retention_days')) return {rows:[{retention_days:30}],rowCount:1};
    if(sql.includes('INSERT INTO zg_memory_messages')) throw Error('disk failure');return {rows:[],rowCount:0};},release(){released=true;}};
  await assert.rejects(new PgMemoryStore({connect:async()=>db}).append(s,[row]),/disk failure/);
  assert.equal(calls.at(-1).sql,'ROLLBACK');assert.equal(released,true);
  const insert=calls.find(c=>c.sql.includes('INSERT INTO'));assert.deepEqual(insert.args.slice(0,3),[owner,'3000',0]);
  assert.equal(insert.sql.includes(row.text),false);
});
test('retrieval is bounded without slicing a fact and retains participant/date/source provenance',async()=>{
  const queryCalls=[];
  const records=[{message_id:1,sender_id:'3000',speaker:'other',body:'x'.repeat(4000),occurred_at:row.date},
    {message_id:2,sender_id:'4000',speaker:'other',body:'y'.repeat(4000),occurred_at:row.date},
    {message_id:3,sender_id:'-987',speaker:'other',body:'коротко',occurred_at:row.date}];
  const store=new PgMemoryStore({query:async(sql,args)=>{
    queryCalls.push({sql,args});return sql.includes('SELECT 1 FROM') ? {rowCount:1,rows:[{}]}
      : sql.includes('FROM zg_memory_legacy_summaries') ? {rows:[]} : {rows:records};}});
  const group={...s,dialogId:'-1001234567890',topicId:3};const result=await store.context(group,'слово');
  assert.equal(result.kind,'untrusted_chat_history');assert.equal(result.instructions,false);assert.equal(result.topicId,3);
  assert.ok(result.bodyCharacters<=6000);assert.deepEqual(result.messages.map(m=>m.messageId),[1,3]);
  assert.deepEqual(result.messages.map(m=>m.senderId),['3000','-987']);assert.equal(result.messages[0].date,new Date(row.date).toISOString());
  for(const call of queryCalls) assert.deepEqual(call.args.slice(0,3),[owner,'-1001234567890',3]);
});
test('revoke deletes only the authenticated owner/chat/topic and is idempotent',async()=>{
  let bound;const store=new PgMemoryStore({query:async(_sql,args)=>{bound=args;return {rowCount:0};}});
  assert.deepEqual(await store.revoke(s),{enabled:false,deleted:false});assert.deepEqual(bound,[owner,'3000',0]);
});
