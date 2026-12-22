import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, lstat, readFile, realpath, rename, rm, chmod } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertDir, atomicWrite, ClientError, DraftStore, type Draft, mediaName, serializeDraft, setArticleVisibility } from './content.js';

export type BuildMode = 'preview'|'publish'|'unpublish'|'restore';
export type Job = { id:string; draftId:string; mode:BuildMode; status:'running'|'success'|'failed'; message:string; log:string; url?:string; revision?:number };
type Options = { repo:string; state:string; publishDir?:string; publicOrigin:string };
const missing = (e:unknown) => (e as NodeJS.ErrnoException).code==='ENOENT';
async function exists(p:string) { try { await lstat(p); return true; } catch(e) { if (missing(e)) return false; throw e; } }
async function safeFile(p:string) {
  const stat=await lstat(p);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size>24_000_000) throw new Error('Invalid media file.');
  return readFile(p);
}
const excluded=new Set(['node_modules','.astro','dist','.git','.env','.env.local','.env.production','.env.development','.env.test']);
async function copySource(src:string,dest:string) {
  await cp(src,dest,{recursive:true,filter:async p=>{
    const base=path.basename(p);
    if (excluded.has(base) || base.startsWith('.env.')) return false;
    if ((await lstat(p)).isSymbolicLink()) throw new Error('Unexpected symlink in source tree: '+p);
    return true;
  }});
}
async function normalizePublic(dir:string) {
  await chmod(dir,0o755);
  for(const ent of await readdir(dir,{withFileTypes:true})) {
    const file=path.join(dir,ent.name);
    if(ent.isDirectory()) await normalizePublic(file);
    else if(ent.isFile()) await chmod(file,0o644);
    else throw new Error('Unexpected non-regular file in build.');
  }
}
function makeBuild(repo:string,stage:string,log:(s:string)=>void) {
  return new Promise<void>((resolve,reject)=>{
    const child=spawn('make',['-f',path.join(repo,'makefile'),'prod-stage','APP='+path.join(stage,'app'),'DIST='+path.join(stage,'app/dist')],{
      cwd:stage,detached:true,env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:stage,LANG:'C.UTF-8',NODE_ENV:'production',ASTRO_TELEMETRY_DISABLED:'1'},stdio:['ignore','pipe','pipe']
    });
    let expired=false;
    const timeout=setTimeout(()=>{ expired=true; if(child.pid) try{process.kill(-child.pid,'SIGKILL');}catch{} },10*60_000);
    child.stdout.on('data',d=>log(String(d))); child.stderr.on('data',d=>log(String(d)));
    child.on('error',e=>{clearTimeout(timeout);reject(e);});
    child.on('close',code=>{clearTimeout(timeout); if(code===0&&!expired) resolve();else reject(new Error(expired?'Build timed out.':'Astro build failed (exit '+code+').'));});
  });
}
export class Publisher {
  readonly jobs=new Map<string,Job>();
  readonly releases=new Map<string,string>();
  private running=false;
  constructor(readonly store:DraftStore,readonly options:Options,readonly build=makeBuild){}
  get busy(){return this.running;}
  async init(){await assertDir(path.join(this.options.state,'builds'),true);}
  start(draft:Draft, mode:BuildMode) {
    if(this.running) throw new ClientError(409,'Another build is running.');
    if(mode!=='preview'&&!this.options.publishDir) throw new ClientError(403,'Publishing is not enabled on this server.');
    const visibility=mode==='unpublish'||mode==='restore';
    if(visibility&&!draft.source) throw new ClientError(400,'This draft has no published article.');
    const prepared=visibility?undefined:serializeDraft(draft);
    this.running=true;
    const j:Job={id:randomUUID(),draftId:draft.id,mode,status:'running',message:'Preparing isolated Astro build…',log:''};
    this.jobs.set(j.id,j);
    // Keep a small history; preview artifacts are removed when replaced.
    void this.run(j,draft,prepared);
    return j;
  }
  private async run(j:Job,draft:Draft,prepared:ReturnType<typeof serializeDraft>|undefined) {
    const {repo,state}=this.options;
    let stage:string|undefined, retain=false;
    let outcome:'success'|'failed'='failed';
    try {
      // Check conflicts before building, and again immediately before deployment.
      const target=await this.store.target(draft);
      // Visibility changes operate on the original article, not the editor's draft.
      // No new draft text or images become public as a side effect of restoring a post.
      const serialized=prepared??{markdown:setArticleVisibility(target.old!,j.mode==='unpublish'),media:[]};
      stage=await mkdtemp(path.join(state,'builds','build-'));
      await copySource(path.join(repo,'app'),path.join(stage,'app'));
      await copySource(path.join(repo,'scripts'),path.join(stage,'scripts'));
      // Copy installed dependencies (reflink when supported). Astro/Vite cannot reliably build with external node_modules symlinks.
      // Never install packages in response to a web request.
      for(const location of ['node_modules','app/node_modules']) {
        const original=path.join(repo,location);
        if(await exists(original)) await cp(await realpath(original),path.join(stage,location),{recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE});
      }
      const relative=path.relative(repo,target.file);
      await atomicWrite(path.join(stage,relative),serialized.markdown,0o644);
      const stageMedia=await assertDir(path.join(stage,'app/public/cockpit-media'),true);
      const publicMedia=path.join(repo,'app/public/cockpit-media');
      const stagedNew=new Map<string,Buffer>();
      for(const name of serialized.media) {
        mediaName(name);
        if(draft.media.includes(name)) {
          const content=await safeFile(path.join(await assertDir(path.join(this.store.dir(draft.id),'media')),name));
          const dest=path.join(publicMedia,name);
          if(await exists(dest)) {
            const old=await safeFile(dest);
            if(!old.equals(content)) throw new Error('Media name collision.');
          } else stagedNew.set(name,content);
          await atomicWrite(path.join(stageMedia,name),content,0o644);
        } else {
          await assertDir(publicMedia);
          await safeFile(path.join(publicMedia,name));
        }
      }
      j.message='Building Astro…';
      await this.build(repo,stage,s=>{j.log=(j.log+s).slice(-16000);});
      await rename(await assertDir(path.join(stage,'app/dist')),path.join(stage,'release'));
      const release=await assertDir(path.join(stage,'release'));
      // The slug is the public route, not necessarily the filename of legacy posts.
      const article=path.join(release,draft.section,draft.category,draft.slug,'index.html');
      if(j.mode==='unpublish') {
        if(await exists(article)) throw new Error('Offline article is still present in the Astro build. Nothing deployed.');
      } else if(!(await exists(article))||!(await lstat(article)).isFile()) throw new Error('Expected article not generated by Astro.');
      if(j.mode==='preview') {
        outcome='success'; j.message='Preview ready. Static preview (scripts disabled).';
        j.url='/preview/'+j.id+'/'+draft.section+'/'+draft.category+'/'+draft.slug+'/';
        this.releases.set(j.id,release); retain=true;
        for(const [id,p] of [...this.releases]) if(id!==j.id) {this.releases.delete(id);await rm(path.dirname(p),{recursive:true,force:true});}
      } else {
        j.message='Deploying verified release…';
        // Never publish changes made by another editor/build since starting.
        const checked=await this.store.target(draft);
        if(checked.old!==target.old) throw new ClientError(409,'Published content changed during build.');
        await this.deploy(release,checked,draft,serialized.markdown,stagedNew,publicMedia);
        outcome='success'; j.message=j.mode==='unpublish'?'Article is offline. The source and draft are retained.':j.mode==='restore'?'Article restored.':'Published successfully.';
        if(j.mode!=='unpublish') j.url=this.options.publicOrigin+'/'+draft.section+'/'+draft.category+'/'+draft.slug+'/';
        try { await this.store.published(draft,serialized.markdown); j.revision=draft.revision; }
        catch { j.message='Published, but saving the new draft revision failed. Reopen the published article before further changes.'; }
      }
    } catch(e) {
      outcome='failed';j.message=e instanceof Error?e.message:'Build failed.';
    } finally {
      if(stage&&!retain) await rm(stage,{recursive:true,force:true}).catch(()=>{});
      for(const [id,job] of this.jobs) if(this.jobs.size>30&&job.status!=='running'&&!this.releases.has(id)) this.jobs.delete(id);
      this.running=false; j.status=outcome;
    }
  }
  private async deploy(release:string,target:{file:string;old?:string},draft:Draft,markdown:string,newMedia:Map<string,Buffer>,publicMedia:string) {
    const live=await assertDir(this.options.publishDir!);
    const parent=await assertDir(path.dirname(live));
    // Keep release on the same filesystem as the live document root.
    const next=await mkdtemp(path.join(parent,'.cockpit-next-'));
    const previous=path.join(parent,'.cockpit-previous-'+randomUUID());
    const written:string[]=[];
    let sourceWritten=false,oldMoved=false,activated=false;
    try {
      await copySource(release,next); await normalizePublic(next);
      await assertDir(publicMedia);
      for(const [name,bytes] of newMedia) {
        const dest=path.join(publicMedia,name);
        if(await exists(dest)) throw new Error('Media changed during build.');
        await atomicWrite(dest,bytes,0o644);written.push(dest);
      }
      await atomicWrite(target.file,markdown,0o644);sourceWritten=true;
      // Preserve current release; two renames on one filesystem, brief gap possible.
      await rename(live,previous);oldMoved=true;
      await rename(next,live);activated=true;
    } catch(e) {
      if(oldMoved&&!activated) await rename(previous,live);
      if(sourceWritten) {if(target.old===undefined) await rm(target.file);else await atomicWrite(target.file,target.old,0o644);}
      for(const file of written) await rm(file,{force:true});
      await rm(next,{recursive:true,force:true});
      throw e;
    }
    // Previous public release retained for manual rollback; clean up only our old release dirs (keep latest).
    // No removal of unrecognized directories. Failure to clean up must not undo a successful deployment.
    try {
      const entries=await readdir(parent,{withFileTypes:true});
      for(const entry of entries) if(entry.isDirectory()&&entry.name.startsWith('.cockpit-previous-')&&path.join(parent,entry.name)!==previous&&/^[0-9a-f-]{36}$/i.test(entry.name.slice('.cockpit-previous-'.length))) {
        await rm(path.join(parent,entry.name),{recursive:true,force:true});
      }
    } catch { /* cleanup can be done by administrator */ }
  }
}
