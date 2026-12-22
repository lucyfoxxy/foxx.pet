import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import sharp from 'sharp';
import { makeServer } from '../dist/server.js';
import { categories, DraftStore, prepareBody, serializeDraft, splitMarkdown, setArticleVisibility } from '../dist/content.js';
import { Publisher } from '../dist/publisher.js';
import { Immich, toWebP } from '../dist/immich.js';

const origin='https://cockpit.foxx.pet',host='cockpit.foxx.pet',password='private-test-password-only';
async function fixture() {
  const temp=await mkdtemp(path.join(tmpdir(),'foxx-test-')),repo=path.join(temp,'repo'),state=path.join(temp,'state'),live=path.join(temp,'web','public');
  for(const [section,cats] of Object.entries(categories))for(const cat of cats)await mkdir(path.join(repo,'app/src/content/blog',section,cat),{recursive:true});
  await mkdir(path.join(repo,'app/public/cockpit-media'),{recursive:true});await mkdir(path.join(repo,'scripts'));await mkdir(live,{recursive:true});
  await writeFile(path.join(repo,'makefile'),'# test');await writeFile(path.join(live,'index.html'),'old website');
  const salt=randomBytes(16),config={repo,state,publishDir:live,origin,publicOrigin:'https://foxx.pet',username:'lucy',passwordHash:salt.toString('hex')+':'+scryptSync(password,salt,64,{N:32768,r:8,p:3,maxmem:64*1024*1024}).toString('hex'),port:4322};
  return {temp,repo,state,live,config};
}
async function waitJob(app,headers,id) {
  for(let i=0;i<200;i++){
    const response=await app.inject({method:'GET',url:'/api/jobs/'+id,headers});const j=response.json();
    if(j.status!=='running')return j;
    await new Promise(r=>setTimeout(r,25));
  }
  throw new Error('Job timeout');
}
test('chapter generation and unsafe Markdown validation',()=>{
  const text='Intro.\n\n## Zutaten & Tipps {#old-anchor}\n\n- Flour\n\n### Detail\n\n## Zutaten & Tipps\n\n```html\n<p>literal code</p>\n```';
  const p=prepareBody(text);
  assert.deepEqual(p.chapters.map(c=>c.slug),['overview','zutaten--tipps','zutaten--tipps-1']);
  assert.ok(!p.body.includes('{#old-anchor}'));
  assert.ok(p.body.includes('<p>literal code</p>'));
  assert.throws(()=>prepareBody('## Hello\n<script>alert(1)</script>'),/Raw HTML/);
  assert.throws(()=>prepareBody('## Hello\n![photo](https://example.com/image.jpg)'),/media picker/);
});
test('visibility preserves legacy Markdown body and metadata',()=>{
  const text='---\r\n# a comment\r\ntitle: Old title\r\ncustom: keep\r\n---\r\n\r\n## Legacy\r\n<img src="x">\r\n';
  const offline=setArticleVisibility(text,true);
  assert.match(offline,/hidden: true\r\n/);
  assert.equal(offline.slice(offline.indexOf('\r\n---\r\n')),text.slice(text.indexOf('\r\n---\r\n')));
  assert.equal(splitMarkdown(offline).meta.custom,'keep');
  const online=setArticleVisibility(offline,false);
  assert.equal(splitMarkdown(online).meta.hidden,undefined);
  assert.equal(splitMarkdown(online).body,splitMarkdown(text).body);
});
test('auth, private drafts, conflict checks, media conversion, preview and explicit publish transaction',async t=>{
  const f=await fixture();t.after(()=>rm(f.temp,{recursive:true,force:true}));
  const store=new DraftStore(f.repo,f.state);
  let failBuild=false, forceHiddenRoute=false;
  const publisher=new Publisher(store,f.config,async(_repo,stage,log)=>{
    if(failBuild)throw new Error('simulated build failure');
    const base=path.join(stage,'app/src/content/blog/noms/baking');
    const text=await readFile(path.join(base,'fox-bread.md'),'utf8');
    assert.ok(text.includes('chapters:'));assert.deepEqual(await readdir(base),['fox-bread.md']);
    const route=path.join(stage,'app/dist/noms/baking/fox-bread');
    await mkdir(path.join(stage,'app/dist'),{recursive:true});
    if(!splitMarkdown(text).meta.hidden||forceHiddenRoute){await mkdir(route,{recursive:true});
      await writeFile(path.join(route,'index.html'),'<html><link href="/_astro/app.css"><h1>Fox bread</h1></html>');}
    await writeFile(path.join(stage,'app/dist/index.html'),'new website');log('test build completed');
  });
  const {app}=await makeServer(f.config,{publisher});t.after(()=>app.close());
  const h={host,origin,'x-foxx-cockpit':'1'};
  assert.equal((await app.inject({url:'/api/drafts',headers:h})).statusCode,401);
  assert.equal((await app.inject({url:'/',headers:{host:'evil.invalid'}})).statusCode,421);
  assert.equal((await app.inject({method:'POST',url:'/api/login',headers:{host,origin:'https://evil.invalid'},payload:{username:'lucy',password}})).statusCode,403);
  const login=await app.inject({method:'POST',url:'/api/login',headers:h,payload:{username:'lucy',password}});
  assert.equal(login.statusCode,200);assert.match(login.headers['set-cookie'],/Secure/);assert.match(login.headers['set-cookie'],/HttpOnly/);assert.match(login.headers['set-cookie'],/SameSite=Strict/);
  h.cookie=login.headers['set-cookie'].split(';')[0];
  const req=(method,url,payload,headers=h)=>app.inject({method,url,payload,headers});
  assert.equal((await req('POST','/api/drafts',{section:'..',category:'baking',template:'recipe'})).statusCode,400);
  const draft=(await req('POST','/api/drafts',{section:'noms',category:'baking',template:'recipe'})).json();
  const other=(await req('POST','/api/drafts',{section:'tails',category:'cosmic-foxes',template:'story'})).json();
  let d=(await req('PUT','/api/drafts/'+draft.id,{...draft,title:'Fox bread',slug:'fox-bread',body:'## Zutaten\n\n- Mehl\n\n## Backen\n\nMix.'})).json();
  assert.equal(d.revision,2);
  assert.equal((await req('PUT','/api/drafts/'+draft.id,{...draft,title:'conflict'})).statusCode,409);
  assert.equal((await req('PUT','/api/drafts/'+draft.id,{...d,title:'bad',slug:'../x'})).statusCode,400);
  assert.equal((await req('DELETE','/api/drafts/'+other.id,undefined,{host,origin:'https://evil.invalid',cookie:h.cookie})).statusCode,403);
  const raw=await sharp({create:{width:10,height:10,channels:3,background:'#9871de'}}).png().toBuffer();
  const upload=await req('POST','/api/drafts/'+d.id+'/upload',raw,{...h,'content-type':'application/octet-stream'});
  assert.equal(upload.statusCode,200,upload.body);const result=upload.json();d=result.draft;
  assert.equal((await req('GET','/api/drafts/'+d.id+'/media/'+result.name)).statusCode,200);
  assert.equal((await app.inject({url:'/api/drafts/'+d.id+'/media/'+result.name,headers:{host}})).statusCode,401);
  d=(await req('PUT','/api/drafts/'+d.id,{...d,cover:'/cockpit-media/'+result.name})).json();
  assert.equal((await req('POST','/api/drafts/'+d.id+'/build',{mode:'publish',revision:d.revision})).statusCode,400);
  assert.equal((await readdir(path.join(f.repo,'app/src/content/blog/noms/baking'))).length,0);
  const preview=(await req('POST','/api/drafts/'+d.id+'/build',{mode:'preview',revision:d.revision})).json();
  const p=await waitJob(app,h,preview.id);assert.equal(p.status,'success',JSON.stringify(p));
  assert.equal((await app.inject({url:p.url,headers:{host}})).statusCode,401);
  const html=await req('GET',p.url);assert.equal(html.statusCode,200);assert.match(html.body,/\/preview\//);assert.match(html.headers['content-security-policy'],/sandbox/);
  assert.equal(await readFile(path.join(f.live,'index.html'),'utf8'),'old website');
  failBuild=true;
  const failed=(await req('POST','/api/drafts/'+d.id+'/build',{mode:'publish',revision:d.revision,confirm:true})).json();
  assert.equal((await waitJob(app,h,failed.id)).status,'failed');
  assert.equal(await readFile(path.join(f.live,'index.html'),'utf8'),'old website');
  assert.equal((await readdir(path.join(f.repo,'app/src/content/blog/noms/baking'))).length,0);
  failBuild=false;
  const build=(await req('POST','/api/drafts/'+d.id+'/build',{mode:'publish',revision:d.revision,confirm:true})).json();
  const fin=await waitJob(app,h,build.id);assert.equal(fin.status,'success',JSON.stringify(fin));
  assert.equal(await readFile(path.join(f.live,'index.html'),'utf8'),'new website');
  assert.match(await readFile(path.join(f.repo,'app/src/content/blog/noms/baking/fox-bread.md'),'utf8'),/cover: \/cockpit-media\//);
  assert.equal((await readdir(path.join(f.repo,'app/src/content/blog/tails/cosmic-foxes'))).length,0);
  assert.ok((await readdir(path.dirname(f.live))).some(name=>name.startsWith('.cockpit-previous-')));
  const file=path.join(f.repo,'app/src/content/blog/noms/baking/fox-bread.md'),original=await readFile(file,'utf8');
  d=(await req('GET','/api/drafts/'+d.id)).json();
  d=(await req('PUT','/api/drafts/'+d.id,{...d,body:'## Private edits\nNot yet published.'})).json();
  const visibility=async(mode,confirm=true)=>req('POST','/api/drafts/'+d.id+'/build',{mode,revision:d.revision,confirm});
  assert.equal((await visibility('unpublish',false)).statusCode,400);
  assert.equal((await req('POST','/api/drafts/'+other.id+'/build',{mode:'unpublish',revision:other.revision,confirm:true})).statusCode,400);
  forceHiddenRoute=true;
  const rejected=(await visibility('unpublish')).json();
  assert.match((await waitJob(app,h,rejected.id)).message,/still present/);
  assert.equal(await readFile(file,'utf8'),original);
  forceHiddenRoute=false;
  const hidden=(await visibility('unpublish')).json();
  assert.equal((await waitJob(app,h,hidden.id)).status,'success');
  assert.equal(splitMarkdown(await readFile(file,'utf8')).meta.hidden,true);
  assert.equal(splitMarkdown(await readFile(file,'utf8')).body,splitMarkdown(original).body);
  await assert.rejects(readFile(path.join(f.live,'noms/baking/fox-bread/index.html')),/ENOENT/);
  assert.equal((await req('GET','/api/published')).json()[0].hidden,true);
  d=(await req('GET','/api/drafts/'+d.id)).json();
  assert.equal(d.body,'## Private edits\nNot yet published.');
  const restored=(await visibility('restore')).json();
  assert.equal((await waitJob(app,h,restored.id)).status,'success');
  assert.equal(splitMarkdown(await readFile(file,'utf8')).meta.hidden,undefined);
  assert.equal(splitMarkdown(await readFile(file,'utf8')).body,splitMarkdown(original).body);
  assert.equal((await req('GET','/api/published')).json()[0].hidden,false);
  assert.match(await readFile(path.join(f.live,'noms/baking/fox-bread/index.html'),'utf8'),/Fox bread/);
  assert.equal((await req('GET','/api/drafts/'+d.id)).json().body,'## Private edits\nNot yet published.');

});
test('Immich proxy only uses fixed read endpoints, rejects redirects and strips extra metadata',async()=>{
  const id='aa001122-3344-5566-7788-99aabbccddee',calls=[];
  const raw=await sharp({create:{width:10,height:10,channels:3,background:'red'}}).jpeg().withMetadata().toBuffer();
  const immich=new Immich('http://127.0.0.1:2283','fake-key',async(url,init)=>{
    calls.push({url:String(url),init});
    if(String(url).includes('search'))return Response.json({assets:{items:[{id,originalFileName:'a.jpg',fileCreatedAt:'2026-12-20',exifInfo:{latitude:123},ownerId:'private'}],nextPage:null}});
    return new Response(raw,{headers:{'content-type':'image/jpeg'}});
  });
  const r=await immich.search(1,'');assert.deepEqual(r.items,[{id,name:'a.jpg',date:'2026-12-20'}]);
  const image=await immich.image(id,'preview');const converted=await toWebP(image.buffer);const metadata=await sharp(converted.buffer).metadata();
  assert.equal(metadata.format,'webp');assert.equal(metadata.exif,undefined);
  assert.ok(calls.every(c=>c.init.redirect==='error'&&c.init.headers['x-api-key']==='fake-key'));
  await assert.rejects(immich.image('../../anything','preview'),/Invalid Immich asset ID/);
});
