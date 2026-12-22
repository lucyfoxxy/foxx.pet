import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, lstat, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import MarkdownIt from 'markdown-it';
import GithubSlugger from 'github-slugger';

export const categories = {
  noms: ['baking', 'cooking'],
  tails: ['lucys-journeys', 'live-and-love', 'cosmic-foxes'],
} as const;
export type Section = keyof typeof categories;
export type Source = { section: Section; category: string; filename: string; hash: string };
export type Fields = { section: Section; category: string; title: string; slug: string; description: string; date: string; tags: string[]; body: string; cover: string };
export type Draft = Fields & { id: string; revision: number; updated: string; media: string[]; source?: Source; extra?: Record<string, unknown> };
export type Published = { section: Section; category: string; filename: string; title: string; slug: string; date: string; hidden?: boolean; error?: string };
export type Chapter = { title: string; slug: string };
export const MAX_BODY = 150_000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MEDIA = /^[0-9a-f-]{36}\.webp$/;
const SEGMENT = /^[a-z0-9][a-z0-9-]{0,119}$/;
const FILE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,150}\.md$/;
const md = new MarkdownIt({ html: true, linkify: false });
const safeMarkdown = new MarkdownIt({ html: false, linkify: false });
export class ClientError extends Error { constructor(public status: number, message: string) { super(message); } }
const fail = (message: string): never => { throw new ClientError(400, message); };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(new Date());
export function slugify(s: string) {
  return s.toLowerCase().replace(/ä/g,'ae').replace(/ö/g,'oe').replace(/ü/g,'ue').replace(/ß/g,'ss').normalize('NFKD').replace(/\p{M}/gu,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,120).replace(/-+$/,'');
}
function obj(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Expected an object.');
  return input as Record<string, unknown>;
}
function str(x: unknown, max: number, label: string) {
  if (typeof x !== 'string' || x.length > max || x.includes('\0')) fail('Invalid ' + label + '.');
  return x as string;
}
export function categoryPair(section: unknown, category: unknown): [Section, string] {
  if (typeof section !== 'string' || !Object.hasOwn(categories, section) || typeof category !== 'string' || !(categories[section as Section] as readonly string[]).includes(category)) fail('Unknown section/category.');
  return [section as Section, category as string];
}
export function mediaName(name: string) {
  if (!MEDIA.test(name) || !UUID.test(name.slice(0,-5))) fail('Invalid media reference.');
  return name;
}
export function idName(id: string) {
  if (!UUID.test(id)) fail('Invalid draft ID.');
  return id;
}
export function filenameName(name: string) {
  if (!FILE.test(name)) fail('Invalid article filename.');
  return name;
}
export function checkFields(input: unknown, publish = false): Fields {
  const x = obj(input);
  const [section, category] = categoryPair(x.section, x.category);
  const title = str(x.title, 180, 'title').trim();
  const slug = str(x.slug, 120, 'slug').trim();
  if (slug && !SEGMENT.test(slug)) fail('Slug must contain only lowercase letters, digits and hyphens.');
  const description = str(x.description, 1000, 'description').trim();
  const date = str(x.date, 10, 'date');
  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0,10) === date;
  if (!dateValid) fail('Invalid date.');
  if (!Array.isArray(x.tags) || x.tags.length > 30) fail('Invalid tags.');
  const tags = [...new Set((x.tags as unknown[]).map(t => str(t, 80, 'tag').trim()).filter(Boolean))];
  const body = str(x.body, MAX_BODY, 'Markdown');
  const cover = str(x.cover, 500, 'cover').trim();
  if (cover && !/^\/cockpit-media\/[0-9a-f-]{36}\.webp$/.test(cover) && !/^https:\/\/[^\s]+$/i.test(cover) && !/^\/[A-Za-z0-9_./%-]+$/.test(cover)) fail('Invalid cover path.');
  if (publish && (!title || !slug || !body.trim())) fail('Title, slug and content are required.');
  return { section, category, title, slug, description, date, tags, body, cover };
}

export const templates: Record<string, string> = {
  blank: '',
  recipe: '## Zutaten\n\n- \n\n## Zubereitung\n\n1. \n\n## Tipps & Varianten\n\n',
  story: '## Einleitung\n\n\n## Geschichte\n\n',
  diy: '## Materialien\n\n- \n\n## Vorbereitung\n\n\n## Umsetzung\n\n\n## Ergebnis\n\n',
};
export function initialFields(section: Section = 'noms', category = 'baking', template = 'recipe'): Fields {
  categoryPair(section, category);
  if (!Object.hasOwn(templates, template)) fail('Unknown template.');
  return { section, category, title:'', slug:'', description:'', date:today(), tags:[], body:templates[template], cover:'' };
}
export function splitMarkdown(text: string): { meta: Record<string, unknown>; body: string } {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!clean.startsWith('---\n')) return { meta:{}, body:clean };
  const end = clean.indexOf('\n---\n',4);
  if (end < 0) fail('Unclosed YAML frontmatter.');
  const meta = YAML.parse(clean.slice(4,end), { maxAliasCount:0, schema:'core' }) ?? {};
  return { meta:obj(meta), body:clean.slice(end+5).replace(/^\n/,'') };
}
// Edit only the visibility flag of the existing published Markdown.
// Preserve the body, metadata not represented in the editor, and original line endings.
export function setArticleVisibility(text: string, hidden: boolean): string {
  const {meta}=splitMarkdown(text);
  if ((meta.hidden===true)===hidden) throw new ClientError(409,hidden?'Article is already offline.':'Article is already online.');
  const match=/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text);
  if(!match) throw new ClientError(400,'Article must have YAML frontmatter.');
  const doc=YAML.parseDocument(match[2],{schema:'core'});
  if(doc.errors.length) throw new ClientError(400,'Invalid frontmatter.');
  if(hidden) doc.set('hidden',true); else doc.delete('hidden');
  const newline=match[1].endsWith('\r\n')?'\r\n':'\n';
  const yaml=doc.toString({lineWidth:0}).trimEnd().replace(/\r?\n/g,newline);
  return match[1]+yaml+match[3]+text.slice(match[0].length);
}
const asStr = (v: unknown) => typeof v === 'string' ? v : '';
export function importMarkdown(text: string, fallback: Fields): Fields {
  const {meta,body} = splitMarkdown(str(text,MAX_BODY,'import'));
  const section = meta.section ?? fallback.section;
  const category = meta.category ?? fallback.category;
  const title = asStr(meta.title) || fallback.title;
  return checkFields({ section,category,title,slug: asStr(meta.slug) || fallback.slug || slugify(title),
    description:asStr(meta.description) || fallback.description, date:asStr(meta.date) || fallback.date,
    tags:Array.isArray(meta.tags) ? meta.tags : fallback.tags, body, cover:asStr(meta.cover) || fallback.cover });
}

function walkTokens(tokens: ReturnType<typeof md.parse>, visit: (t: typeof tokens[number]) => void) {
  for (const t of tokens) { visit(t); if (t.children) walkTokens(t.children, visit); }
}
function headingText(token: ReturnType<typeof md.parse>[number]) {
  return token.children?.map(t => ['text','code_inline','image'].includes(t.type) ? t.content : t.type === 'softbreak' ? ' ' : '').join('') || token.content;
}
function cleanLegacyAnchors(body: string) {
  // Only top-level Markdown headings; leave code fences and literal text alone.
  const lines = body.split('\n');
  const tokens = md.parse(body,{});
  for (const t of tokens) if (t.type === 'heading_open' && t.level === 0 && t.map && /^\s*#{1,6}\s/.test(lines[t.map[0]])) {
    lines[t.map[0]] = lines[t.map[0]].replace(/\s+\{#[^}\s]+\}\s*(#{1,6}\s*)?$/, '$1');
  }
  return lines.join('\n');
}
export function prepareBody(input: string): { body: string; chapters: Chapter[]; media: string[] } {
  let body = cleanLegacyAnchors(input.replace(/\r\n/g,'\n').trim());
  let tokens = md.parse(body,{});
  const first = tokens.find(t => t.type === 'heading_open' && t.tag === 'h2' && t.level === 0);
  if (!first || (first.map && first.map[0] > 0 && body.split('\n').slice(0,first.map[0]).join('\n').trim())) {
    body = '## ' + (first ? 'Overview' : 'Content') + '\n\n' + body;
    tokens = md.parse(body,{});
  }
  const slugger = new GithubSlugger();
  const chapters: Chapter[] = [];
  const media = new Set<string>();
  walkTokens(tokens, t => {
    if (t.type === 'html_block' || t.type === 'html_inline') fail('Raw HTML is not supported in published Markdown. Use Markdown syntax.');
    if (t.type === 'image') {
      const src = t.attrGet('src') ?? '';
      if (!src.startsWith('/cockpit-media/')) fail('Use images from the media picker or upload.');
      media.add(mediaName(src.slice('/cockpit-media/'.length)));
    }
  });
  for (let i=0; i<tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'heading_open') continue;
    const title = headingText(tokens[i+1]).trim();
    const id = slugger.slug(title);
    if (t.tag === 'h2' && t.level === 0) {
      if (!id || !title) fail('Chapter headings must not be empty.');
      chapters.push({ title, slug:id });
    }
  }
  if (!chapters.length) fail('No chapter headings found.');
  return { body:body+'\n',chapters,media:[...media] };
}
export function serializeDraft(draft: Draft) {
  const fields = checkFields(draft,true);
  const prepared = prepareBody(fields.body);
  const meta = { ...draft.extra, type:'article', section:fields.section, category:fields.category, title:fields.title, slug:fields.slug,
    description:fields.description, date:fields.date, tags:fields.tags, cover:fields.cover || undefined, chapters:prepared.chapters };
  const media = [...prepared.media];
  if (fields.cover.startsWith('/cockpit-media/')) media.push(mediaName(fields.cover.slice('/cockpit-media/'.length)));
  return { markdown:'---\n'+YAML.stringify(meta,{lineWidth:0})+'---\n\n'+prepared.body, media:[...new Set(media)], chapters:prepared.chapters };
}
export function previewMarkdown(body: string, draft: Draft) {
  // HTML escaped, no remote images/active links, only draft-owned or published derivatives.
  const renderer = safeMarkdown.renderer;
  renderer.rules.image = (tokens,idx) => {
    const token=tokens[idx];
    const src=token.attrGet('src') ?? '';
    const name=src.startsWith('/cockpit-media/') ? src.slice('/cockpit-media/'.length) : '';
    if (!MEDIA.test(name)) return '<span>[Bild – nur lokale Medien in der Vorschau]</span>';
    return '<img alt="'+safeMarkdown.utils.escapeHtml(token.content)+'" src="/api/drafts/'+draft.id+'/media/'+name+'">';
  };
  renderer.rules.link_open = () => '<span class="preview-link">';
  renderer.rules.link_close = () => '</span>';
  return safeMarkdown.render(cleanLegacyAnchors(body));
}

export async function assertDir(dir: string, create = false) {
  if (create) await mkdir(dir,{recursive:true});
  if ((await realpath(dir)) !== path.resolve(dir) || !(await lstat(dir)).isDirectory()) throw new Error('Unsafe or missing directory: '+dir);
  return dir;
}
export async function readRegular(file: string) {
  const s = await lstat(file);
  if (!s.isFile() || s.isSymbolicLink() || s.size > 2_000_000) throw new ClientError(400,'Unsafe or oversized file.');
  return readFile(file,'utf8');
}
export async function atomicWrite(file: string, data: string | Buffer, mode = 0o600) {
  await assertDir(path.dirname(file));
  const tmp = file+'.tmp-'+randomUUID();
  try { await writeFile(tmp,data,{mode,flag:'wx'}); await rename(tmp,file); }
  finally { await rm(tmp,{force:true}); }
}
export async function articleDir(repo: string, section: Section, category: string) {
  categoryPair(section,category);
  return assertDir(path.join(repo,'app/src/content/blog',section,category));
}
export async function listPublished(repo: string): Promise<Published[]> {
  const entries: Published[]=[];
  for (const [section, cats] of Object.entries(categories)) for (const category of cats) {
    const dir=await articleDir(repo,section as Section,category);
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      if (!entry.isFile() || !FILE.test(entry.name)) continue;
      try {
        const {meta}=splitMarkdown(await readRegular(path.join(dir,entry.name)));
        entries.push({section:section as Section,category,filename:entry.name,title:asStr(meta.title)||entry.name,slug:asStr(meta.slug)||entry.name.slice(0,-3),date:asStr(meta.date),hidden:meta.hidden===true});
      } catch { entries.push({section:section as Section,category,filename:entry.name,title:entry.name,slug:'',date:'',error:'Invalid Markdown/frontmatter'}); }
    }
  }
  return entries.sort((a,b)=>b.date.localeCompare(a.date)||a.title.localeCompare(b.title));
}
export class DraftStore {
  readonly root: string;
  constructor(readonly repo:string, state:string) { this.root=path.join(state,'drafts'); }
  async init() { await assertDir(this.root,true); }
  dir(id:string) { return path.join(this.root,idName(id)); }
  async get(id:string): Promise<Draft> {
    try { await assertDir(this.dir(id)); return JSON.parse(await readRegular(path.join(this.dir(id),'draft.json'))); }
    catch (e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') throw new ClientError(404,'Draft not found.'); throw e; }
  }
  async list() {
    const ds:Draft[]=[];
    for (const ent of await readdir(this.root,{withFileTypes:true})) if (ent.isDirectory() && UUID.test(ent.name)) ds.push(await this.get(ent.name));
    return ds.sort((a,b)=>b.updated.localeCompare(a.updated));
  }
  async create(fields:Fields, source?:Source, extra?:Record<string,unknown>) {
    const id=randomUUID();
    await mkdir(this.dir(id),{mode:0o700});
    await mkdir(path.join(this.dir(id),'media'),{mode:0o700});
    const draft:Draft={...fields,id,revision:1,updated:now(),media:[],source,extra};
    await this.write(draft);
    return draft;
  }
  async fromArticle(section:Section,category:string,filename:string) {
    const text=await readRegular(path.join(await articleDir(this.repo,section,category),filenameName(filename)));
    const existing=(await this.list()).find(d=>d.source?.section===section && d.source.category===category && d.source.filename===filename);
    if (existing) return existing;
    const fields=importMarkdown(text,initialFields(section,category,'blank'));
    if (fields.section!==section || fields.category!==category) fail('Article metadata does not match path.');
    if (!fields.slug) fields.slug=filename.slice(0,-3);
    const {meta}=splitMarkdown(text);
    delete meta.chapters;
    // Keep only schema-supported metadata not represented in the editor.
    const extra = typeof meta.count === 'number' ? {count:meta.count} : {};
    return this.create(fields,{section,category,filename,hash:hash(text)},extra);
  }
  async write(d:Draft) { await atomicWrite(path.join(this.dir(d.id),'draft.json'),JSON.stringify(d,null,2)); }
  async update(id:string, input:unknown) {
    const d=await this.get(id), x=obj(input);
    if (x.revision!==d.revision) throw new ClientError(409,'Draft changed. Reload before editing.');
    const fields=checkFields(x);
    if (d.source && (fields.section!==d.section || fields.category!==d.category || fields.slug!==d.slug)) fail('Section, category and slug are fixed for an existing article.');
    const next={...d,...fields,revision:d.revision+1,updated:now()};
    await this.write(next); return next;
  }
  async addMedia(id:string,data:Buffer,name:string) {
    const d=await this.get(id);
    if (d.media.length>=40) fail('Maximum 40 media files per draft.');
    await atomicWrite(path.join(await assertDir(path.join(this.dir(id),'media')),mediaName(name)),data);
    d.media.push(name); d.revision++; d.updated=now(); await this.write(d);
    return d;
  }
  async remove(id:string) { await this.get(id); await rm(this.dir(id),{recursive:true}); }
  async target(d:Draft) {
    const dir=await articleDir(this.repo,d.section,d.category);
    const file=path.join(dir,filenameName(d.source?.filename??d.slug+'.md'));
    let old:string|undefined;
    try { old=await readRegular(file); } catch(e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
    if (d.source ? old===undefined || hash(old)!==d.source.hash : old!==undefined) throw new ClientError(409,'Published article changed or target already exists.');
    if ((await listPublished(this.repo)).some(p=>p.section===d.section && p.category===d.category && p.slug===d.slug && p.filename!==d.source?.filename)) throw new ClientError(409,'Slug already exists.');
    return { file,old };
  }
  async published(d:Draft, markdown:string) {
    // Successful release becomes the new base for future changes.
    d.source={section:d.section,category:d.category,filename:d.source?.filename??d.slug+'.md',hash:hash(markdown)};
    d.revision++; d.updated=now(); await this.write(d);
  }
}
