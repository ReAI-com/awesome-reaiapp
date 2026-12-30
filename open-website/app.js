import {fetchPublicCatalog,publicDetail,featuredPlugins,publicLogState} from "/public-catalog.js";
import {t,localeFromPath,localizedPath,localizeHtml} from "/i18n.js";
const locale=localeFromPath(location.pathname);
const text=(key,values={})=>t(key,values,locale);
function appIdFromPath() {
  const id=location.pathname.match(/^\/(?:en\/)?apps\/([^/]+)/)?.[1];
  if (!id) return '';
  try { return decodeURIComponent(id); } catch { return ''; }
}
function updateLanguageLinks(){document.querySelectorAll("[data-language-switch]").forEach(a=>{a.href=localizedPath(location.pathname+location.search+location.hash,a.dataset.languageSwitch);});}
updateLanguageLinks();
document.querySelectorAll("[data-language-switch]").forEach(a=>a.addEventListener("click",()=>{try{
  localStorage.setItem("reai-open.locale",a.dataset.languageSwitch);
  sessionStorage.setItem("reai-open.language-context",JSON.stringify({path:new URL(a.href).pathname,scroll:window.scrollY}));
}catch{}}));
try {
  const context=JSON.parse(sessionStorage.getItem("reai-open.language-context") || "null");
  if(context?.path===location.pathname) {
    sessionStorage.removeItem("reai-open.language-context");
    const restore=()=>requestAnimationFrame(()=>{window.scrollTo(0,context.scroll || 0);document.getElementById("site-language")?.focus({preventScroll:true});});
    if(document.readyState==="complete") restore(); else window.addEventListener("load",restore,{once:true});
  }
}catch{}
// 构建期公开快照用于首屏；每次打开匿名刷新公开目录。
let plugins = window.REAI_CATALOG ?? [];
let catalogState = text("catalog.snapshot");
const grid = document.querySelector('#plugin-grid');
const search = document.querySelector('#plugin-search');
const status = document.querySelector('#search-status');
let category = 'all';
const params = new URLSearchParams(location.search);
if (search) search.value = params.get('q') ?? '';
const filterIds = [...document.querySelectorAll('[data-filter]')].map(b => b.dataset.filter);
if (filterIds.includes(params.get('category'))) category = params.get('category');

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function iconPlaceholder() {
  const icon=node('span','plugin-icon-placeholder','＋');
  icon.setAttribute('aria-hidden','true');
  return icon;
}
// Static images can finish before the module runs. Also handle cards added by later refreshes.
const catalogIcons='.plugin-top > img, .app-heading > img';
document.addEventListener('error',event=>{
  if(event.target instanceof HTMLImageElement && event.target.matches(catalogIcons)) event.target.replaceWith(iconPlaceholder());
},true);
document.querySelectorAll(catalogIcons).forEach(img=>{
  if(img.complete && !img.naturalWidth) img.replaceWith(iconPlaceholder());
});
function renderPlugins() {
  if (!grid || !search) return;
  const query = search.value.trim().toLocaleLowerCase();
  let matches = plugins.filter(p => (category === 'all' || p.category === category) && `${p.name} ${p.appId} ${p.description} ${p.label} ${text('category.'+p.category)} ${p.slug}`.toLocaleLowerCase().includes(query));
  if (!grid.hasAttribute('data-full-catalog') && !query && category === 'all') matches = featuredPlugins(matches);
  grid.replaceChildren();
  for (const p of matches) {
    const card = node('a', 'plugin-card');
    card.href = localizedPath(`/apps/${encodeURIComponent(p.appId)}/`,locale);
    card.setAttribute('aria-label', locale==="en" ? `View ${p.name}` : `查看${p.name}`);
    const top = node('div', 'plugin-top');
    const img = p.icon ? node('img') : iconPlaceholder();
    if(p.icon){img.referrerPolicy='no-referrer'; img.src = p.icon; img.alt = ''; img.width = 42; img.height = 42;}
    const title = node('div'); title.append(node('h3', '', p.name), node('small', '', p.developerName));
    const arrow = node('span', 'card-arrow', '↗'); arrow.setAttribute('aria-hidden', 'true');
    top.append(img, title, arrow);
    const bottom = node('div', 'plugin-bottom'); bottom.append(node('span', 'tag', text(`category.${p.category}`)), node('span', '', `${text('discovery.view')} →`));
    card.append(top, node('p', '', p.description), bottom); grid.append(card);
  }
  if (!matches.length) grid.append(node('div', 'empty', text('discovery.empty')));
  if (status) status.textContent = text('discovery.count',{count:matches.length,kind:text(grid.hasAttribute('data-full-catalog')?(matches.length===1?'discovery.pluginSingular':'discovery.plugins'):(matches.length===1?'discovery.featuredSingular':'discovery.featured')),state:catalogState});
  document.querySelectorAll('[data-filter]').forEach(button => { const active = button.dataset.filter === category; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
}
function preserveFilters() {
  const url = new URL(location.href);
  if (search.value.trim()) url.searchParams.set('q', search.value.trim()); else url.searchParams.delete('q');
  if (category !== 'all') url.searchParams.set('category', category); else url.searchParams.delete('category');
  history.replaceState(null, '', url); updateLanguageLinks();
}
if (grid) {
  document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => { category = button.dataset.filter; renderPlugins(); preserveFilters(); }));
  search.addEventListener('input', () => { renderPlugins(); preserveFilters(); });
  window.addEventListener('pageshow', renderPlugins);
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !['INPUT','TEXTAREA','SELECT'].includes(event.target.tagName) && !event.target.isContentEditable) {event.preventDefault(); search.focus();}
  });
  renderPlugins();
}
const detailRoot = document.querySelector('[data-public-app]');
const publicNotice = document.querySelector('[data-catalog-notice]');
const logRoot = document.querySelector('[data-public-log]');
const versionInput = document.querySelector('#version-query');
let editingVersion = false;
versionInput?.addEventListener('input',()=>{ editingVersion = true; });
function renderPublicDetail() {
  if (!detailRoot) return;
  const appId=detailRoot.dataset.publicApp || appIdFromPath();
  const p=plugins.find(item=>item.appId===appId);
  detailRoot.innerHTML=localizeHtml(publicDetail(p),locale);
  document.title=`${p?.name ?? text('detail.intro')} · ReAI Open`;
  const crumb = document.querySelector('.breadcrumbs a[href$="/apps/"] ~ [aria-current]');
  if(crumb) crumb.textContent=p?.name ?? text('detail.intro');
  if(publicNotice) publicNotice.textContent=catalogState;
}
function renderPublicLog() {
  if(!logRoot) return;
  const appId=logRoot.dataset.publicLog || appIdFromPath();
  const p=plugins.find(item=>item.appId===appId);
  document.querySelector('#public-log-title').textContent=`${p?.name ?? text('nav.apps')} ${text('log.title')}`;
  document.title=`${p?.name ?? text('nav.apps')} ${text('log.title')} · ReAI Open`;
  const {version, message, entry}=publicLogState(p,params.get('version'),logRoot.querySelectorAll('[data-version]'));
  logRoot.querySelector('#requested-version').textContent=version || text('log.notPublic');
  if(!editingVersion) versionInput.value=version;
  logRoot.querySelector('#version-message').textContent=text(message);
  logRoot.querySelectorAll('[data-version]').forEach(node=>node.classList.toggle('selected-release',node===entry));
  const href=localizedPath(`/apps/${encodeURIComponent(appId)}/`,locale);
  const name=p?.name ?? text('detail.intro');
  const back=logRoot.querySelector('#public-log-back');
  back.href=href;
  back.textContent=locale==="en" ? `← Back to ${name}` : `← 返回${name}`;
  const crumb=logRoot.querySelector('.breadcrumbs a:last-of-type');
  crumb.href=href;
  crumb.textContent=name;
  if(publicNotice) publicNotice.textContent=catalogState;
}
renderPublicDetail(); renderPublicLog();
if(grid || detailRoot || logRoot) {
  fetchPublicCatalog().then(catalog=>{
    plugins=catalog; catalogState=text('catalog.updated'); renderPlugins(); renderPublicDetail(); renderPublicLog();
  }).catch(()=>{
    catalogState=text('catalog.failed'); renderPlugins(); renderPublicDetail(); renderPublicLog();
  });
}
