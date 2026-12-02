import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const source = readFileSync(new URL('worker.js',import.meta.url),'utf8');
const worker = (await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).default;
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('drizzle/0000_history.sql',import.meta.url),'utf8'));
const objects = new Map();
const env = {PAWLOG_UPLOAD_KEY:'test',DB:{prepare(sql){const statement=db.prepare(sql);return {
  bind(...args){return {run:async()=>statement.run(...args),all:async()=>({results:statement.all(...args)})};},
  all:async()=>({results:statement.all()})};}},BUCKET:{
  async put(key,body,options){if(options.onlyIf && objects.has(key))return null;const value={key,body,customMetadata:options.customMetadata};objects.set(key,value);return value;},
  async head(key){return objects.get(key);},
  async list(){return {objects:[...objects.values()],truncated:false};},
  async delete(keys){keys.forEach(key=>objects.delete(key));},
}};
const call=async(path,body,authorized=true,method='POST')=>worker.fetch(new Request('https://test'+path,{
  method,headers:{...(authorized?{Authorization:'Bearer test'}:{}),...(body?{'Content-Length':String(JSON.stringify(body).length)}:{})},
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
assert.deepEqual(viewer.columns.map(c=>c.name),['id','captured_at','waste_detected','analysis_status','observation']);
assert.equal((await call('/api/database/history',null,true,'POST')).status,405);
assert.equal((await call('/api/database/history?offset=-1',null,false,'GET')).status,400);
assert.equal((await call('/api/database/history?offset=0%20UNION',null,false,'GET')).status,400);
for(let n=0;n<30;n++)db.prepare('INSERT INTO history(id,captured_at,waste_detected) VALUES(?,?,?)').run('test-'+n,'2026-12-01T00:00:00Z',0);
const first=await (await call('/api/database/history',null,false,'GET')).json();
const second=await (await call('/api/database/history?offset=25',null,false,'GET')).json();
assert.equal(first.rows.length,25);assert.equal(second.rows.length,6);
assert.equal(new Set([...first.rows,...second.rows].map(r=>r.id)).size,31);
console.log('Database viewer tests passed: real schema, raw values, read-only methods, invalid offsets, pagination.');
