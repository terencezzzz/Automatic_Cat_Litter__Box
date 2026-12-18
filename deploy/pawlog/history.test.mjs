import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const source = readFileSync(new URL('worker.js',import.meta.url),'utf8');
const worker = (await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).default;
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('drizzle/0000_history.sql',import.meta.url),'utf8'));
const objects = new Map();
const env = {PAWLOG_UPLOAD_KEY:'test',DB:{prepare(sql){const statement=db.prepare(sql);return {
  bind(...args){return {run:async()=>({meta:statement.run(...args)}),all:async()=>({results:statement.all(...args)})};},
  run:async()=>({meta:statement.run()}),all:async()=>({results:statement.all()})};}},BUCKET:{
  async put(key,body,options){if(options.onlyIf && objects.has(key))return null;const value={key,body,customMetadata:options.customMetadata};objects.set(key,value);return value;},
  async head(key){return objects.get(key);},
  async get(key){const value=objects.get(key);return value&&{json:async()=>JSON.parse(value.body)};},
  async list(){return {objects:[...objects.values()],truncated:false};},
  async delete(keys){keys.forEach(key=>objects.delete(key));},
}};
const call=async(path,body,authorized=true,method='POST',origin)=>worker.fetch(new Request('https://test'+path,{
  method,headers:{...(authorized?{Authorization:'Bearer test'}:{}),...(origin?{Origin:origin}:{}),...(body?{'Content-Length':String(JSON.stringify(body).length)}:{})},
  ...(body?{body:JSON.stringify(body)}:{})}),env);
const id='auto-20261202-120000-123456';
const record={id,capturedAt:'2026-12-02T12:00:00+08:00',wasteDetected:true,images:{'cat.jpg':'YQ==','waste-original.png':'YQ==','detection.jpg':'YQ=='}};
assert.equal((await call('/api/vision-visits',record,false)).status,401);
assert.equal((await call('/api/vision-visits',record)).status,201);
assert.equal((await call('/api/vision-visits',record)).status,200);
assert.equal(db.prepare('SELECT count(*) AS n FROM history').get().n,1);
const observation={color:'brown',shape:'formed',visible_details:'visible',limitations:'photo only'};
await call(`/api/vision-visits/${id}/observation`,{status:'complete',observation});
await call(`/api/vision-visits/${id}/observation`,{status:'failed'});
assert.equal(db.prepare('SELECT analysis_status FROM history').get().analysis_status,'complete');
// Simulate existing R2 records awaiting migration into an empty database.
db.exec('DELETE FROM history');
assert.equal((await call('/api/history-migrate',null,false)).status,401);
await call('/api/history-migrate');await call('/api/history-migrate');
const history=await (await call('/api/vision-visits',null,false,'GET')).json();
assert.equal(history.length,1);assert.deepEqual(history[0].observation,observation);
assert.equal((await call('/api/vision-visits/'+id,null,true,'DELETE')).status,409);
const negative={...record,id:'auto-20261202-130000-123456',wasteDetected:false};
await call('/api/vision-visits',negative);
assert.equal((await call('/api/vision-visits/'+negative.id,null,true,'DELETE')).status,200);
assert.equal(db.prepare('SELECT count(*) AS n FROM history').get().n,1);
console.log('History SQLite tests passed: upload, retries, analysis, migration, authorization, deletion.');
const viewer=await (await call('/api/database/history',null,false,'GET')).json();
assert.equal(viewer.table,'history');assert.equal(viewer.total,1);
assert.equal(viewer.rows[0].waste_detected,1);
assert.equal(viewer.rows[0].observation,JSON.stringify(observation));
assert.deepEqual(viewer.columns.map(c=>c.name),['id','captured_at','waste_detected','analysis_status','observation','cat_id','presence_seconds']);
assert.equal((await call('/api/database/history',null,true,'POST')).status,405);
assert.equal((await call('/api/database/history?offset=-1',null,false,'GET')).status,400);
assert.equal((await call('/api/database/history?offset=0%20UNION',null,false,'GET')).status,400);
for(let n=0;n<30;n++)db.prepare('INSERT INTO history(id,captured_at,waste_detected) VALUES(?,?,?)').run('test-'+n,'2026-12-01T00:00:00Z',0);
const first=await (await call('/api/database/history',null,false,'GET')).json();
const second=await (await call('/api/database/history?offset=25',null,false,'GET')).json();
assert.equal(first.rows.length,25);assert.equal(second.rows.length,6);
assert.equal(new Set([...first.rows,...second.rows].map(r=>r.id)).size,31);
console.log('Database viewer tests passed: real schema, raw values, read-only methods, invalid offsets, pagination.');

// Health monitor: cat profiles and assignments in D1, visit duration, extra photos.
const healthId='auto-20261203-090000-000001';
const healthVisit={...record,id:healthId,presenceSeconds:42.36,images:{...record.images,'waste-extra-1.jpg':'Yg=='}};
assert.equal((await call('/api/vision-visits',healthVisit)).status,201);
assert.equal((await call('/api/vision-visits',{...record,id:'auto-20261203-090000-000002',presenceSeconds:-1})).status,400);
assert.equal((await call('/api/vision-visits',{...record,id:'auto-20261203-090000-000003',images:{...record.images,'waste-extra-1.jpg':'%%'}})).status,400);
const extra=await call(`/visit-image/${healthId}/waste-extra-1.jpg`,null,false,'GET');
assert.equal(extra.status,200);assert.equal(extra.headers.get('Content-Type'),'image/jpeg');
assert.equal((await call(`/visit-image/${healthId}/waste-extra-2.jpg`,null,false,'GET')).status,404);
const site='https://test';
const cat={name:'Mochi',age:2,breed:'Tabby',photo:'/static/assets/mochi.jpg'};
assert.equal((await call('/api/cats/mochi',cat,false,'PUT')).status,403);
assert.equal((await call('/api/cats/mochi',cat,false,'PUT','https://evil.example')).status,403);
assert.equal((await call('/api/cats/mochi',{...cat,name:''},false,'PUT',site)).status,400);
assert.equal((await call('/api/cats/mochi',{...cat,photo:'javascript:alert(1)'},false,'PUT',site)).status,400);
assert.equal((await call('/api/cats/mochi',cat,false,'PUT',site)).status,200);
assert.equal((await call('/api/cats/mochi',{...cat,age:3},false,'PUT',site)).status,200);
const cats=await (await call('/api/cats',null,false,'GET')).json();
assert.equal(cats.length,1);assert.equal(cats[0].age,3);
assert.equal((await call(`/api/vision-visits/${healthId}/cat`,{catId:'luna'},false,'PUT',site)).status,404);
assert.equal((await call(`/api/vision-visits/${healthId}/cat`,{catId:'mochi'},false,'PUT')).status,403);
assert.equal((await call(`/api/vision-visits/${healthId}/cat`,{catId:'mochi'},false,'PUT',site)).status,200);
assert.equal((await call('/api/vision-visits/auto-20261203-090000-000009/cat',{catId:'mochi'},false,'PUT',site)).status,404);
const retake={...observation,appearance:'typical',finding:'none',blood:'none',photo:'waste-extra-1.jpg',attempts:2};
assert.equal((await call(`/api/vision-visits/${healthId}/observation`,{status:'complete',observation:{...retake,photo:'cat.jpg'}})).status,400);
assert.equal((await call(`/api/vision-visits/${healthId}/observation`,{status:'complete',observation:retake})).status,200);
const visits=await (await call('/api/vision-visits',null,false,'GET')).json();
const saved=visits.find(v=>v.id===healthId);
assert.equal(saved.catId,'mochi');assert.equal(saved.presenceSeconds,42.4);assert.deepEqual(saved.observation,retake);
assert.equal((await call(`/api/vision-visits/${healthId}/cat`,{catId:''},false,'PUT',site)).status,200);
assert.equal((await (await call('/api/vision-visits',null,false,'GET')).json()).find(v=>v.id===healthId).catId,'');
// A History action targets just one visit, including all its frames and AI data.
const deleteFromHistory = (origin, target) => worker.fetch(new Request(site+'/api/vision-visits/'+healthId,{
  method:'DELETE', headers:{Origin:origin,'X-PawLog-Delete':target}
}),env);
assert.equal((await deleteFromHistory('https://evil.example',healthId)).status,401);
assert.equal((await deleteFromHistory(site,id)).status,401);
assert.equal((await call('/api/vision-visits/'+healthId,null,false,'DELETE',site)).status,401);
assert.equal((await deleteFromHistory(site,healthId)).status,200);
assert.equal(objects.has('vision-visits/'+healthId),false);
assert.equal(objects.has('vision-visits/'+healthId+'/observation'),false);
assert.equal(db.prepare('SELECT id FROM history WHERE id=?').get(healthId),undefined);
assert.ok(objects.has('vision-visits/'+id));
assert.ok(db.prepare('SELECT id FROM history WHERE id=?').get(id));
assert.ok(db.prepare('SELECT id FROM cats WHERE id=?').get('mochi'));
console.log('History record deletion tests passed.');
// The 0001 migration predates the runtime addition of cats.archived.
const migrated=new DatabaseSync(':memory:');
for(const file of ['0000_history.sql','0001_health.sql'])for(const sql of readFileSync(new URL('drizzle/'+file,import.meta.url),'utf8').split('--> statement-breakpoint'))migrated.exec(sql);
assert.deepEqual(migrated.prepare('PRAGMA table_info(history)').all().map(c=>c.name),viewer.columns.map(c=>c.name));
assert.deepEqual([...migrated.prepare('PRAGMA table_info(cats)').all().map(c=>c.name),'archived'],db.prepare('PRAGMA table_info(cats)').all().map(c=>c.name));
console.log('Health tests passed: cats, assignments, origin checks, visit duration, extra photos, retake observations, migration.');
