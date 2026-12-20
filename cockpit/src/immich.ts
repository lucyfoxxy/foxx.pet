import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { ClientError, UUID } from './content.js';
const MAX_BYTES=24*1024*1024;
type Asset = { id:string; name:string; date:string };
export async function toWebP(bytes:Buffer) {
  if(!bytes.length||bytes.length>MAX_BYTES) throw new ClientError(400,'Image is empty or too large (max 24 MiB).');
  try {
    const image=sharp(bytes,{limitInputPixels:80_000_000,failOn:'error'});
    const meta=await image.metadata();
    if(!['jpeg','png','webp','heif','avif','tiff','gif'].includes(meta.format??'') || (meta.pages??1)>1) throw new Error('Unsupported or animated image.');
    // rotate from EXIF, resize, re-encode, drop metadata (sharp default).
    const buffer=await image.rotate().resize({width:1920,height:1920,fit:'inside',withoutEnlargement:true}).webp({quality:84}).toBuffer();
    return {name:randomUUID()+'.webp',buffer};
  } catch {throw new ClientError(400,'Could not decode image. Use a still JPEG, PNG or WebP.');}
}
export class Immich {
  private base?:URL;
  constructor(url?:string,readonly key?:string,readonly requester:typeof fetch=fetch){
    if(url&&key){
      const u=new URL(url);
      if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash) throw new Error('Invalid Immich URL.');
      u.pathname=u.pathname.replace(/\/$/,'').replace(/\/api$/,'')+'/api/';
      this.base=u;
    }
  }
  get enabled(){return Boolean(this.base&&this.key);}
  private async request(endpoint:string,init:RequestInit={}) {
    if(!this.base||!this.key) throw new ClientError(503,'Immich is not configured.');
    // Endpoint is constructed exclusively by methods below. Never follow redirects with the API key.
    const response=await this.requester(new URL(endpoint,this.base),{...init,headers:{'x-api-key':this.key,...init.headers},redirect:'error',signal:AbortSignal.timeout(20000)});
    if(!response.ok) throw new ClientError(502,'Immich request failed (HTTP '+response.status+'). Check API key permissions.');
    return response;
  }
  async search(page:number, filename:string):Promise<{items:Asset[];next:boolean}>{
    if(!Number.isInteger(page)||page<1||page>10000||filename.length>160)throw new ClientError(400,'Invalid media search.');
    const response=await this.request('search/metadata',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({page,size:40,type:'IMAGE',visibility:'timeline',withExif:false,order:'desc',...(filename?{originalFileName:filename}:{})})});
    const result=await response.json() as {assets?:{items?:Array<Record<string,unknown>>;nextPage?:unknown}};
    if(!Array.isArray(result.assets?.items))throw new ClientError(502,'Unexpected Immich search result.');
    const items=result.assets.items.filter(a=>typeof a.id==='string'&&UUID.test(a.id)).map(a=>({id:a.id as string,name:String(a.originalFileName??'Photo').slice(0,200),date:String(a.fileCreatedAt??'').slice(0,10)}));
    return {items,next:Boolean(result.assets.nextPage)};
  }
  async image(id:string, size:'thumbnail'|'preview') {
    if(!UUID.test(id))throw new ClientError(400,'Invalid Immich asset ID.');
    const r=await this.request('assets/'+id+'/thumbnail?size='+size);
    const mime=r.headers.get('content-type')?.split(';')[0];
    if(!mime||!['image/jpeg','image/webp','image/png'].includes(mime))throw new ClientError(502,'Unexpected Immich image format.');
    if(Number(r.headers.get('content-length'))>MAX_BYTES)throw new ClientError(413,'Immich image too large.');
    const reader=r.body?.getReader();
    if(!reader)throw new ClientError(502,'Empty Immich image.');
    const chunks:Buffer[]=[];let total=0;
    try{
      while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_BYTES)throw new ClientError(413,'Immich image too large.');chunks.push(Buffer.from(value));}
    }finally{await reader.cancel().catch(()=>{});}
    return {buffer:Buffer.concat(chunks),mime};
  }
}
