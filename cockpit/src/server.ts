import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { assertDir, categories, categoryPair, checkFields, ClientError, DraftStore, importMarkdown, initialFields, listPublished, mediaName, previewMarkdown, serializeDraft, templates, UUID } from './content.js';
import { Immich, toWebP } from './immich.js';
import { Publisher } from './publisher.js';

type Config = { repo:string; state:string; origin:string; publicOrigin:string; username:string; passwordHash:string; port:number; publishDir?:string; immichUrl?:string; immichKey?:string };
const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const STATIC=path.join(ROOT,'public');
const derive=(password:string,salt:Buffer)=>new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,{N:32768,r:8,p:3,maxmem:64*1024*1024},(err,key)=>err?reject(err):resolve(key)));
const SESSION_MS=12*60*60*1000;
const LIMIT=24*1024*1024;
function record(x:unknown) { if(!x||typeof x!=='object'||Array.isArray(x))throw new ClientError(400,'JSON object required.'); return x as Record<string,unknown>; }
function required(s:unknown,max=200) { if(typeof s!=='string'||s.length>max||s.includes('\0'))throw new ClientError(400,'Invalid value.');return s; }
function pathConfig(value:string) { if(!path.isAbsolute(value))throw new Error('Configured paths must be absolute.');return path.resolve(value); }
function originConfig(value:string, local=false) {
  const u=new URL(value);
  if(u.origin!==value.replace(/\/$/,'') || (u.protocol!=='https:'&&!(local&&u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname))))throw new Error('Use an HTTPS origin (HTTP only for localhost development).');
  return u.origin;
}
export function configFromEnv(env=process.env):Config {
  if(!env.COCKPIT_PASSWORD_HASH||!env.COCKPIT_USERNAME||!env.COCKPIT_REPO||!env.COCKPIT_STATE||!env.COCKPIT_ORIGIN)throw new Error('Configure COCKPIT_REPO, COCKPIT_STATE, COCKPIT_ORIGIN, COCKPIT_USERNAME and COCKPIT_PASSWORD_HASH.');
  const port=Number(env.COCKPIT_PORT??4322);if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid port.');
  return {repo:pathConfig(env.COCKPIT_REPO),state:pathConfig(env.COCKPIT_STATE),origin:originConfig(env.COCKPIT_ORIGIN,true),publicOrigin:originConfig(env.COCKPIT_PUBLIC_ORIGIN??'https://foxx.pet'),username:env.COCKPIT_USERNAME,passwordHash:env.COCKPIT_PASSWORD_HASH,port,publishDir:env.COCKPIT_PUBLISH_DIR?pathConfig(env.COCKPIT_PUBLISH_DIR):undefined,immichUrl:env.COCKPIT_IMMICH_URL,immichKey:env.COCKPIT_IMMICH_KEY};
}
function validHash(value:string) {
  if(!/^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(value))throw new Error('Invalid password hash. Use npm run password.');
  const [salt,hash]=value.split(':');return {salt:Buffer.from(salt,'hex'),hash:Buffer.from(hash,'hex')};
}
function isInside(parent:string,child:string) { const relative=path.relative(parent,child);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative)); }
const mime:Record<string,string>={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.json':'application/json','.webp':'image/webp','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.svg':'image/svg+xml','.ico':'image/x-icon','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.avif':'image/avif','.mp4':'video/mp4'};
async function regular(p:string) { const s=await lstat(p);if(!s.isFile()||s.isSymbolicLink())throw new ClientError(404,'File not found.');return p; }
function security(reply:FastifyReply) {
  reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').header('Referrer-Policy','same-origin').header('X-Frame-Options','DENY')
    .header('Permissions-Policy','camera=(), microphone=(), geolocation=()').header('Cross-Origin-Resource-Policy','same-origin').header('Cross-Origin-Opener-Policy','same-origin')
    .header('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'");
}
export async function makeServer(config:Config, options:{immich?:Immich;publisher?:Publisher;logger?:boolean}={}) {
  await assertDir(config.repo);await assertDir(config.state,true);
  if(isInside(config.repo,config.state))throw new Error('State must be outside the repository.');
  if(config.publishDir){
    await assertDir(config.publishDir);
    if(isInside(config.repo,config.publishDir)||isInside(config.state,config.publishDir)||isInside(config.publishDir,config.repo)||isInside(config.publishDir,config.state))throw new Error('Invalid live document root.');
  }
  const credentials=validHash(config.passwordHash);
  const store=new DraftStore(config.repo,config.state);await store.init();
  const immich=options.immich??new Immich(config.immichUrl,config.immichKey);
  const publisher=options.publisher??new Publisher(store,config);await publisher.init();
  const app=Fastify({logger:options.logger??false,logController:new Fastify.LogController({disableRequestLogging:true}),bodyLimit:300_000,trustProxy:'127.0.0.1',requestTimeout:30000});
  await app.register(cookie);
  await app.register(rateLimit,{global:false});
  app.addContentTypeParser('application/octet-stream',{parseAs:'buffer',bodyLimit:LIMIT},(_req,body,done)=>done(null,body));
  const sessions=new Map<string,number>();
  const secure=config.origin.startsWith('https:');
  const cookieName=secure?'__Host-foxx-cockpit':'foxx-cockpit-local';
  const baseCookies={path:'/',httpOnly:true,secure,sameSite:'strict' as const};
  const allowedHost=new URL(config.origin).host;
  function authed(req:FastifyRequest) { const token=req.cookies[cookieName];if(!token)return false;const ends=sessions.get(token);if(!ends||ends<Date.now()){sessions.delete(token);return false;}return true; }
  app.addHook('onRequest',async(req,reply)=>{
    security(reply);
    if(req.headers.host!==allowedHost)throw new ClientError(421,'Wrong host.');
    if(!['GET','HEAD','OPTIONS'].includes(req.method)) {
      const sameOrigin=req.headers.origin===config.origin || (req.headers.origin===undefined && req.headers['sec-fetch-site']==='same-origin');
      if(!sameOrigin || req.headers['x-foxx-cockpit']!=='1')throw new ClientError(403,'Invalid request origin.');
    }
    const url=req.url.split('?')[0];
    const isPublic=['/','/style.css','/client.js','/api/login','/api/session'].includes(url);
    if(!isPublic&&!authed(req))throw new ClientError(401,'Login required.');
  });
  app.setErrorHandler((err,req,reply)=>{
    if(err instanceof ClientError)return reply.code(err.status).send({error:err.message});
    const status=(err as {statusCode?:number})?.statusCode;
    if(status&&status<500)return reply.code(status).send({error:status===429?'Too many attempts. Try again later.':'Invalid request.'});
    req.log.error({err:{name:err instanceof Error?err.name:'Error',message:err instanceof Error?err.message:'Unknown error'}},'Request failed');
    return reply.code(500).send({error:'Internal error; see service log.'});
  });
  let queue=Promise.resolve();
  function mutate<T>(fn:()=>Promise<T>):Promise<T> {
    const next=queue.then(async()=>{if(publisher.busy)throw new ClientError(409,'Build in progress. Try again after it completes.');return fn();});
    queue=next.then(()=>undefined,()=>undefined);return next;
  }
  app.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(path.join(STATIC,'index.html'),'utf8')));
  app.get('/style.css',async(_,reply)=>reply.type('text/css').send(await readFile(path.join(STATIC,'style.css'),'utf8')));
  app.get('/client.js',async(_,reply)=>reply.type('text/javascript').send(await readFile(path.join(ROOT,'dist/ui/client.js'),'utf8')));
  app.get('/api/session',async req=>({authenticated:authed(req)}));
  // Limit globally as well as by client: one private user, no unbounded scrypt concurrency.
  app.post('/api/login',{config:{rateLimit:{max:5,timeWindow:'1 minute',keyGenerator:()=> 'login'}}},async(req,reply)=>{
    const x=record(req.body),username=required(x.username),password=required(x.password,256);
    const candidate=await derive(password,credentials.salt);
    if(!timingSafeEqual(candidate,credentials.hash)||username!==config.username)throw new ClientError(401,'Invalid login.');
    for(const [k,v] of sessions)if(v<Date.now())sessions.delete(k);
    if(sessions.size>=20)sessions.delete(sessions.keys().next().value!);
    if(req.cookies[cookieName])sessions.delete(req.cookies[cookieName]!);
    const token=randomBytes(32).toString('base64url');sessions.set(token,Date.now()+SESSION_MS);
    reply.setCookie(cookieName,token,{...baseCookies,maxAge:SESSION_MS/1000});return {ok:true};
  });
  app.post('/api/logout',async(req,reply)=>{const existing=req.cookies[cookieName];if(existing)sessions.delete(existing);reply.clearCookie(cookieName,baseCookies);return {ok:true};});
  app.get('/api/config',async()=>({categories,templates:Object.keys(templates),immich:immich.enabled,publish:Boolean(config.publishDir),publicOrigin:config.publicOrigin}));
  app.get('/api/published',()=>listPublished(config.repo));
  app.get('/api/drafts',async()=> (await store.list()).map(({body,extra,...entry})=>entry));
  app.post('/api/drafts',async req=>mutate(async()=>{
    const x=record(req.body);const [section,category]=categoryPair(x.section,x.category);
    return store.create(initialFields(section,category,required(x.template)));
  }));
  app.post('/api/drafts/from-article',async req=>mutate(async()=>{
    const x=record(req.body);const [section,category]=categoryPair(x.section,x.category);
    return store.fromArticle(section,category,required(x.filename));
  }));
  app.get<{Params:{id:string}}>('/api/drafts/:id',req=>store.get(req.params.id));
  app.put<{Params:{id:string}}>('/api/drafts/:id',req=>mutate(()=>store.update(req.params.id,req.body)));
  app.delete<{Params:{id:string}}>('/api/drafts/:id',req=>mutate(async()=>{await store.remove(req.params.id);return {ok:true};}));
  app.post<{Params:{id:string}}>('/api/drafts/:id/import',req=>mutate(async()=>{
    const d=await store.get(req.params.id);const x=record(req.body);
    const fields=importMarkdown(required(x.markdown,150000),d);
    return store.update(d.id,{...fields,revision:x.revision});
  }));
  app.post<{Params:{id:string}}>('/api/drafts/:id/preview',async req=>{
    const draft=await store.get(req.params.id);const x=record(req.body);
    const fields=checkFields(x);return {html:previewMarkdown(fields.body,draft)};
  });
  app.get<{Querystring:{page?:string;q?:string}}>('/api/immich/search',req=>immich.search(Number(req.query.page??1),required(req.query.q??'',160)));
  app.get<{Params:{id:string}}>('/api/immich/thumbnail/:id',async(req,reply)=>{
    const result=await immich.image(req.params.id,'thumbnail');return reply.type(result.mime).send(result.buffer);
  });
  app.post<{Params:{id:string}}>('/api/drafts/:id/immich',req=>mutate(async()=>{
    await store.get(req.params.id);const x=record(req.body);
    const result=await immich.image(required(x.assetId),'preview');const media=await toWebP(result.buffer);
    return {draft:await store.addMedia(req.params.id,media.buffer,media.name),name:media.name};
  }));
  app.post<{Params:{id:string}}>('/api/drafts/:id/upload',{bodyLimit:LIMIT},req=>mutate(async()=>{
    await store.get(req.params.id);
    if(!Buffer.isBuffer(req.body))throw new ClientError(400,'Expected image data.');
    const media=await toWebP(req.body);
    return {draft:await store.addMedia(req.params.id,media.buffer,media.name),name:media.name};
  }));
  app.get<{Params:{id:string;name:string}}>('/api/drafts/:id/media/:name',async(req,reply)=>{
    const d=await store.get(req.params.id),name=mediaName(req.params.name);
    const dir=await assertDir(d.media.includes(name)?path.join(store.dir(d.id),'media'):path.join(config.repo,'app/public/cockpit-media'));
    try{return reply.type('image/webp').send(createReadStream(await regular(path.join(dir,name))));}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')throw new ClientError(404,'Media not found.');throw e;}
  });
  app.post<{Params:{id:string}}>('/api/drafts/:id/build',req=>mutate(async()=>{
    const d=await store.get(req.params.id),x=record(req.body);
    if(x.revision!==d.revision)throw new ClientError(409,'Draft changed. Reload first.');
    if(x.mode!=='preview'&&x.mode!=='publish'&&x.mode!=='unpublish'&&x.mode!=='restore')throw new ClientError(400,'Invalid build mode.');
    if(x.mode!=='preview'&&x.confirm!==true)throw new ClientError(400,'Explicit deployment confirmation required.');
    return publisher.start(d,x.mode);
  }));
  app.get<{Params:{id:string}}>('/api/jobs/:id',async req=>{
    const j=publisher.jobs.get(req.params.id);if(!j)throw new ClientError(404,'Job not found.');return j;
  });
  app.get<{Params:{id:string;'*':string}}>('/preview/:id/*',async(req,reply)=>{
    const base=publisher.releases.get(req.params.id);
    if(!base||!UUID.test(req.params.id))throw new ClientError(404,'Preview no longer available.');
    const wildcard=req.params['*']??'';
    const parts=wildcard.split('/').filter(Boolean);
    if(parts.some(x=>x==='.'||x==='..'||x.startsWith('.')||x.includes('\\')||x.includes('\0')))throw new ClientError(404,'File not found.');
    let file=path.join(base,...parts);
    try{if((await lstat(file)).isDirectory())file=path.join(file,'index.html');await regular(file);if(!isInside(base,await realpath(file)))throw new Error('Invalid path');}catch{throw new ClientError(404,'Preview file not found.');}
    const ext=path.extname(file).toLowerCase();
    if(!mime[ext]||['.js','.mjs','.json','.svg'].includes(ext)) {
      // SVG assets from the trusted site are safe as images but not as active navigations. Use CSP sandbox for all preview responses.
      if(ext!=='.svg')throw new ClientError(404,'Unsupported preview asset.');
    }
    const prefix='/preview/'+req.params.id;
    reply.header('Content-Security-Policy',"sandbox allow-same-origin; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if(ext==='.html'||ext==='.css'){
      let content=await readFile(file,'utf8');
      if(ext==='.html')content=content.replace(/(\b(?:src|href|poster)=["'])\/(?!\/)/gi,'$1'+prefix+'/').replace(/(\bsrcset=["'])([^"']+)/gi,(_m,a:string,b:string)=>a+b.replace(/(^|,\s*)\/(?!\/)/g,'$1'+prefix+'/'));
      content=content.replace(/(url\(\s*["']?)\/(?!\/)/gi,'$1'+prefix+'/');
      return reply.type(mime[ext]).send(content);
    }
    return reply.type(mime[ext]).send(createReadStream(file));
  });
  return {app,store,publisher};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const config=configFromEnv();const {app}=await makeServer(config,{logger:true});
  await app.listen({host:'127.0.0.1',port:config.port});
}
