import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { editingContextCharge } from '../../apps/server/src/editing/context-charge.js';

test('actual pinned Fastify params/query data records fit the charged HTTP/native admission shape',async()=>{
  const app=Fastify();
  const nullRecord=(value:unknown)=>{
    const prototype=Object.getPrototypeOf(value);
    return prototype===null||prototype&&Object.getPrototypeOf(prototype)===null&&Reflect.ownKeys(prototype).length===0;
  };
  app.post('/shape/:id',async request=>{
    const context={params:request.params,query:request.query,headers:request.headers,body:request.body};
    return{paramsNullRecord:nullRecord(request.params),queryNullRecord:nullRecord(request.query),wikiCharge:editingContextCharge(context)};
  });
  try {
    const response=await app.inject({method:'POST',url:`/shape/${randomUUID()}?mode=shared`,headers:{'idempotency-key':randomUUID(),'if-match':'"1"'},payload:{scope:'project',projectId:randomUUID(),title:'A normal native map'}});
    assert.equal(response.statusCode,200,response.body);const value=response.json();
    assert.equal(value.paramsNullRecord,true,'Retain the actual pinned router prototype observation');assert.equal(value.queryNullRecord,true);
    assert.ok(value.wikiCharge>0&&value.wikiCharge<=65536);
  }finally{await app.close();}
});

test('malformed and unbounded data refuse before anything is charged',()=>{
  assert.throws(()=>editingContextCharge({text:'x'.repeat(65537)}),{code:'ADMISSION_METADATA_LIMIT'});
  const cycle:{self?:unknown}={};cycle.self=cycle;assert.throws(()=>editingContextCharge(cycle),{code:'ADMISSION_METADATA_LIMIT'});
  class Custom { value='closed but a custom prototype'; }
  assert.throws(()=>editingContextCharge(new Custom()),{code:'ADMISSION_METADATA_LIMIT'});
  let invoked=false;const getter={get value(){invoked=true;return'Never execute code while accounting';}};
  assert.throws(()=>editingContextCharge(getter),{code:'ADMISSION_METADATA_LIMIT'});assert.equal(invoked,false);
  assert.throws(()=>editingContextCharge({[Symbol('unaccounted')]:'hidden'}),{code:'ADMISSION_METADATA_LIMIT'});
});
