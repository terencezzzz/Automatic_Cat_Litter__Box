const visitId = /^auto-\d{8}-\d{6}-\d{6}$/;
const images = {'cat.jpg':'image/jpeg','waste-original.png':'image/png','detection.jpg':'image/jpeg'};
// Extra post-visit frames: optional, used when the first photo is too unclear for the AI.
const extraImages = {'waste-extra-1.jpg':'image/jpeg','waste-extra-2.jpg':'image/jpeg'};
const allImages = {...images,...extraImages};
const catId = /^[A-Za-z0-9-]{1,64}$/;
const base64 = /^[A-Za-z0-9+/]+={0,2}$/;
const recordHeaders = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const json = (body,status=200) => Response.json(body,{status,headers:recordHeaders});
const keyFor = id => 'vision-visits/' + id;

function matchesSecret(provided, expected) {
  if (!expected || provided.length !== expected.length) return false;
  let difference = 0;
  for (let i=0; i<expected.length; i++) difference |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function authorizedUpload(request,env) {
  return matchesSecret(request.headers.get('Authorization') || '', env.PAWLOG_UPLOAD_KEY ? 'Bearer ' + env.PAWLOG_UPLOAD_KEY : '');
}

async function upload(request, env) {
  if (!authorizedUpload(request,env)) {
    return json({error:'Unauthorized'},401);
  }
  const length = Number(request.headers.get('Content-Length'));
  if (!length || length > 6_000_000) return json({error:'Invalid upload size'},413);
  let record;
  try { record = await request.json(); } catch { return json({error:'Invalid JSON'},400); }
  if (!record || typeof record.id !== 'string' || !visitId.test(record.id) || typeof record.capturedAt !== 'string' ||
      !Number.isFinite(Date.parse(record.capturedAt)) || typeof record.wasteDetected !== 'boolean' ||
      Object.keys(images).some(name => typeof record.images?.[name] !== 'string' || !base64.test(record.images[name])) ||
      Object.keys(extraImages).some(name => record.images[name] !== undefined && (typeof record.images[name] !== 'string' || !base64.test(record.images[name]))) ||
      (record.presenceSeconds !== undefined && record.presenceSeconds !== null &&
        (typeof record.presenceSeconds !== 'number' || !Number.isFinite(record.presenceSeconds) || record.presenceSeconds < 0 || record.presenceSeconds > 86400))) {
    return json({error:'Invalid visit'},400);
  }
  const {id,capturedAt,wasteDetected} = record;
  const storedImages = Object.fromEntries(Object.keys(allImages).filter(name => record.images[name]).map(name => [name,record.images[name]]));
  const presence = typeof record.presenceSeconds === 'number' ? String(Math.round(record.presenceSeconds * 10) / 10) : '';
  const stored = await env.BUCKET.put(keyFor(id),JSON.stringify(storedImages),{
    onlyIf:{etagDoesNotMatch:'*'},customMetadata:{id,capturedAt,wasteDetected:String(wasteDetected),presenceSeconds:presence}
  });
  const metadata = stored ? {id,capturedAt,wasteDetected:String(wasteDetected),presenceSeconds:presence} : (await env.BUCKET.head(keyFor(id))).customMetadata;
  await insertVisit(env,metadata);
  return json({id},stored ? 201 : 200);
}

async function saveObservation(request,env,id) {
  if (!authorizedUpload(request,env)) return json({error:'Unauthorized'},401);
  const length = Number(request.headers.get('Content-Length'));
  if (!length || length > 2000) return json({error:'Invalid observation size'},413);
  let body;
  try { body = await request.json(); } catch { return json({error:'Invalid JSON'},400); }
  if (body?.status !== 'failed' && body?.status !== 'complete') {
    return json({error:'Invalid observation status'},400);
  }
  const visit = await env.BUCKET.head(keyFor(id));
  if (visit?.customMetadata?.wasteDetected !== 'true') return json({error:'Visit not found'},404);
  let metadata = {status:'failed'};
  if (body.status === 'complete') {
    const fields = ['color','shape','visible_details','limitations'];
    if (fields.some(field => typeof body.observation?.[field] !== 'string' ||
        !body.observation[field].trim() || body.observation[field].length > 160)) {
      return json({error:'Invalid observation fields'},400);
    }
    const categories = {
      appearance:['typical','atypical','unclear'],
      finding:['none','loose','hard','unusual_color'],
      blood:['none','possible_red','possible_tarry'],
    };
    const result = Object.fromEntries(fields.map(field=>[field,body.observation[field]]));
    // Which photo the AI rated, and how many photos it tried (retakes after an unclear result).
    if (body.observation.photo !== undefined) {
      if (!['waste-original.png',...Object.keys(extraImages)].includes(body.observation.photo)) return json({error:'Invalid observation photo'},400);
      result.photo = body.observation.photo;
    }
    if (body.observation.attempts !== undefined) {
      if (!Number.isInteger(body.observation.attempts) || body.observation.attempts < 1 || body.observation.attempts > 3) return json({error:'Invalid observation attempts'},400);
      result.attempts = body.observation.attempts;
    }
    if (Object.keys(categories).some(field=>Object.hasOwn(body.observation,field))) {
      for (const [field,values] of Object.entries(categories)) {
        if (!values.includes(body.observation[field])) return json({error:'Invalid observation categories'},400);
        result[field] = body.observation[field];
      }
      if (result.blood !== 'none' || result.finding !== 'none') result.appearance = 'atypical';
    }
    const observation = JSON.stringify(result);
    if (new TextEncoder().encode(observation).length > 1200) return json({error:'Observation too large'},400);
    metadata = {status:'complete',observation};
  }
  const key = keyFor(id) + '/observation';
  const options = {customMetadata:metadata};
  if (body.status === 'failed') options.onlyIf = {etagDoesNotMatch:'*'};
  await env.BUCKET.put(key,'',options);
  // Read the saved value: a failed retry must not overwrite a complete result.
  const saved = await env.BUCKET.head(key);
  await insertVisit(env,visit.customMetadata);
  await env.DB.prepare('UPDATE history SET analysis_status=?, observation=? WHERE id=?')
    .bind(saved.customMetadata.status,saved.customMetadata.observation || null,id).run();
  return json({id});
}

async function insertVisit(env,m) {
  const presence = m.presenceSeconds ? Number(m.presenceSeconds) : null;
  await env.DB.prepare('INSERT OR IGNORE INTO history(id,captured_at,waste_detected,presence_seconds) VALUES(?,?,?,?)')
    .bind(m.id,m.capturedAt,m.wasteDetected==='true' ? 1 : 0,Number.isFinite(presence) ? presence : null).run();
}

// Adds the health columns and cats table when the 0001 migration has not been applied yet.
let schemaReady = null;
function ensureSchema(env) {
  schemaReady ||= (async () => {
    const {results} = await env.DB.prepare('PRAGMA table_info(history)').all();
    const columns = new Set(results.map(column => column.name));
    if (!columns.has('cat_id')) await env.DB.prepare('ALTER TABLE history ADD COLUMN cat_id TEXT').run();
    if (!columns.has('presence_seconds')) await env.DB.prepare('ALTER TABLE history ADD COLUMN presence_seconds REAL').run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cats (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, age REAL,
      breed TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)`).run();
    const catColumns=await env.DB.prepare('PRAGMA table_info(cats)').all();
    if (!catColumns.results.some(column=>column.name==='archived')) {
      try { await env.DB.prepare('ALTER TABLE cats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0').run(); }
      catch(error) { if (!String(error.message).includes('duplicate column')) throw error; }
    }
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS deleted_cat_visits(id TEXT PRIMARY KEY,cat_id TEXT NOT NULL)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS history_cat_id ON history(cat_id, captured_at)').run();
  })().catch(error => { schemaReady = null; throw error; });
  return schemaReady;
}

const VISIT_LIMIT = 1000;  // Enough for 30-day health trends.
async function listVisits(env) {
  const {results} = await env.DB.prepare('SELECT * FROM history ORDER BY julianday(captured_at) DESC, id DESC LIMIT ?').bind(VISIT_LIMIT).all();
  return json(results.map(row=>({id:row.id,capturedAt:row.captured_at,wasteDetected:!!row.waste_detected,
    analysisStatus:row.analysis_status || undefined,observation:row.observation ? JSON.parse(row.observation) : undefined,
    catId:row.cat_id || '',presenceSeconds:row.presence_seconds ?? undefined})));
}

// Browser writes (cat profiles and visit assignments) must come from this site, or carry the upload key.
function authorizedEdit(request,env) {
  return request.headers.get('Origin') === new URL(request.url).origin || authorizedUpload(request,env);
}

async function readSmallJson(request,limit) {
  const length = Number(request.headers.get('Content-Length'));
  if (!length || length > limit) return [null,json({error:'Invalid request size'},413)];
  try { return [await request.json(),null]; } catch { return [null,json({error:'Invalid JSON'},400)]; }
}

const catRow = row => ({id:row.id,name:row.name,age:row.age ?? '',breed:row.breed,photo:row.photo,archived:!!row.archived});

async function listCats(env) {
  const {results} = await env.DB.prepare('SELECT * FROM cats ORDER BY updated_at, id').all();
  return json(results.map(catRow));
}

async function saveCat(request,env,id) {
  if (!authorizedEdit(request,env)) return json({error:'Unauthorized'},403);
  const [cat,error] = await readSmallJson(request,300_000);
  if (error) return error;
  const name = typeof cat?.name === 'string' ? cat.name.trim() : '';
  const breed = typeof cat?.breed === 'string' ? cat.breed.trim() : '';
  const photo = typeof cat?.photo === 'string' ? cat.photo : '';
  const age = cat?.age === '' || cat?.age === null || cat?.age === undefined ? null : cat.age;
  if (!name || name.length > 60 || breed.length > 60 ||
      (age !== null && (typeof age !== 'number' || !Number.isFinite(age) || age < 0 || age > 35)) ||
      (photo && (photo.length > 250_000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(photo)) &&
        !/^\/static\/assets\/[a-z0-9-]+\.(jpg|png)$/.test(photo))) {
    return json({error:'Invalid cat profile'},400);
  }
  const {results} = await env.DB.prepare('SELECT COUNT(*) AS total FROM cats WHERE id<>?').bind(id).all();
  if (results[0].total >= 20) return json({error:'Too many cats'},409);
  await env.DB.prepare(`INSERT INTO cats(id,name,age,breed,photo,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, age=excluded.age, breed=excluded.breed, photo=excluded.photo, updated_at=excluded.updated_at`)
    .bind(id,name,age,breed,photo,new Date().toISOString()).run();
  return json({id});
}

async function assignCat(request,env,id) {
  if (!authorizedEdit(request,env)) return json({error:'Unauthorized'},403);
  const [body,error] = await readSmallJson(request,200);
  if (error) return error;
  const value = body?.catId;
  if (value !== '' && (typeof value !== 'string' || !catId.test(value))) return json({error:'Invalid cat'},400);
  if (value) {
    const {results} = await env.DB.prepare('SELECT id FROM cats WHERE id=?').bind(value).all();
    if (!results.length) return json({error:'Cat not found'},404);
  }
  const {meta} = await env.DB.prepare('UPDATE history SET cat_id=? WHERE id=?').bind(value || null,id).run();
  if (meta && meta.changes === 0) return json({error:'Visit not found'},404);
  return json({id,catId:value});
}

async function migrateHistory(request,env) {
  if (!authorizedUpload(request,env)) return json({error:'Unauthorized'},401);
  // One R2 page per request keeps backfills bounded. The caller follows the cursor.
  const cursor = new URL(request.url).searchParams.get('cursor') || undefined;
  const page = await env.BUCKET.list({prefix:'vision-visits/',include:['customMetadata'],cursor,limit:100});
  let imported = 0;
  for (const object of page.objects) {
    const m = object.customMetadata;
    if (!m?.id) continue;
    await insertVisit(env,m);
    const analysis = await env.BUCKET.head(object.key+'/observation');
    if (analysis) await env.DB.prepare('UPDATE history SET analysis_status=?, observation=? WHERE id=? AND analysis_status IS NULL')
      .bind(analysis.customMetadata.status,analysis.customMetadata.observation || null,m.id).run();
    imported++;
  }
  return json({imported,cursor:page.truncated ? page.cursor : null});
}

export default {
  async fetch(request,env) {
    const path = new URL(request.url).pathname;
    if (path==='/api/demo/lucky') {
      if (request.method!=='DELETE') return json({error:'Method not allowed'},405);
      if (!authorizedUpload(request,env)) return json({error:'Unauthorized'},401);
      const results = await env.DB.batch([
        env.DB.prepare("DELETE FROM history WHERE cat_id = 'lucky-sim' OR id LIKE 'auto-%-777777' OR id LIKE 'auto-%-777778'"),
        env.DB.prepare("DELETE FROM cats WHERE id = 'lucky-sim'"),
      ]);
      return json({deletedVisits:results[0].meta.changes,deletedCats:results[1].meta.changes});
    }
    if (path.startsWith('/api/')) await ensureSchema(env);
    if (path==='/api/cats') {
      if (request.method!=='GET') return json({error:'Method not allowed'},405);
      return listCats(env);
    }
    const demoPhoto = path.match(/^\/api\/demo\/lucky-photo\/(auto-\d{8}-\d{6}-77777[89])$/);
    if (demoPhoto && request.method==='PUT') {
      if (!authorizedUpload(request,env)) return json({error:'Unauthorized'},401);
      const id=demoPhoto[1];
      const row=await env.DB.prepare("SELECT id FROM history WHERE id=? AND cat_id='lucky-sim'").bind(id).first();
      if (!row) return json({error:'Lucky visit not found'},404);
      const [data,error]=await readSmallJson(request,1000000);
      if (error || typeof data?.photo!=='string' || !base64.test(data.photo)) return json({error:'Invalid photo'},400);
      const object=await env.BUCKET.get(keyFor(id));
      if (!object) return json({error:'Visit photos missing'},404);
      const photos=await object.json();
      if (data.detection !== undefined) {
        if (typeof data.detection !== 'string' || !base64.test(data.detection)) return json({error:'Invalid detection'},400);
        photos['detection.jpg']=data.detection;
      }
      photos['cat.jpg']=data.photo;
      const saved=await env.BUCKET.put(keyFor(id),JSON.stringify(photos),{customMetadata:object.customMetadata,onlyIf:{etagMatches:object.etag}});
      return saved ? json({id}) : json({error:'Visit changed; retry'},409);
    }
    const catPath = path.match(/^\/api\/cats\/([A-Za-z0-9-]{1,64})$/);
    if (catPath && ['DELETE','PATCH'].includes(request.method)) {
      if (!authorizedEdit(request,env)) return json({error:'Open My Cats to manage profiles'},403);
      const id=catPath[1];
      if (request.method==='PATCH') {
        const [body,error]=await readSmallJson(request,100);
        if (error || typeof body?.archived!=='boolean') return json({error:'Invalid archive status'},400);
        const result=await env.DB.prepare('UPDATE cats SET archived=? WHERE id=?').bind(Number(body.archived),id).run();
        return result.meta.changes ? json({id,archived:body.archived}) : json({error:'Cat not found'},404);
      }
      await env.DB.batch([
        env.DB.prepare('INSERT OR IGNORE INTO deleted_cat_visits(id,cat_id) SELECT id,cat_id FROM history WHERE cat_id=?').bind(id),
        env.DB.prepare('DELETE FROM history WHERE cat_id=?').bind(id),
        env.DB.prepare('DELETE FROM cats WHERE id=?').bind(id),
      ]);
      for (;;) {
        const {results}=await env.DB.prepare('SELECT id FROM deleted_cat_visits WHERE cat_id=? LIMIT 100').bind(id).all();
        if (!results.length) break;
        await env.BUCKET.delete(results.flatMap(row=>[keyFor(row.id),keyFor(row.id)+'/observation']));
        await env.DB.batch(results.map(row=>env.DB.prepare('DELETE FROM deleted_cat_visits WHERE id=?').bind(row.id)));
      }
      return json({id,deleted:true});
    }
    if (catPath) {
      if (request.method!=='PUT') return json({error:'Method not allowed'},405);
      return saveCat(request,env,catPath[1]);
    }
    const assignmentPath = path.match(/^\/api\/vision-visits\/(auto-\d{8}-\d{6}-\d{6})\/cat$/);
    if (assignmentPath) {
      if (request.method!=='PUT') return json({error:'Method not allowed'},405);
      return assignCat(request,env,assignmentPath[1]);
    }
    if (path==='/api/database/history') {
      if (request.method!=='GET') return json({error:'Read-only endpoint'},405);
      const value = new URL(request.url).searchParams.get('offset') || '0';
      if (!/^\d{1,9}$/.test(value)) return json({error:'Invalid offset'},400);
      const offset = Number(value);
      const [schema,count,page] = await Promise.all([
        env.DB.prepare('PRAGMA table_info(history)').all(),
        env.DB.prepare('SELECT COUNT(*) AS total FROM history').all(),
        env.DB.prepare('SELECT * FROM history ORDER BY julianday(captured_at) DESC, id DESC LIMIT 25 OFFSET ?').bind(offset).all(),
      ]);
      return json({database:'Cloudflare D1',binding:'DB',table:'history',columns:schema.results,
        total:count.results[0].total,offset,limit:25,rows:page.results});
    }
    if (path==='/api/history-migrate') {
      if (request.method!=='POST') return json({error:'Method not allowed'},405);
      return migrateHistory(request,env);
    }
    const recordPath = path.match(/^\/api\/vision-visits\/(auto-\d{8}-\d{6}-\d{6})$/);
    if (recordPath) {
      if (request.method !== 'DELETE') return json({error:'Method not allowed'},405);
      const id = recordPath[1];
      const fromHistory = request.headers.get('Origin') === new URL(request.url).origin &&
        request.headers.get('X-PawLog-Delete') === id;
      if (!fromHistory && !authorizedUpload(request,env)) return json({error:'Unauthorized'},401);
      const key = keyFor(id);
      const record = await env.BUCKET.head(key);
      if (!record && !fromHistory) return json({error:'Visit not found'},404);
      if (!fromHistory && record.customMetadata?.wasteDetected !== 'false') {
        return json({error:'Only negative detection records can be deleted'},409);
      }
      await env.BUCKET.delete([key,key+'/observation']);
      await env.DB.prepare('DELETE FROM history WHERE id=?').bind(id).run();
      return json({id,deleted:true});
    }
    const observationPath = path.match(/^\/api\/vision-visits\/(auto-\d{8}-\d{6}-\d{6})\/observation$/);
    if (observationPath) {
      if (request.method !== 'POST') return json({error:'Method not allowed'},405);
      return saveObservation(request,env,observationPath[1]);
    }
    if (path==='/api/vision-visits' || path.startsWith('/visit-image/')) {
      if (path==='/api/vision-visits' && request.method==='POST') return upload(request,env);
      if (request.method!=='GET') return json({error:'Method not allowed'},405);
      if (path==='/api/vision-visits') return listVisits(env);
      const [, , id, name, extra] = path.split('/');
      if (!visitId.test(id) || !Object.hasOwn(allImages,name) || extra!==undefined) return json({error:'Not found'},404);
      const object = await env.BUCKET.get(keyFor(id));
      if (!object) return json({error:'Not found'},404);
      const stored = await object.json();
      if (typeof stored[name] !== 'string') return json({error:'Not found'},404);
      const bytes = Uint8Array.from(atob(stored[name]), character=>character.charCodeAt(0));
      return new Response(bytes,{headers:{...recordHeaders,'Content-Type':allImages[name]}});
    }
    const assetPath = path==='/' ? '/index.html' : path==='/database' ? '/database.html' : path;
    const asset = ASSETS[assetPath];
    if (!asset || !Object.hasOwn(ASSETS,assetPath)) return new Response('Not found',{status:404});
    if (request.method!=='GET' && request.method!=='HEAD') return new Response('Method not allowed',{status:405});
    const [type,body] = asset;
    return new Response(request.method==='HEAD' ? null : Uint8Array.from(atob(body), character=>character.charCodeAt(0)),{
      headers:{'Content-Type':type,'Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'}
    });
  }
};
