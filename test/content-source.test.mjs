import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createD1, sessionUser, request } from './d1-fixture.mjs';
import { onRequestGet } from '../functions/api/content.js';

function setup() {
 const DB=createD1();DB.sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
 const cookie=sessionUser(DB,'admin','blog_session');
 const env={DB,GITHUB_TOKEN:'never-expose-this-token',GITHUB_OWNER:'owner',GITHUB_REPO:'blog',ASSETS:{fetch:async url=>new Response(JSON.stringify(url.pathname.endsWith('posts.json')?[]:{siteTitle:'Snapshot'}))}};
 return {DB,cookie,env};
}

test('GitHub failures give admins actionable reasons while preserving read-only snapshot fallback',async()=>{
 const {DB,cookie,env}=setup();const originalFetch=globalThis.fetch;
 try {
  for(const [status,code] of [[401,'github_unauthorized'],[403,'github_forbidden'],[404,'missing_file']]) {
   globalThis.fetch=async()=>new Response('sensitive upstream response',{status});
   const response=await onRequestGet({request:request('/api/content',cookie),env});
   const body=await response.json();assert.equal(body.source,'fallback');assert.deepEqual(body.posts,[]);
   assert.equal(body.contentStatus.posts.error.code,code);assert.equal(body.contentStatus.profile.error.code,code);
   assert.equal(JSON.stringify(body).includes(env.GITHUB_TOKEN),false);
   assert.equal(JSON.stringify(body).includes('sensitive upstream'),false);
   assert.match(response.headers.get('Cache-Control'),/private.*no-store/);
  }
  delete env.GITHUB_TOKEN;
  const body=await(await onRequestGet({request:request('/api/content',cookie),env})).json();
  assert.equal(body.contentStatus.posts.error.code,'missing_config');assert.match(body.contentStatus.posts.error.message,/GITHUB_TOKEN/);
 }finally{globalThis.fetch=originalFetch;DB.sqlite.close();}
});

test('diagnostics stay private to administrators',async()=>{
 const {DB,cookie,env}=setup();const originalFetch=globalThis.fetch;
 globalThis.fetch=async()=>new Response('{}',{status:401});
 try {
  const member=sessionUser(DB,'user','blog_session');
  for(const credentials of ['',member]) {
   const body=await(await onRequestGet({request:request('/api/content',credentials),env})).json();
   assert.equal(body.contentStatus,undefined);assert.equal(body.source,'fallback');
  }
 }finally{globalThis.fetch=originalFetch;DB.sqlite.close();}
});

test('partial or malformed GitHub content cannot be reported as fully synchronized',async()=>{
 const {DB,cookie,env}=setup();const originalFetch=globalThis.fetch;
 try {
  globalThis.fetch=async url=>new Response(JSON.stringify({sha:'test',content:Buffer.from(JSON.stringify(url.includes('posts.json')?[]:{siteTitle:'Live'})).toString('base64')}));
  let body=await(await onRequestGet({request:request('/api/content',cookie),env})).json();
  assert.equal(body.source,'github');assert.equal(body.contentStatus.posts.error,null);
  assert.equal(body.profile.siteTitle,'Live');
  globalThis.fetch=async url=>url.includes('profile.json')?new Response('{}',{status:401}):new Response(JSON.stringify({sha:'test',content:Buffer.from('[]').toString('base64')}));
  body=await(await onRequestGet({request:request('/api/content',cookie),env})).json();
  assert.equal(body.source,'fallback');assert.equal(body.contentStatus.posts.source,'github');assert.equal(body.contentStatus.profile.error.code,'github_unauthorized');
  globalThis.fetch=async()=>new Response(JSON.stringify({content:Buffer.from('null').toString('base64')}));
  body=await(await onRequestGet({request:request('/api/content',cookie),env})).json();
  assert.equal(body.source,'fallback');assert.equal(body.contentStatus.posts.error.code,'invalid_content');
 }finally{globalThis.fetch=originalFetch;DB.sqlite.close();}
});
