// Search only the static public card metadata. All links remain crawlable and
// visible without JS; queries never leave the browser.
export function normalizeSearch(value){return String(value??'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().trim().replace(/\s+/g,' ');}
export function matchesTool(tool,query,category='all'){
  const selected=normalizeSearch(category),text=normalizeSearch(tool.search);
  return (selected==='all'||normalizeSearch(tool.category)===selected)&&normalizeSearch(query).split(' ').filter(Boolean).every(word=>text.includes(word));
}
export function mountToolsHub(doc){
  const controls=doc.getElementById('toolsControls');if(!controls)return;
  const query=doc.getElementById('toolsSearch'),category=doc.getElementById('toolsCategory'),reset=doc.getElementById('toolsReset'),status=doc.getElementById('toolsCount'),empty=doc.getElementById('toolsEmpty');
  const cards=[...doc.querySelectorAll('[data-tool-card]')];
  function update(){let found=0;for(const card of cards){const visible=matchesTool({search:card.textContent+' '+card.dataset.search,category:card.dataset.category},query.value,category.value);card.hidden=!visible;if(visible)found++;}
    status.textContent=found+' of '+cards.length+' resources';empty.hidden=found!==0;reset.disabled=!query.value.trim()&&category.value==='all';}
  query.addEventListener('input',update);category.addEventListener('change',update);reset.addEventListener('click',()=>{query.value='';category.value='all';update();query.focus();});controls.hidden=false;update();
}
if(typeof document!=='undefined')mountToolsHub(document);
