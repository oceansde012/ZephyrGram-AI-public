import test from 'node:test';
import assert from 'node:assert/strict';
import {buildApp} from '../src/server.js';
import {loadConfig} from '../src/config.js';
import {hashToken} from '../src/tokens.js';
import {todayUtc} from '../src/store/shape.js';
import {legacySummary} from '../src/memory/validation.js';

const owner='2000',scope={ownerId:owner,dialogId:'3000',topicId:0};
const record={summary:'Старое локальное резюме разговора.',throughId:123,revision:4,updatedAt:'2026-11-01T12:00:00Z'};
const path='/v1/memory/chats/3000/topics/0/import';
const headers={authorization:'Bearer synthetic-owner','x-zephyr-account-id':owner};
function fixture({enabled=true,ready=true,configured=true,consented=true}={}) {
  const calls=[],usage=[];
  const config=loadConfig({MEMORY_ENABLED:String(enabled),MEMORY_DATABASE_URL:configured?'postgresql://synthetic.example/memory':''});
  const store={getTokenByHash:async h=>h===hashToken('synthetic-owner') ?
    {id:'a',tgId:owner,dailyDay:todayUtc(),dailyRequests:10,dailyLimit:10,dailyChars:100,dailyCharBudget:100} : null,
    touchToken:async()=>usage.push('touch'),addChars:async()=>usage.push('chars')};
  const memoryStore={ready,importSummary:async(s,r)=>{calls.push([s,r]);
    if(!consented) {const {MemoryError}=await import('../src/memory/validation.js');throw new MemoryError('memory_consent_required',409);}
    return {imported:true,revision:r.revision,throughId:r.throughId,updatedAt:r.updatedAt};}};
  return {app:buildApp({config,store,memoryStore:configured?memoryStore:null}),calls,usage};
}

test('legacy input is bounded and preserves old source date without fabricating speaker provenance',()=>{
  const parsed=legacySummary(record,Date.parse('2026-11-03T12:00:00Z'),scope);
  assert.deepEqual(parsed,{...record,updatedAt:'2026-11-01T12:00:00.000Z'});
  for(const change of [{summary:''},{summary:'x'.repeat(8001)},{summary:'x\0'}, {throughId:-1},{throughId:2147483648},
    {revision:0},{revision:2147483648},{updatedAt:'2026-11-01T12:00:00'}, {updatedAt:'2099-01-01T00:00:00Z'},
    {updatedAt:'2026-02-30T00:00:00Z'},{ownerId:'9999'},{senderId:'3000'},{speaker:'owner'}]) {
    assert.throws(()=>legacySummary({...record,...change},Date.parse('2026-11-03T12:00:00Z'),scope));
  }
});

test('legacy import refuses group/other-topic scopes before any write',async()=>{
  const env=fixture();try {
    for(const url of ['/v1/memory/chats/-100123/topics/3/import','/v1/memory/chats/3000/topics/3/import']) {
      const res=await env.app.inject({method:'POST',url,headers,payload:record});
      assert.equal(res.statusCode,400);assert.equal(res.json().error.code,'legacy_summary_private_only');
    }
    assert.deepEqual(env.calls,[]);
  }finally{await env.app.close();}
});

test('legacy import checks expected account before writing, independent of exhausted AI quota',async()=>{
  const env=fixture();try {
    for(const expected of [undefined,'3000']) {
      const h={authorization:headers.authorization};if(expected)h['x-zephyr-account-id']=expected;
      const res=await env.app.inject({method:'POST',url:path,headers:h,payload:record});
      assert.equal(res.statusCode,expected?403:400);
    }
    assert.deepEqual(env.calls,[]);
    const res=await env.app.inject({method:'POST',url:path,headers,payload:record});
    assert.equal(res.statusCode,200);assert.equal(res.json().imported,true);
    assert.deepEqual(env.calls[0][0],scope);assert.deepEqual(env.usage,[]);
  }finally{await env.app.close();}
});

test('missing consent, disabled collection, unavailable database and starting migrations do not report import success',async()=>{
  for(const [options,code,status] of [[{consented:false},'memory_consent_required',409],
    [{enabled:false},'memory_disabled',503],[{configured:false,enabled:false},'memory_not_configured',503],
    [{ready:false},'memory_starting',503]]) {
    const env=fixture(options);try {
      const res=await env.app.inject({method:'POST',url:path,headers,payload:record});
      assert.equal(res.statusCode,status);assert.equal(res.json().error.code,code);
      if(options.consented!==false)assert.deepEqual(env.calls,[]);
    }finally{await env.app.close();}
  }
});

test('status advertises legacy import and its own summary bound without reading storage or consuming AI usage',async()=>{
  const env=fixture({enabled:false,configured:false});try {
    const res=await env.app.inject({url:'/v1/memory/status',headers});
    assert.equal(res.statusCode,200);assert.equal(res.json().features.legacyImport,true);
    assert.equal(res.json().limits.maxLegacySummaryChars,8000);assert.deepEqual(env.calls,[]);assert.deepEqual(env.usage,[]);
  }finally{await env.app.close();}
});

test('legacy import rejects unknown fields and oversize data before reaching storage',async()=>{
  const env=fixture();try {
    for(const payload of [{...record,ownerId:'9999'},{...record,summary:'x'.repeat(8001)},{...record,revision:'4'}]) {
      assert.equal((await env.app.inject({method:'POST',url:path,headers,payload})).statusCode,400);
    }
    assert.deepEqual(env.calls,[]);
  }finally{await env.app.close();}
});
