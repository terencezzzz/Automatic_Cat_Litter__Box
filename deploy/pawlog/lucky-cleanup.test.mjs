import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const source=readFileSync(new URL('worker.js',import.meta.url),'utf8');
const worker=(await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).default;
const db=new DatabaseSync(':memory:');
db.exec('CREATE TABLE history(id TEXT PRIMARY KEY, cat_id TEXT); CREATE TABLE cats(id TEXT PRIMARY KEY);');
const rows=[['auto-20261210-100000-123456','mochi'],['auto-20261210-100001-123456',null],['auto-20261210-100002-777777',null],['auto-20261210-100003-777778','other'],['auto-20261210-100004-123456','lucky-sim']];
for(const row of rows) db.prepare('INSERT INTO history VALUES (?,?)').run(...row);
db.exec("INSERT INTO cats VALUES ('mochi'),('lucky-sim')");
const env={PAWLOG_UPLOAD_KEY:'test',DB:{prepare:sql=>sql,batch:async statements=>{
  db.exec('BEGIN');
  try {const results=statements.map(sql=>({meta:{changes:Number(db.prepare(sql).run().changes)}}));db.exec('COMMIT');return results;}
  catch(error){db.exec('ROLLBACK');throw error;}
}}};
const call=(method,key)=>worker.fetch(new Request('https://test/api/demo/lucky',{method,headers:key?{Authorization:'Bearer '+key}:{}}),env);
assert.equal((await call('DELETE')).status,401);
assert.equal((await call('DELETE','wrong')).status,401);
assert.equal((await call('GET','test')).status,405);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history').get().n,5);
assert.deepEqual(await (await call('DELETE','test')).json(),{deletedVisits:3,deletedCats:1});
assert.deepEqual(db.prepare('SELECT id,cat_id FROM history ORDER BY id').all().map(row=>[row.id,row.cat_id]),rows.slice(0,2));
assert.deepEqual(db.prepare('SELECT id FROM cats').all().map(row=>row.id),['mochi']);
assert.deepEqual(await (await call('DELETE','test')).json(),{deletedVisits:0,deletedCats:0});
console.log('Lucky cleanup: authentication, method, scope, real-row preservation and retry passed.');
