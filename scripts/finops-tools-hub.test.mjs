import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {matchesTool,mountToolsHub} from '../src/assets/finops-tools-hub.mjs';
const source=readFileSync(new URL('../src/tools.njk',import.meta.url),'utf8');const data=JSON.parse(source.split('---json\n')[1].split('\n---')[0]);
const cards=data.toolCards.map(c=>({category:c.category,search:[c.title,c.question,c.output,c.search].join(' ')}));

test('hub provides eight distinct static task resources and relevant local search/category results',()=>{
  assert.equal(cards.length,8);assert.equal(new Set(data.toolCards.map(c=>c.url)).size,cards.length);assert.equal(data.head.canonical,'https://finopsllm.com/tools');assert.ok(data.head.description.length<=160);
  assert.equal(cards.filter(c=>matchesTool(c,'','all')).length,8);
  assert.equal(cards.filter(c=>matchesTool(c,'CSV migration','usage')).length,1);assert.equal(cards.filter(c=>matchesTool(c,'Budget cap','budget')).length,1);
  assert.equal(cards.filter(c=>matchesTool(c,'accepted retry','estimate')).length,1);assert.equal(cards.filter(c=>matchesTool(c,'BÚDGET   CÁP','budget')).length,1);
  assert.equal(cards.filter(c=>matchesTool(c,'provider prices','prices')).length,1);assert.equal(cards.filter(c=>matchesTool(c,'no such tool','all')).length,0);
  assert.match(source,/{% for tool in toolCards %}/);assert.match(source,/<a href="{{ tool.url }}"/);assert.match(source,/id="toolsControls"[^>]*hidden/);
});

test('actual hub mount filters locally, keeps empty-state accessible, and clears/restores all cards',()=>{
  const els={toolsControls:{hidden:true},toolsSearch:{value:'',focused:false,events:{},addEventListener(e,fn){this.events[e]=fn;},focus(){this.focused=true;}},toolsCategory:{value:'all',events:{},addEventListener(e,fn){this.events[e]=fn;}},toolsReset:{disabled:true,events:{},addEventListener(e,fn){this.events[e]=fn;}},toolsCount:{textContent:''},toolsEmpty:{hidden:true}};
  const nodes=cards.map(c=>({textContent:c.search,dataset:{search:c.search,category:c.category},hidden:false}));mountToolsHub({getElementById:k=>els[k],querySelectorAll:()=>nodes});assert.equal(els.toolsControls.hidden,false);assert.equal(els.toolsCount.textContent,'8 of 8 resources');assert.equal(els.toolsReset.disabled,true);
  els.toolsSearch.value='migration';els.toolsSearch.events.input();assert.equal(nodes.filter(n=>!n.hidden).length,1);assert.equal(els.toolsReset.disabled,false);
  els.toolsCategory.value='budget';els.toolsCategory.events.change();assert.equal(els.toolsEmpty.hidden,false);assert.equal(els.toolsCount.textContent,'0 of 8 resources');
  els.toolsReset.events.click();assert.equal(els.toolsSearch.value,'');assert.equal(els.toolsCategory.value,'all');assert.equal(els.toolsEmpty.hidden,true);assert.equal(nodes.filter(n=>!n.hidden).length,8);assert.equal(els.toolsSearch.focused,true);
  const code=readFileSync(new URL('../src/assets/finops-tools-hub.mjs',import.meta.url),'utf8');assert.doesNotMatch(code,/\b(?:fetch|XMLHttpRequest|sendBeacon|localStorage|sessionStorage)\s*\(/);
});
