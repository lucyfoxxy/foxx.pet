type Fields={section:'noms'|'tails';category:string;title:string;slug:string;description:string;date:string;tags:string[];body:string;cover:string};
type Draft=Fields&{id:string;revision:number;updated:string;media:string[];source?:{section:string;category:string;filename:string;hash:string}};
type DraftSummary=Omit<Draft,'body'>;
type Published={section:string;category:string;filename:string;title:string;slug:string;date:string;hidden?:boolean;error?:string};
type Settings={categories:Record<string,string[]>;templates:string[];immich:boolean;publish:boolean;publicOrigin:string};
type Job={id:string;status:'running'|'success'|'failed';message:string;log:string;url?:string;revision?:number};
const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const input=(id:string)=>$<HTMLInputElement>(id);
const select=(id:string)=>$<HTMLSelectElement>(id);
const area=(id:string)=>$<HTMLTextAreaElement>(id);
const button=(id:string)=>$<HTMLButtonElement>(id);
const dialog=(id:string)=>$<HTMLDialogElement>(id);
const setText=(id:string,text:string)=>{$(id).textContent=text;};
let config:Settings;
let draft:Draft|undefined;
let drafts:DraftSummary[]=[];
let published:Published[]=[];
let tab:'drafts'|'published'|'offline'='drafts';
let dirty=false, editCount=0, busy=false, slugManual=false;
let saveTimer:number|undefined, previewTimer:number|undefined, previewVersion=0, savePromise:Promise<void>|undefined;
let mediaMode:'cover'|'body'='cover', mediaTab:'immich'|'local'='immich', mediaPage=1,mediaNext=false, mediaLoading=false;
const names:Record<string,string>={noms:'Nom Noms',tails:'Tail Trails',baking:'Baking',cooking:'Cooking','lucys-journeys':"Lucy's Journeys",'live-and-love':'Lucy & Love','cosmic-foxes':'Cosmic Foxes'};
function slugify(s:string){return s.toLowerCase().replace(/ä/g,'ae').replace(/ö/g,'oe').replace(/ü/g,'ue').replace(/ß/g,'ss').normalize('NFKD').replace(/\p{M}/gu,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,120).replace(/-+$/,'');}
async function api<T>(url:string,method='GET',body?:unknown):Promise<T>{
  const binary=body instanceof Blob;
  const response=await fetch(url,{method,headers:method==='GET'?undefined:{'X-Foxx-Cockpit':'1',...(body===undefined?{}:{'Content-Type':binary?'application/octet-stream':'application/json'})},body:body===undefined?undefined:binary?body:JSON.stringify(body),credentials:'same-origin'});
  const data=await response.json().catch(()=>({error:'Unexpected server response.'}));
  if(!response.ok){if(response.status===401&&url!=='/api/login')showLogin();throw new Error(data.error??'Request failed.');}
  return data as T;
}
function error(e:unknown){const message=e instanceof Error?e.message:String(e);setText('global-error',message);$('global-error').hidden=false;window.setTimeout(()=>{$('global-error').hidden=true;},7000);}
function note(message:string,isError=false){$('notice').hidden=!message;$('notice').classList.toggle('error',isError);setText('notice',message);}
function action(fn:()=>Promise<unknown>){return ()=>{void fn().catch(error);};}
function showLogin(){$('login').hidden=false;$('workspace').hidden=true;$('session-actions').hidden=true;draft=undefined;dirty=false;window.clearTimeout(saveTimer);window.clearTimeout(previewTimer);$('editor').hidden=true;$('empty').hidden=false;}
function showWorkspace(){$('login').hidden=true;$('workspace').hidden=false;$('session-actions').hidden=false;}
function fillCategories(s:string,el:HTMLSelectElement,current?:string){
  el.replaceChildren(...(config.categories[s]??[]).map(c=>{const o=document.createElement('option');o.value=c;o.textContent=names[c]??c;return o;}));
  if(current)el.value=current;
}
function collect():Fields{return{section:select('section').value as Fields['section'],category:select('category').value,title:input('title').value,slug:input('slug').value,description:area('description').value,date:input('date').value,tags:input('tags').value.split(',').map(s=>s.trim()).filter(Boolean),body:area('body').value,cover:draft?.cover??''};}
function currentArticle(){
  const source=draft?.source;
  return source?published.find(p=>p.section===source.section&&p.category===source.category&&p.filename===source.filename):undefined;
}
function updateVisibilityControls(){
  const article=currentArticle();
  setText('entry-type',article?(article.hidden?'Editing offline article':'Editing published article'):'Draft');
  button('visibility').hidden=!article;
  button('visibility').disabled=busy||!config.publish||!article||Boolean(article.error);
  setText('visibility',article?.hidden?'Restore online':'Take offline');
  button('visibility').classList.toggle('danger',!article?.hidden);
  button('visibility').title=config.publish?'Change visibility of the last published version (draft edits stay private)':'Publishing has not been enabled on the server';
  setText('publish',article?.hidden?'Publish edits ↗':'Publish ↗');
}
function setControls(){
  if(!draft)return;
  $('empty').hidden=true;$('editor').hidden=false;
  setText('heading',draft.title||'Untitled');
  updateVisibilityControls();
  for(const name of ['title','slug','date'] as const)input(name).value=draft[name];
  area('description').value=draft.description;
  area('body').value=draft.body;
  input('tags').value=draft.tags.join(', ');
  select('section').value=draft.section;fillCategories(draft.section,select('category'),draft.category);
  select('section').disabled=Boolean(draft.source);select('category').disabled=Boolean(draft.source);input('slug').disabled=Boolean(draft.source);
  slugManual=Boolean(draft.slug);dirty=false;setText('save-status','Saved');
  refreshCover();renderPreview();renderChapters();
  button('publish').disabled=!config.publish;
  button('publish').title=config.publish?'Publish this article':'Publishing has not been enabled on the server';
  note('');
}
function refreshCover(){
  const cover=draft?.cover??'',image=$<HTMLImageElement>('cover-image');
  const name=cover.startsWith('/cockpit-media/')?cover.slice('/cockpit-media/'.length):'';
  image.hidden=!name;image.removeAttribute('src');
  if(name&&draft) image.src='/api/drafts/'+draft.id+'/media/'+encodeURIComponent(name);
  $('cover-placeholder').hidden=Boolean(name);
  setText('cover-placeholder',cover?'Existing cover (shown in Astro preview)':'No cover selected');
}
function renderChapters(){
  const el=$('chapter-list');el.replaceChildren();
  let fenced=false;for(const line of area('body').value.split('\n')){
    if(/^\s*`{3,}/.test(line)||/^\s*~{3,}/.test(line)){fenced=!fenced;continue;}
    const match=!fenced&&line.match(/^##\s+(.+)/);if(!match)continue;
    const chip=document.createElement('span');chip.className='chapter-chip';chip.textContent=match[1].replace(/\s+\{#[^}]+\}$/,'');el.append(chip);
  }
  if(!el.children.length){const p=document.createElement('span');p.className='subtle';p.textContent='A content chapter will be generated automatically.';el.append(p);}
}
function renderPreview(){
  window.clearTimeout(previewTimer);const version=++previewVersion;
  previewTimer=window.setTimeout(async()=>{if(!draft)return;const id=draft.id;
    try{const result=await api<{html:string}>('/api/drafts/'+id+'/preview','POST',collect());if(version===previewVersion&&draft?.id===id)$('preview-content').innerHTML=result.html;}
    catch(e){if(version===previewVersion)$('preview-content').textContent=e instanceof Error?e.message:'Preview unavailable.';}
  },220);
}
function changed(){
  if(!draft||busy)return;
  dirty=true;editCount++;setText('save-status','Unsaved changes');setText('heading',input('title').value||'Untitled');renderChapters();renderPreview();
  window.clearTimeout(saveTimer);saveTimer=window.setTimeout(()=>{void save().catch(e=>{note(e.message,true);});},900);
}
async function save(){
  window.clearTimeout(saveTimer);
  if(savePromise){await savePromise;if(dirty)return save();return;}
  if(!draft||!dirty)return;
  const id=draft.id,version=editCount,fields=collect();
  setText('save-status','Saving…');
  savePromise=(async()=>{
    try{const result=await api<Draft>('/api/drafts/'+id,'PUT',{...fields,revision:draft!.revision});
      if(draft?.id===id){draft={...result,cover:version===editCount?result.cover:draft.cover};dirty=version!==editCount;setText('save-status',dirty?'Unsaved changes':'Saved');const i=drafts.findIndex(d=>d.id===id);if(i>=0)drafts[i]=result;renderEntries();}
    }catch(e){setText('save-status','Save failed');throw e;}
  })();
  try{await savePromise;}finally{savePromise=undefined;}
}
async function listAll(){[drafts,published]=await Promise.all([api<DraftSummary[]>('/api/drafts'),api<Published[]>('/api/published')]);renderEntries();if(draft)updateVisibilityControls();}
function renderEntries(){
  setText('draft-count',String(drafts.length));setText('published-count',String(published.filter(p=>!p.hidden).length));setText('offline-count',String(published.filter(p=>p.hidden).length));
  button('draft-tab').setAttribute('aria-pressed',String(tab==='drafts'));button('published-tab').setAttribute('aria-pressed',String(tab==='published'));button('offline-tab').setAttribute('aria-pressed',String(tab==='offline'));
  const box=$('entries');box.replaceChildren();let matches=0;const q=input('filter').value.toLowerCase();
  const items=tab==='drafts'?drafts:published.filter(p=>Boolean(p.hidden)===(tab==='offline'));
  for(const item of items){
    if(!(item.title+' '+item.category).toLowerCase().includes(q))continue;
    const el=document.createElement('button');el.className='entry';el.type='button';
    const title=document.createElement('strong');title.textContent=item.title||'Untitled';
    const sub=document.createElement('span');sub.textContent=(names[item.section]??item.section)+' / '+(names[item.category]??item.category)+' · '+(item.date||'No date');
    el.append(title,sub);matches++;
    if('id' in item){el.classList.toggle('active',draft?.id===item.id);el.onclick=action(()=>openDraft(item.id));}
    else {el.classList.toggle('active',currentArticle()?.filename===item.filename&&currentArticle()?.section===item.section&&currentArticle()?.category===item.category);el.onclick=action(async()=>{if(busy)return;await save();draft=await api<Draft>('/api/drafts/from-article','POST',{section:item.section,category:item.category,filename:item.filename});setControls();await listAll();});if(item.error)el.disabled=true;}
    box.append(el);
  }
  if(!matches){const text=document.createElement('p');text.className='subtle';text.textContent='No articles found.';box.append(text);}
}
async function openDraft(id:string){if(busy)return;await save();draft=await api<Draft>('/api/drafts/'+id);setControls();renderEntries();}
function openNew(){if(busy)return;dialog('new-dialog').showModal();}
function insert(before:string,after=''){
  const t=area('body'),start=t.selectionStart,end=t.selectionEnd;
  t.setRangeText(before+t.value.slice(start,end)+after,start,end,'end');t.focus();changed();
}
function lock(on:boolean){
  busy=on;
  $('editor').classList.toggle('locked',on);
  for(const el of $('editor').querySelectorAll<HTMLButtonElement|HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement>('button,input,textarea,select'))el.disabled=on;
  if(!on){select('section').disabled=Boolean(draft?.source);select('category').disabled=Boolean(draft?.source);input('slug').disabled=Boolean(draft?.source);button('publish').disabled=!config.publish;updateVisibilityControls();}
  button('new-draft').disabled=on;button('empty-new').disabled=on;
}
async function runBuild(mode:'preview'|'publish'|'unpublish'|'restore'){
  if(!draft||busy)return;
  const destination=config.publicOrigin;
  const message=mode==='unpublish'?'Take the published article offline? Its URL will be removed from '+destination+'. Draft edits and source are retained.':mode==='restore'?'Restore the last published version on '+destination+'? Draft edits will stay private.':'Publish this article and deploy the rebuilt '+destination+' site?';
  if(mode!=='preview'&&(!config.publish||!confirm(message)))return;
  await save();const id=draft.id;lock(true);$('job').hidden=false;$('job-link').hidden=true;$('job').classList.remove('failed');setText('job-message','Starting build…');setText('job-log','');note('');
  try{
    let job=await api<Job>('/api/drafts/'+id+'/build','POST',{mode,revision:draft.revision,confirm:mode!=='preview'});
    while(true){
      setText('job-message',job.message);setText('job-log',job.log);
      if(job.status!=='running')break;
      await new Promise(r=>window.setTimeout(r,1500));job=await api<Job>('/api/jobs/'+job.id);
    }
    $('job').classList.toggle('failed',job.status==='failed');
    if(job.url){const a=$<HTMLAnchorElement>('job-link');a.href=job.url;a.hidden=false;}
    if(mode!=='preview'&&job.status==='success'){draft=await api<Draft>('/api/drafts/'+id);tab=mode==='unpublish'?'offline':'published';setControls();await listAll();}
  }catch(e){note(e instanceof Error?e.message:'Build failed',true);}finally{lock(false);}
}
function setMediaTab(t:'immich'|'local'){mediaTab=t;button('media-immich').setAttribute('aria-pressed',String(t==='immich'));button('media-local').setAttribute('aria-pressed',String(t==='local'));$('media-search-row').hidden=t!=='immich';$('upload-row').hidden=t!=='local';$('media-prev').hidden=t!=='immich';$('media-next').hidden=t!=='immich';$('media-page').hidden=t!=='immich';void loadMedia().catch(error);}
function openMedia(mode:'cover'|'body'){if(!draft||busy)return;mediaMode=mode;mediaPage=1;input('media-search').value='';setText('media-title',mode==='cover'?'Choose cover':'Insert image');button('media-immich').disabled=!config.immich;dialog('media-dialog').showModal();setMediaTab(config.immich?'immich':'local');}
function tile(url:string,label:string,callback:()=>Promise<void>){
  const b=document.createElement('button');b.className='media-tile';b.type='button';const img=document.createElement('img');img.src=url;img.alt=label;img.loading='lazy';const text=document.createElement('span');text.textContent=label;b.append(img,text);b.onclick=action(callback);return b;
}
async function loadMedia(){
  if(!draft||mediaLoading)return;const grid=$('media-grid');grid.replaceChildren();setText('media-status','');
  if(mediaTab==='local'){
    for(const name of draft.media)grid.append(tile('/api/drafts/'+draft.id+'/media/'+name,'Draft photo',async()=>chooseMedia(name)));
    if(!draft.media.length)setText('media-status','Upload a photo or select one from Immich.');
    return;
  }
  mediaLoading=true;setText('media-status','Loading photos…');
  try{const r=await api<{items:{id:string;name:string;date:string}[];next:boolean}>('/api/immich/search?page='+mediaPage+'&q='+encodeURIComponent(input('media-search').value));if(mediaTab!=='immich')return;
    mediaNext=r.next;for(const item of r.items)grid.append(tile('/api/immich/thumbnail/'+item.id,item.name,async()=>importMedia('immich',{assetId:item.id})));
    setText('media-status',r.items.length?'':'No images found.');setText('media-page','Page '+mediaPage);button('media-prev').disabled=mediaPage===1;button('media-next').disabled=!mediaNext;
  }catch(e){setText('media-status',e instanceof Error?e.message:'Immich unavailable.');}finally{mediaLoading=false;}
}
async function importMedia(which:'immich'|'upload',body:unknown){
  if(!draft||mediaLoading)return;
  mediaLoading=true;setText('media-status','Importing photo…');
  try{await save();lock(true);const result=await api<{draft:Draft;name:string}>('/api/drafts/'+draft.id+'/'+which,'POST',body);draft=result.draft;lock(false);chooseMedia(result.name);await save();}
  catch(e){setText('media-status',e instanceof Error?e.message:'Image import failed.');}finally{lock(false);mediaLoading=false;}
}
function chooseMedia(name:string){
  if(!draft)return;
  if(mediaMode==='cover'){draft.cover='/cockpit-media/'+name;refreshCover();changed();}
  else insert('\n![Photo](/cockpit-media/'+name+')\n');
  dialog('media-dialog').close();
}

$<HTMLFormElement>('login-form').onsubmit=event=>{event.preventDefault();const form=event.currentTarget as HTMLFormElement;const data=new FormData(form);setText('login-error','');const submit=form.querySelector('button')!;submit.disabled=true;
  void api('/api/login','POST',{username:data.get('username'),password:data.get('password')}).then(async()=>{form.reset();await initWorkspace();}).catch(e=>setText('login-error',e.message)).finally(()=>{submit.disabled=false;});};
async function initWorkspace(){config=await api<Settings>('/api/config');$<HTMLAnchorElement>('website-link').href=config.publicOrigin;setText('brand-domain',new URL(config.publicOrigin).hostname);showWorkspace();fillCategories('noms',($<HTMLFormElement>('new-form').elements.namedItem('category') as HTMLSelectElement));await listAll();}
button('logout').onclick=action(async()=>{if(busy)return;await save();await api('/api/logout','POST',{});showLogin();});
button('new-draft').onclick=openNew;button('empty-new').onclick=openNew;
button('draft-tab').onclick=()=>{tab='drafts';renderEntries();};button('published-tab').onclick=()=>{tab='published';renderEntries();};button('offline-tab').onclick=()=>{tab='offline';renderEntries();};input('filter').oninput=renderEntries;
const newForm=$<HTMLFormElement>('new-form');
const newSection=newForm.elements.namedItem('section') as HTMLSelectElement;
const newCategory=newForm.elements.namedItem('category') as HTMLSelectElement;
newSection.onchange=()=>{fillCategories(newSection.value,newCategory);(newForm.elements.namedItem('template') as HTMLSelectElement).value=newSection.value==='noms'?'recipe':'story';};
newForm.onsubmit=e=>{e.preventDefault();void (async()=>{await save();const fields=Object.fromEntries(new FormData(newForm));draft=await api<Draft>('/api/drafts','POST',fields);dialog('new-dialog').close();setControls();tab='drafts';await listAll();})().catch(error);};
for(const el of document.querySelectorAll<HTMLButtonElement>('.close-dialog'))el.onclick=()=>el.closest('dialog')?.close();
for(const id of ['title','slug','date','description','tags','body'])$(id).addEventListener('input',()=>{
  if(id==='slug')slugManual=true;if(id==='title'&&!slugManual)input('slug').value=slugify(input('title').value);changed();
});
select('section').onchange=()=>{fillCategories(select('section').value,select('category'));changed();};select('category').onchange=changed;
button('save').onclick=action(save);button('build').onclick=action(()=>runBuild('preview'));button('publish').onclick=action(()=>runBuild('publish'));button('visibility').onclick=action(()=>runBuild(currentArticle()?.hidden?'restore':'unpublish'));
button('cover-pick').onclick=()=>openMedia('cover');button('add-image').onclick=()=>openMedia('body');button('cover-clear').onclick=()=>{if(draft){draft.cover='';refreshCover();changed();}};
button('add-chapter').onclick=()=>insert('\n\n## New chapter\n\n');button('bold').onclick=()=>insert('**','**');button('italic').onclick=()=>insert('*','*');button('list').onclick=()=>insert('\n- ');
button('import').onclick=()=>dialog('import-dialog').showModal();
$<HTMLFormElement>('import-form').onsubmit=e=>{e.preventDefault();const form=e.currentTarget as HTMLFormElement;
  void (async()=>{if(!draft)return;await save();draft=await api<Draft>('/api/drafts/'+draft.id+'/import','POST',{markdown:new FormData(form).get('markdown'),revision:draft.revision});form.reset();dialog('import-dialog').close();setControls();await listAll();})().catch(error);};
for(const el of document.querySelectorAll<HTMLButtonElement>('[data-mode]'))if(el.tagName==='BUTTON')el.onclick=()=>{for(const t of document.querySelectorAll<HTMLButtonElement>('.view-tabs button'))t.setAttribute('aria-pressed',String(el===t));$('writing-grid').dataset.mode=el.dataset.mode;};
button('delete-draft').onclick=action(async()=>{if(!draft||!confirm('Discard this private draft? Published content remains unchanged.'))return;await save();await api('/api/drafts/'+draft.id,'DELETE');draft=undefined;dirty=false;$('editor').hidden=true;$('empty').hidden=false;await listAll();});
button('media-immich').onclick=()=>setMediaTab('immich');button('media-local').onclick=()=>setMediaTab('local');button('media-search-button').onclick=()=>{mediaPage=1;void loadMedia().catch(error);};input('media-search').onkeydown=e=>{if(e.key==='Enter'){mediaPage=1;void loadMedia().catch(error);}};
button('media-prev').onclick=()=>{if(mediaPage>1){mediaPage--;void loadMedia().catch(error);}};button('media-next').onclick=()=>{if(mediaNext){mediaPage++;void loadMedia().catch(error);}};
input('file-upload').onchange=action(async()=>{const file=input('file-upload').files?.[0];if(file){await importMedia('upload',file);input('file-upload').value='';}});
window.addEventListener('beforeunload',e=>{if(dirty||busy){e.preventDefault();e.returnValue='';}});
void api<{authenticated:boolean}>('/api/session').then(r=>r.authenticated?initWorkspace():showLogin()).catch(e=>{showLogin();error(e);});
