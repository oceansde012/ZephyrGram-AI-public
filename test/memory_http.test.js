import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { hashToken } from '../src/tokens.js';
import { todayUtc } from '../src/store/shape.js';

// Fastify injection exercises real authentication without a TCP mock or any provider call.
function fixture({enabled=true,configured=true,ready=true,quota=false,rate=60,cors=false}={}) {
  const records=new Map([
    [hashToken('synthetic-owner-a'),{id:'a',tgId:'2000',rateLimitPerMin:rate,...(quota?{dailyDay:todayUtc(),dailyRequests:10,dailyLimit:10,dailyChars:100,dailyCharBudget:100}:{})}],
    [hashToken('synthetic-owner-b'),{id:'b',tgId:'3000'}],
    [hashToken('synthetic-shared'),{id:'shared',tgId:null}],
  ]);
  const calls=[],usage=[];
  const store={getTokenByHash:async hash=>records.get(hash),touchToken:async(...args)=>usage.push(['touch',...args]),addChars:async(...args)=>usage.push(['chars',...args])};
  const memoryStore={ready,
    consent:async(s,days)=>{calls.push(['consent',s,days]);return {enabled:true};},
    append:async(s,messages)=>{calls.push(['append',s,messages]);return {accepted:messages.length};},
    context:async(s,query)=>{calls.push(['context',s,query]);return {ownerId:s.ownerId,messages:[]};},
    revoke:async s=>{calls.push(['revoke',s]);return {enabled:false};}};
  const config=loadConfig({MEMORY_ENABLED:String(enabled),MEMORY_DATABASE_URL:configured?'postgresql://synthetic.example/memory':'',CORS_ORIGINS:cors?'https://client.example':''});
  return {app:buildApp({config,store,memoryStore:configured?memoryStore:null}),records,calls,usage};
}
const uri='/v1/memory/chats/-1001234567890/topics/3';
const auth=(token,owner=token==='synthetic-owner-b'?'3000':'2000')=>({authorization:`Bearer ${token}`,'x-zephyr-account-id':owner});

test('real bearer authentication rejects missing, invalid, revoked and ownerless memory tokens',async()=>{
  const env=fixture();try {
    for(const headers of [{},auth('wrong'),auth('synthetic-shared')]) {
      const res=await env.app.inject({url:uri+'/context',headers});
      assert.equal(res.statusCode,headers.authorization?.endsWith('shared') ? 403 : 401);
    }
    env.records.delete(hashToken('synthetic-owner-a'));
    assert.equal((await env.app.inject({url:uri+'/context',headers:auth('synthetic-owner-a')})).statusCode,401);
    assert.deepEqual(env.calls,[]);
  } finally {await env.app.close();}
});
test('two real token principals produce disjoint exact chat/topic scopes',async()=>{
  const env=fixture();try {
    for(const [token,owner] of [['synthetic-owner-a','2000'],['synthetic-owner-b','3000']]) {
      const res=await env.app.inject({url:uri+'/context',headers:auth(token)});
      assert.equal(res.statusCode,200);assert.equal(res.json().ownerId,owner);
    }
    assert.deepEqual(env.calls.map(call=>call[1]),[
      {ownerId:'2000',dialogId:'-1001234567890',topicId:3},
      {ownerId:'3000',dialogId:'-1001234567890',topicId:3},
    ]);
  } finally {await env.app.close();}
});
test('memory bodies cannot override principal and valid consent reaches the exact authenticated scope',async()=>{
  const env=fixture();try {
    const request=payload=>env.app.inject({method:'POST',url:uri+'/consent',headers:auth('synthetic-owner-a'),payload});
    assert.equal((await request({retentionDays:7,ownerId:'9999'})).statusCode,400);
    assert.deepEqual(env.calls,[]);
    assert.equal((await request({retentionDays:7})).statusCode,200);
    assert.deepEqual(env.calls,[['consent',{ownerId:'2000',dialogId:'-1001234567890',topicId:3},7]]);
  } finally {await env.app.close();}
});
test('disabling collection still authenticates and permits revoke',async()=>{
  const env=fixture({enabled:false});try {
    assert.equal((await env.app.inject({url:uri+'/context',headers:auth('synthetic-owner-a')})).statusCode,503);
    assert.equal((await env.app.inject({method:'DELETE',url:uri,headers:auth('synthetic-owner-a')})).statusCode,200);
    assert.equal(env.calls.length,1);assert.equal(env.calls[0][0],'revoke');
  } finally {await env.app.close();}
});
test('existing chat endpoint still accepts the same token past authentication',async()=>{
  const env=fixture();try {
    const res=await env.app.inject({method:'POST',url:'/v1/chat/completions',headers:auth('synthetic-owner-a'),
      payload:{messages:[{role:'user',content:'synthetic example'}]}});
    // No upstream configured for this fixture: 503, not an authentication failure or network call.
    assert.equal(res.statusCode,503);assert.equal(res.json().error.code,'upstream_not_configured');
  } finally {await env.app.close();}
});


test('status identifies the verified owner without collecting or exposing secrets',async()=>{
  for(const options of [{enabled:false},{enabled:false,configured:false},{ready:false}]) {
    const env=fixture(options);try {
      const res=await env.app.inject({url:'/v1/memory/status',headers:auth('synthetic-owner-a')});
      assert.equal(res.statusCode,200);assert.equal(res.headers['cache-control'],'no-store');
      const data=res.json();assert.equal(data.protocolVersion,1);assert.equal(data.ownerId,'2000');
      assert.deepEqual(data.storage,{configured:options.configured!==false,ready:options.configured!==false&&options.ready!==false});
      assert.equal(data.collectionEnabled,options.enabled!==false);
      assert.equal(data.limits.maxBatchMessages,50);assert.equal(data.limits.maxContextChars,6000);
      assert.deepEqual(env.calls,[]);assert.deepEqual(env.usage,[]);
      assert.equal(res.body.includes('postgresql'),false);assert.equal(res.body.includes('synthetic-owner'),false);
    } finally {await env.app.close();}
  }
});

test('status reports read-only usage counters only when storage is ready, and survives a failing count',async()=>{
  for(const [usage,expected] of [[async o=>({scopes:1,owner:o}),{scopes:1,owner:'2000'}],[async()=>{throw new Error('sql secret');},null]]) {
    const records=new Map([[hashToken('synthetic-owner-a'),{id:'a',tgId:'2000'}]]);
    const store={getTokenByHash:async h=>records.get(h),touchToken:async()=>{},addChars:async()=>{}};
    const config=loadConfig({MEMORY_ENABLED:'true',MEMORY_DATABASE_URL:'postgresql://synthetic.example/memory'});
    const app=buildApp({config,store,memoryStore:{ready:true,usage}});
    try {
      const res=await app.inject({url:'/v1/memory/status',headers:auth('synthetic-owner-a')});
      assert.equal(res.statusCode,200);assert.deepEqual(res.json().usage,expected);assert.equal(res.body.includes('secret'),false);
    } finally {await app.close();}
  }
});

test('every memory operation rejects missing, malformed and mismatching account assertions before storage',async()=>{
  const env=fixture();try {
    const requests=[['GET','/v1/memory/status'],['POST',uri+'/consent',{retentionDays:7}],
      ['PUT',uri+'/messages',{messages:[]}],['GET',uri+'/context'],['POST',uri+'/context',{query:'x'}],['DELETE',uri]];
    for(const [method,url,payload] of requests) {
      for(const expected of [undefined,'0','02000','2000,2000','not-an-id','3000']) {
        const headers={authorization:'Bearer synthetic-owner-a'};
        if(expected!==undefined)headers['x-zephyr-account-id']=expected;
        const res=await env.app.inject({method,url,payload,headers});
        assert.equal(res.statusCode,expected==='3000'?403:400,method+' '+url+' '+expected);
        assert.equal(res.json().error.code,expected==='3000'?'memory_account_mismatch':'memory_account_required');
      }
    }
    assert.deepEqual(env.calls,[]);assert.deepEqual(env.usage,[]);
  } finally {await env.app.close();}
});

test('token B cannot pass account A handshake; matching B stays in B namespace',async()=>{
  const env=fixture();try {
    assert.equal((await env.app.inject({url:'/v1/memory/status',headers:auth('synthetic-owner-b','2000')})).statusCode,403);
    const res=await env.app.inject({url:'/v1/memory/status',headers:auth('synthetic-owner-b')});
    assert.equal(res.statusCode,200);assert.equal(res.json().ownerId,'3000');
    assert.equal((await env.app.inject({url:'/v1/memory/status?ownerId=9999',headers:auth('synthetic-owner-a')})).statusCode,400);
    env.records.delete(hashToken('synthetic-owner-b'));
    assert.equal((await env.app.inject({url:'/v1/memory/status',headers:auth('synthetic-owner-b')})).statusCode,401);
    assert.equal((await env.app.inject({url:'/v1/memory/status',headers:auth('synthetic-shared')})).statusCode,403);
    assert.deepEqual(env.calls,[]);
  } finally {await env.app.close();}
});

test('exhausted AI quota cannot block memory opt-out or status and memory never consumes AI usage',async()=>{
  const env=fixture({enabled:false,quota:true});try {
    for(const [method,url] of [['GET','/v1/memory/status'],['DELETE',uri]]) {
      assert.equal((await env.app.inject({method,url,headers:auth('synthetic-owner-a')})).statusCode,200);
    }
    const chat=await env.app.inject({method:'POST',url:'/v1/chat/completions',headers:auth('synthetic-owner-a'),payload:{messages:[{role:'user',content:'hello'}]}});
    assert.equal(chat.statusCode,429);assert.equal(chat.json().error.code,'daily_limit_exceeded');
    assert.deepEqual(env.usage,[]);assert.equal(env.calls.length,1);assert.equal(env.calls[0][0],'revoke');
  } finally {await env.app.close();}
  const env2=fixture({quota:true});try {
    assert.equal((await env2.app.inject({method:'POST',url:uri+'/consent',headers:auth('synthetic-owner-a'),payload:{retentionDays:7}})).statusCode,200);
    assert.equal((await env2.app.inject({url:uri+'/context',headers:auth('synthetic-owner-a')})).statusCode,200);
    assert.deepEqual(env2.usage,[]);
  } finally {await env2.app.close();}
});

test('no memory database reports unavailable deletion rather than false success',async()=>{
  const env=fixture({enabled:false,configured:false});try {
    const res=await env.app.inject({method:'DELETE',url:uri,headers:auth('synthetic-owner-a')});
    assert.equal(res.statusCode,503);assert.equal(res.json().error.code,'memory_not_configured');
    assert.deepEqual(env.calls,[]);
  } finally {await env.app.close();}
});

test('memory keeps per-token rate limiting even though AI usage is exempt',async()=>{
  const env=fixture({rate:1});try {
    assert.equal((await env.app.inject({url:'/v1/memory/status',headers:auth('synthetic-owner-a')})).statusCode,200);
    assert.equal((await env.app.inject({url:'/v1/memory/status',headers:auth('synthetic-owner-a')})).statusCode,429);
    assert.deepEqual(env.usage,[]);
  } finally {await env.app.close();}
});

test('enabled CORS allows the memory PUT method and account assertion header',async()=>{
  const env=fixture({cors:true});try {
    const res=await env.app.inject({method:'OPTIONS',url:uri+'/messages',headers:{origin:'https://client.example',
      'access-control-request-method':'PUT','access-control-request-headers':'authorization,content-type,x-zephyr-account-id'}});
    assert.equal(res.statusCode,204);
    assert.ok(res.headers['access-control-allow-methods'].split(/,\s*/).includes('PUT'));
    assert.ok(res.headers['access-control-allow-headers'].includes('x-zephyr-account-id'));
    assert.equal(res.headers['access-control-allow-origin'],'https://client.example');
  } finally {await env.app.close();}
});
