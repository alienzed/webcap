const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../tool/js/test_references.js'),'utf8');
function load(c,name){
  const a=source.indexOf('  function '+name+'('),b=source.indexOf('\n  function ',a+1);
  assert.ok(a>=0&&b>a);vm.createContext(c);vm.runInContext(source.slice(a,b),c);
}
test('refreshing the same run keeps the current group and tag, and retains its gallery',async()=>{
  let preserve;
  const c={runId:'run',folder:'set',version:1,currentGroup:'Pose',currentTerm:'Side',expandedOther:true,
    vocabulary:[],candidates:[{media:'a.jpg'}],selected:{},el:()=>({value:'run'}),
    api:()=>Promise.resolve({vocabulary:[{group:'Pose',terms:[{term:'Front'},{term:'Side'}]}]}),
    prioritizedGroups(){return c.vocabulary;},groupTerms(){return c.vocabulary[0].terms;},
    key:(group,term)=>group+'|'+term,loadCandidates:value=>{preserve=value;},
    drawGallery(){assert.fail('existing gallery cleared');},showGroup(){assert.fail('existing group reset');},
    report:error=>{throw error;}};
  load(c,'loadVocabulary');c.loadVocabulary();await new Promise(setImmediate);
  assert.equal(c.currentGroup,'Pose');assert.equal(c.currentTerm,'Side');assert.equal(c.expandedOther,true);
  assert.equal(preserve,true);assert.equal(c.candidates[0].media,'a.jpg');
});
test('choosing an existing reference updates the tile without replacing its image',()=>{
  const classList={toggle(){}},pick={dataset:{},setAttribute(){},textContent:'Choose this'},
    preview={dataset:{}},setLabel={classList},image={src:'a.jpg'};
  let remove;
  const tile={dataset:{referenceMedia:'/caption/a.jpg'},classList,image,
    querySelector:s=>s.includes('select-reference')?pick:s.includes('preview-reference')?preview:s.includes('set-label')?setLabel:remove,
    appendChild(node){remove=node;}};
  const gallery={children:[tile],insertBefore(){assert.fail('unchanged tile moved');}};
  const nodes={gallery};
  const c={currentGroup:'Pose',currentTerm:'Side',runId:'run',
    candidates:[{media:'a.jpg'}],selected:{'Pose|Side':{media:'a.jpg'}},
    groupTerms:()=>[{term:'Side'}],key:(g,t)=>g+'|'+t,mediaUrl:name=>'/caption/'+name,
    el:id=>nodes[id]||(nodes[id]={classList,setAttribute(){},style:{}}),
    drawSelections(){},drawGroups(){},drawTags(){},
    document:{createElement(tag){assert.equal(tag,'button');return {dataset:{}};}}};
  load(c,'drawGallery');c.drawGallery();
  assert.equal(gallery.children[0],tile);assert.equal(tile.image,image);
  assert.equal(pick.disabled,true);assert.equal(pick.textContent,'✓ Chosen');
  assert.equal(remove.dataset.removeGalleryReference,'0');
});
