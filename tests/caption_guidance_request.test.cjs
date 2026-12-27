'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync('tool/js/primer_settings.js', 'utf8');
const code = src.slice(src.indexOf('function captionAssistGuidanceStatus('),
  src.indexOf('function forgetPreparedCaption('));

test('Guidance is optional; both caption paths respect Set inputs and preserve old candidates', () => {
  const item = {key:'item',fileName:'item.png',caption:'Existing caption'};
  const state = {setCaptionGuidance:'',setTrainingFocus:'Hardware'};
  const candidates = {};
  const context = vm.createContext({
    state,captionAssistSavedCandidatesByMedia:candidates,
    document:{getElementById:()=>({value:'myjacket'})},
    getChecklistAssignmentEntriesForMediaKey:()=>[],getUnscopedTagsForMediaKey:()=>[],
    statsGetPrimerOptionsFromDom:()=>({template:'myjacket, {hardware}'}),
    buildPrimerFromConfig:()=>'',buildAutoPrimer:()=>'',getCaptionAssistDraftForMediaItem:()=>item.caption,
    getDirectorModelPreference:()=>'director',getCaptionVisionModelId:()=>'vision',
    captionAssistRequestWithMismatchHints:(_item,request)=>request
  });
  vm.runInContext(code,context);
  const blank=context.buildCaptionAssistRequest(item);
  assert.equal('captionGuidance' in blank,false);
  state.setCaptionGuidance='  Describe visible fasteners  ';
  const guided=context.buildCaptionAssistRequest(item);
  assert.equal(guided.captionGuidance,'Describe visible fasteners');
  assert.equal(guided.trainingFocus,'Hardware');
  assert.equal(guided.requiredPhrase,blank.requiredPhrase);
  assert.equal(context.captureCaptionPreparationInput(item,false).request.captionGuidance,guided.captionGuidance);
  candidates.item={sourceCaption:item.caption,annotationsAtGeneration:'[[],[]]',text:'My authored candidate'};
  assert.equal(context.captureCaptionPreparationInput(item,false),null);
  assert.equal(candidates.item.text,'My authored candidate');
  candidates.item.guidanceAtGeneration=context.captionAssistGuidanceSignature(guided);
  assert.equal(context.captureCaptionPreparationInput(item,false).savedText,candidates.item.text);
  state.setTrainingFocus='Seam geometry';
  assert.equal(context.captureCaptionPreparationInput(item,false),null);
  assert.equal(candidates.item.text,'My authored candidate');
});

test('Guidance status distinguishes active, changed and unconfigured guidance without implying review uses it', () => {
  const context = vm.createContext({});
  vm.runInContext(code,context);
  const status = context.captionAssistGuidanceStatus;
  assert.equal(status('',false,false,false),'');
  assert.match(status('Describe details',false,false,false),/guidance active/);
  assert.match(status('new guidance',true,false,false),/Refresh Caption/);
  assert.match(status('',true,false,false),/Guidance changed/);
  assert.match(status('guidance',true,false,true),/request finishes/);
  assert.equal(status('guidance',true,true,false),'');
});
