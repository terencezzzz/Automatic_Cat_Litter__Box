'use strict';
const el = id => document.getElementById(id);
let offset = 0, page, selectedId = '', loading = false;
function cell(tag,value) { const node=document.createElement(tag); node.textContent=value; return node; }
function selectRecord(row) {
  selectedId=row.id;
  document.querySelectorAll('.record-id').forEach(button=>{const active=button.dataset.id===row.id;button.setAttribute('aria-pressed',String(active));button.closest('tr').classList.toggle('selected',active);});
  el('detail-hint').textContent='Raw values from history';
  el('fields').replaceChildren();
  for(const column of page.columns) {
    const value=row[column.name], dd=document.createElement('dd');
    if(value===null) {dd.textContent='NULL';dd.className='null';}
    else if(column.name==='observation') {
      const pre=document.createElement('pre');
      try {pre.textContent=JSON.stringify(JSON.parse(value),null,2);} catch {pre.textContent=String(value);}
      dd.append(pre);
    } else dd.textContent=String(value);
    el('fields').append(cell('dt',column.name),dd);
  }
  const links=document.createElement('div');links.className='photo-links';
  for(const [label,name] of [['Cat photo','cat.jpg'],['Waste photo','waste-original.png'],['Detection','detection.jpg']]) {
    const a=cell('a',label);a.href='/visit-image/'+encodeURIComponent(row.id)+'/'+name;a.target='_blank';a.rel='noopener';links.append(a);
  }
  const dd=document.createElement('dd');dd.append(links);el('fields').append(cell('dt','Photos in R2'),dd);
}
async function load(nextOffset=offset) {
  if(loading)return; loading=true;
  for(const id of ['refresh','previous','next'])el(id).disabled=true;
  el('status').className='';el('status').textContent='Reading the live database…';
  try {
    const response=await fetch('/api/database/history?offset='+nextOffset,{cache:'no-store',signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw new Error('Database request failed ('+response.status+').');
    page=await response.json();offset=page.offset;
    // A deletion on the last page can leave this offset outside the result set.
    if(offset>0 && !page.rows.length && page.total>0) {loading=false;return load(Math.floor((page.total-1)/page.limit)*page.limit);}
    el('total').textContent=page.total+' '+(page.total===1?'record':'records');
    el('schema').replaceChildren();
    for(const column of page.columns) {const tr=document.createElement('tr');tr.append(cell('td',column.name),cell('td',column.type),cell('td',[column.pk?'PRIMARY KEY':'',column.notnull?'NOT NULL':''].filter(Boolean).join(' · ')||'Nullable'));el('schema').append(tr);}
    el('rows').replaceChildren();
    for(const row of page.rows) {
      const tr=document.createElement('tr'),td=document.createElement('td'),button=cell('button',row.id);
      button.type='button';button.className='record-id';button.dataset.id=row.id;button.onclick=()=>selectRecord(row);td.append(button);
      tr.append(td,...['captured_at','waste_detected','analysis_status'].map(key=>cell('td',row[key]===null?'NULL':String(row[key]))));el('rows').append(tr);
    }
    if(!page.rows.length) {const tr=document.createElement('tr'),td=cell('td','No records yet. Completed camera visits will appear here after upload.');td.colSpan=4;tr.append(td);el('rows').append(tr);el('fields').replaceChildren();el('detail-hint').textContent='No record selected.';}
    else selectRecord(page.rows.find(row=>row.id===selectedId)||page.rows[0]);
    el('range').textContent=page.rows.length?(offset+1)+'–'+(offset+page.rows.length)+' of '+page.total:'0 records';
    el('previous').disabled=offset===0;el('next').disabled=offset+page.limit>=page.total;
    el('status').textContent='Read from D1 · Updated '+new Date().toLocaleTimeString();
  } catch(error) {el('status').className='error';el('status').textContent=error.message+' Use Refresh records to retry.';if(!page)el('rows').replaceChildren();}
  finally {loading=false;el('refresh').disabled=false;}
}
el('refresh').onclick=()=>load();el('previous').onclick=()=>load(Math.max(0,offset-25));el('next').onclick=()=>load(offset+25);load();
