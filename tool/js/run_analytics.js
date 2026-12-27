(function () {
  'use strict';
  var folder = '', runs = [], report = null, generation = 0, previewGeneration = 0, resultEpochGeneration = 0, selection = new Set(), sessionFilter = '', directorJob = '', directorContext = '', selectedCohort = '', previewFacts = null, previewKey = ''; 
  function el(id) { return document.getElementById('run-analytics-' + id); }
  function esc(value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function(ch) {
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch];
  }); }
  function api(jobId) {
    return fetch('/fs/epoch_finder', {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:folder,operation:'run_analytics',criteria:{jobId:jobId || ''}})})
      .then(function(response) {return response.json().then(function(payload) {
        if (!response.ok || !payload.ok) throw new Error(payload.error || 'Run Analytics failed.');
        return payload;
      });});
  }
  function error(exc) {
    el('error').textContent = String(exc.message || exc);
    el('error').classList.remove('hidden');
    window.reportConsoleError('Run Analytics', exc);
  }
  function clearError() {el('error').classList.add('hidden');el('error').textContent='';}
  function pct(value) {return value == null ? '—' : (Number(value)*100).toFixed(1)+'%';}
  function updateScopeUi() {
    el('selection-count').textContent = selection.size + ' / 6 runs selected';
    el('analyze').disabled = !selection.size;
    ['campaign','session','cohort'].forEach(function (name) { el(name).disabled = !report; });
    el('director').disabled = !report || !!directorJob;
  }
  function chosenCampaign() {return (report && report.campaigns || []).find(function(c) {return c.id === el('campaign').value;});}
  function chart(series, key, title, formatter, max) {
    var observed = series.filter(function(p) {return Number.isFinite(p[key]);});
    if (!observed.length) return '<p class="epoch-finder-muted">No recorded '+esc(title)+' points.</p>';
    var width=780,height=198,pad=35;
    var xs=observed.map(function(p) {return p.epoch;});
    var minX=Math.min.apply(null,xs),maxX=Math.max.apply(null,xs);
    var ys=observed.map(function(p) {return p[key];});
    var minY=max===1?0:Math.min.apply(null,ys);
    var maxY=max===1?1:Math.max.apply(null,ys);
    if(maxY===minY) maxY=minY+1;
    function x(v) {return pad+(v-minX)/(maxX-minX||1)*(width-2*pad);}
    function y(v) {return height-pad-(v-minY)/(maxY-minY)*(height-2*pad);}
    var ordered=observed.slice().sort(function(a,b){return a.epoch-b.epoch;});
    var segments=ordered.map(function(p,i) {return (i?'L':'M')+x(p.epoch).toFixed(1)+','+y(p[key]).toFixed(1);}).join(' ');
    var markers=ordered.map(function(p){return '<circle cx="'+x(p.epoch)+'" cy="'+y(p[key])+'" r="5"><title>Epoch '+p.epoch+' · '+formatter(p[key])+'</title></circle>';}).join('');
    return '<div class="run-analytics-chart"><strong>'+esc(title)+'</strong><svg viewBox="0 0 '+width+' '+height+'" role="img" aria-label="'+esc(title)+' by epoch">' +
      '<path d="M'+pad+' '+pad+'V'+(height-pad)+'H'+(width-pad)+'" class="run-analytics-axis"/>' +
      '<path d="'+segments+'" class="run-analytics-line"/>'+markers+'</svg><small>Epoch '+minX+' – '+maxX+' · '+observed.length+' observed checkpoints. Line connects only recorded measurements.</small></div>';
  }
  function render() {
    if (!report || !report.reports) return;
    var campaigns=report.campaigns || [], old=el('campaign').value;
    el('campaign').innerHTML='<option value="">Choose one campaign…</option>'+campaigns.map(function(c) {
      return '<option value="'+esc(c.id)+'">'+esc(c.name+' · '+c.id.slice(0,6))+'</option>';
    }).join('');
    if(campaigns.some(function(c){return c.id===old;})) el('campaign').value=old;
    else el('campaign').value=campaigns.length===1?campaigns[0].id:'';
    var previousSession=el('session').value;
    el('session').innerHTML='<option value="">All sessions (descriptive only)</option>'+(report.availableSessions||[]).map(function(name){return '<option value="'+esc(name)+'">'+esc(name)+'</option>';}).join('');
    if((report.availableSessions||[]).includes(previousSession))el('session').value=previousSession;
    var cohorts=[].concat.apply([],report.reports.map(function(r){return r.testCohorts||[];}));
    var oldCohort=selectedCohort;
    el('cohort').innerHTML='<option value="">Automatic (only if comparable)</option>'+cohorts.map(function(c){return '<option value="'+esc(c.id)+'">'+esc((c.modelId||'Test')+' · strength '+(c.strength==null?'default':c.strength)+' · '+(c.vlModelId||'manual')+' · '+c.id.slice(0,6))+'</option>';}).join('');
    el('cohort').value=cohorts.some(function(c){return c.id===oldCohort;})?oldCohort:'';selectedCohort=el('cohort').value;
    var c=Object.assign({},report.coverage||{});
    (report.reports||[]).forEach(function(item){Object.keys(item.coverage||{}).forEach(function(key){if(key!=='campaigns'&&key!=='testSessions')c[key]=(c[key]||0)+Number(item.coverage[key]||0);});});
    var fields=[['Saved epochs',c.savedEpochs],['Evaluated epochs',c.observedEpochs],['Campaigns',c.campaigns],['Test sessions',c.testSessions],['Campaign VL renders',c.campaignVlRenders],['Manual ratings',c.manualRatings],['Test VL judgments',c.testVlJudgments]];
    el('coverage').innerHTML='<div class="run-analytics-stat-grid">'+fields.map(function(entry) {return '<div><strong>'+Number(entry[1]||0)+'</strong><span>'+esc(entry[0])+'</span></div>';}).join('')+'</div>';
    renderCampaign();
    updateScopeUi();
    var warnings=report.warnings || [];
    el('warnings').innerHTML=warnings.map(function(w){return '<p class="epoch-finder-error">'+esc(w)+'</p>';}).join('');
  }
  function refreshDirectorPreview() {
    if(!report)return;
    var token=++previewGeneration, source=folder;
    var key=JSON.stringify([report.jobIds,report.sessionFilter,el('campaign').value]);
    previewFacts=null;previewKey='';
    el('director-preview').textContent='Preparing selected evidence preview…';
    fetch('/fs/run_analytics/interpret',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({folder:source,jobIds:report.jobIds,session:report.sessionFilter,campaignId:el('campaign').value,previewOnly:true})})
      .then(function(r){return r.json().then(function(data){if(!r.ok||!data.ok)throw new Error(data.error||'Preview unavailable');return data;});})
      .then(function(data){if(source===folder&&token===previewGeneration){previewFacts=data.facts;previewKey=key;el('director-preview').textContent=JSON.stringify(data.facts,null,2);}})
      .catch(function(exc){if(token===previewGeneration)error(exc);});
  }
  function renderCampaign() {
    if (!report || !report.reports) return;
    var campaignId=el('campaign').value;
    var campaign=chosenCampaign();
    var rows=[], views=[], findings=(report.findings||[]).slice();
    (report.reports||[]).forEach(function(r) {
      var c=(r.campaigns||[]).find(function(item){return item.id===campaignId;});
      var cohorts=r.testCohorts||[];
      var activeCohort=cohorts.find(function(group){return group.id===selectedCohort;});
      var tests=activeCohort?activeCohort.points:(cohorts.length===1?cohorts[0].points:[]);
      if(cohorts.length>1)findings.push(r.run.label+': '+cohorts.length+' independent Test cohorts; select one session for a controlled view.');
      var trajectory=(r.roundPoints||[]).filter(function(p){return p.campaignId===campaignId;});
      views.push('<h4>'+esc(r.run.label)+'</h4>'+
        (c ? chart(c.points,'score','Campaign VL fidelity · '+r.run.label,pct,1):'')+
        chart(tests,'manual','Manual rating · '+r.run.label,function(v){return v.toFixed(2)+' / 5';},null)+
        (cohorts.length>1?'<p class="epoch-finder-muted">Multiple Test cohorts excluded from pooled chart; select one session to narrow scope.</p>':'')+
        chart(r.lossPoints||[],'loss','Training loss · '+r.run.label,function(v){return v.toFixed(4);},null)+
        (trajectory.length?'<details><summary>Round-by-round progression · '+trajectory.length+' observations</summary>'+trajectory.map(function(p){return '<p>Round '+p.round+' · epoch '+p.epoch+': '+pct(p.score)+' ('+p.observations+' weighted observations)</p>';}).join('')+'</details>':''));
      var indexed={};
      (r.epochs||[]).forEach(function(n){indexed[n]={epoch:n};});
      (c?c.points:[]).forEach(function(p){indexed[p.epoch].campaign=p;});
      tests.forEach(function(p){indexed[p.epoch].test=p;});
      (r.lossPoints||[]).forEach(function(p){indexed[p.epoch].loss=p.loss;});
      var ranks=(c?c.points:[]).filter(function(p){return p.score!=null;}).sort(function(a,b){return b.score-a.score;});
      if(ranks.length){findings.push(r.run.label+': leading measured epoch '+ranks[0].epoch+' at '+pct(ranks[0].score)+' ('+ranks[0].observations+' weighted observations).');if(ranks[0].observations<6)findings.push('Limited evidence: leading checkpoint has fewer than six weighted observations.');}
      Object.keys(indexed).map(Number).sort(function(a,b){return a-b;}).forEach(function(epoch){
        var p=indexed[epoch], cp=p.campaign||{},t=p.test||{};
        rows.push('<tr><td>'+esc(r.run.label)+'</td><td>'+epoch+'</td><td>'+pct(cp.score)+'</td><td>'+
          (cp.observations==null?'—':Number(cp.observations).toFixed(1))+'</td><td>'+
          (t.manual==null?'—':Number(t.manual).toFixed(2))+'</td><td>'+(t.manualCount||0)+'</td><td>'+pct(t.testVl)+'</td><td>'+
          (p.loss==null?'—':Number(p.loss).toFixed(4))+'</td><td>'+
          '<button type="button" data-epoch-media-job="'+esc(r.jobId)+'" data-epoch-media-epoch="'+epoch+'">View media</button>'+(c&&cp.observations!=null?'<button type="button" data-inspect-campaign="'+esc(c.id)+'" data-epoch="'+epoch+'" data-job-id="'+esc(r.jobId)+'">Inspect epoch</button>':'')+(t.sessions&&t.sessions.length?'<button type="button" data-open-session="'+esc(t.sessions[0])+'">Test session</button>':'')+'</td></tr>');
      });
    });
    el('chart-note').textContent=campaign?'Same-campaign comparison · '+campaign.name+' · '+campaign.visionModel:
      'Select a campaign to show comparable VL fidelity. Manual ratings and loss remain independent descriptive evidence.';
    el('chart').innerHTML=views.join('');
    el('table').innerHTML=rows.length ? '<div class="run-analytics-table-wrap"><table><thead><tr><th>Run</th><th>Epoch</th><th>Campaign VL</th><th>Observations</th><th>Manual</th><th>Ratings</th><th>Test VL</th><th>Loss</th><th></th></tr></thead><tbody>'+rows.join('')+'</tbody></table></div>' : '<p class="epoch-finder-muted">No checkpoint observations match the current evidence filters. Choose a campaign or Test cohort, or check evidence coverage.</p>';
    el('findings').innerHTML=findings.length?findings.map(function(text){return '<p>'+esc(text)+'</p>';}).join(''):
      '<p class="epoch-finder-muted">No comparable scored campaign evidence in this selection. Missing observations remain missing.</p>';
    el('director-result').textContent='';el('director-status').textContent='';
    previewGeneration++;previewFacts=null;previewKey='';el('director-preview').textContent='Expand to load and review the numerical facts before interpreting.';
  }
  function load() {
    el('director-result').textContent='';el('director').disabled=true;
    report=null;previewGeneration++;previewFacts=null;previewKey='';
    var ids=Array.from(selection), token=++generation, origin=folder;
    if(!ids.length){el('coverage').textContent='Select at least one run.';updateScopeUi();return;}
    clearError();el('analyze').disabled=true;el('analyze').textContent='Reading saved evidence…';
    fetch('/fs/epoch_finder',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:folder,operation:'run_analytics_selected',criteria:{jobIds:ids,session:sessionFilter}})})
      .then(function(response){return response.json().then(function(data){if(!response.ok||!data.ok)throw new Error(data.error||'Analytics failed.');return data;});})
      .then(function(data){if(token===generation&&origin===folder){report=data;render();el('report-surface').classList.remove('hidden');}})
      .catch(function(exc){if(token===generation)error(exc);})
      .finally(function(){if(token===generation){el('analyze').textContent='Analyze selected';updateScopeUi();}});
  }
  function discoverResultEpochs() {
    var token=++resultEpochGeneration, origin=folder;
    el('result-epochs').textContent='Finding saved generated results…';
    fetch('/fs/epoch_finder',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:origin,operation:'workspace_gallery',criteria:{
        limit:1,includeEpochIndex:true
      }})}).then(function(response){return response.json().then(function(data){
        if(!response.ok||!data.ok)throw new Error(data.error||'Result discovery failed.');
        return data;
      });}).then(function(data){
        if(token!==resultEpochGeneration||origin!==folder)return;
        var index=data.resultEpochs||[], groups=new Map();
        index.forEach(function(entry){
          if(!entry.jobId||!Number.isInteger(entry.epoch)||!entry.count)return;
          if(!groups.has(entry.jobId))groups.set(entry.jobId,[]);
          groups.get(entry.jobId).push(entry);
        });
        var names=new Map((runs||[]).map(function(run){return [run.jobId,run.label||''];}));
        if(!groups.size) {
          el('result-epochs').textContent='No epochs with recorded generated results in this Set.';
          return;
        }
        var html=[];
        var groupNumber=0;
        groups.forEach(function(entries,id){
          entries.sort(function(a,b){return a.epoch-b.epoch;});
          var run=runs.find(function(item){return item.jobId===id;});
          var label=(run && run.runSequence!=null ? 'Run '+run.runSequence : '') ||
            names.get(id) || entries[0].runName || 'Run '+id.slice(-8);
          var expanded=groupNumber++===0 ? ' open' : '';
          html.push('<details class="run-analytics-result-run"'+expanded+'><summary title="Run ID '+esc(id)+'"><strong>'+esc(label)+'</strong><span>'+entries.length+' epochs</span></summary><div class="run-analytics-result-epochs">'+
            entries.map(function(entry){
              var types=[entry.testCount?entry.testCount+' Test':'',entry.campaignCount?entry.campaignCount+' Campaign':''].filter(Boolean).join(' · ');
              return '<button type="button" data-result-epoch-job="'+esc(entry.jobId)+'" data-result-epoch="'+entry.epoch+'" title="'+esc(types||'View saved results')+'"><strong>Epoch '+entry.epoch+'</strong><span>'+entry.count+' results</span></button>';
            }).join('')+'</div></details>');
        });
        el('result-epochs').innerHTML=html.join('');
        if(data.warnings&&data.warnings.length)el('result-epochs-note').textContent=data.warnings.join(' · ');
        else el('result-epochs-note').textContent='';
      }).catch(function(exc){
        if(token!==resultEpochGeneration||origin!==folder)return;
        el('result-epochs').textContent='Could not discover saved results.';
        error(exc);
      });
  }
  function discover() {
    discoverResultEpochs();
    var token=++generation, origin=folder;
    clearError();el('coverage').textContent='Finding recorded runs…';
    api('').then(function(data){
      if(token!==generation||origin!==folder)return;
      runs=data.runs||[];
      selection=new Set(Array.from(selection).filter(function(id){return runs.some(function(run){return run.jobId===id;});}));
      el('run-choices').innerHTML=runs.map(function(run){
        var sequence = run.runSequence != null && String(run.runSequence).trim() ? 'Run ' + run.runSequence : '';
        var label = String(run.label || '').trim();
        var identity = [sequence, label && label.toLowerCase() !== 'run train' && label !== sequence ? label : ''].filter(Boolean).join(' · ');
        if (!identity) identity = label || 'Training run';
        var shortId = String(run.jobId || '').slice(-8);
        var details = [run.stage || run.modelId || run.source, (run.savedEpochs || []).length + ' checkpoints',
          run.archive ? 'archived' : '', shortId ? 'ID ' + shortId : ''].filter(Boolean);
        return '<label class="epoch-finder-run-choice run-analytics-run-choice"><input type="checkbox" data-analytics-run="'+esc(run.jobId)+'"'+
          (selection.has(run.jobId)?' checked':'')+'><span><strong>'+esc(identity)+'</strong><small>'+
          esc(details.join(' · '))+'</small></span></label>';
      }).join('')||'<p class="epoch-finder-muted">No recorded runs in this Set.</p>';
      el('coverage').textContent='Select runs and Analyze to read saved evidence.';
      updateScopeUi();
    }).catch(function(exc){if(token===generation)error(exc);});
  }
  window.runAnalyticsPrepare=function(next){
    if(next===folder)return;folder=next;evalGeneration++;generation++;resultEpochGeneration++;runs=[];selection=new Set();report=null;sessionFilter='';
    labRequest++;labSnapshot=null;labInventory=null;labDiscovered=false;labShowAll=false;evalPresentation='';lab('status').textContent='Open Insights to read saved evidence.';el('report-surface').classList.add('hidden');
    el('run-choices').innerHTML='';el('result-epochs').textContent='Open Analytics to discover results.';el('result-epochs-note').textContent='';el('coverage').textContent='Choose a run to begin.';
    el('chart').innerHTML='';el('table').innerHTML='';el('findings').innerHTML='';el('warnings').innerHTML='';
    el('campaign').innerHTML='<option value="">No campaign</option>';el('session').innerHTML='<option value="">All sessions</option>';
    el('director').disabled=true;updateScopeUi();previewGeneration++;previewFacts=null;previewKey='';el('director-result').textContent='';el('director-status').textContent='';clearError();
  };
  window.runAnalyticsOpen=function(){labLoad();labEnsureDetailIndex();};
  window.runAnalyticsFolder=function(){return folder;};
  el('result-epochs').onclick=function(event){
    var button=event.target.closest('[data-result-epoch-job]');
    if(!button)return;
    window.runAnalyticsViewEpoch(button.dataset.resultEpochJob,Number(button.dataset.resultEpoch));
  };
  el('run-choices').onchange=function(event){
    var cb=event.target.closest('[data-analytics-run]');if(!cb)return;
    if(cb.checked)selection.add(cb.dataset.analyticsRun);else selection.delete(cb.dataset.analyticsRun);
    generation++;report=null;previewGeneration++;previewFacts=null;previewKey='';el('director').disabled=true;el('analyze').disabled=false;el('analyze').textContent='Analyze selected';el('coverage').textContent='Selection changed — Analyze selected to refresh.';el('report-surface').classList.add('hidden');el('chart').innerHTML='';el('table').innerHTML='';el('findings').innerHTML='';
    if(selection.size>6){selection.delete(cb.dataset.analyticsRun);cb.checked=false;error(new Error('Select up to six runs.'));}
    updateScopeUi();
  };
  el('analyze').onclick=load;
  updateScopeUi();
  el('session').onchange=function(){sessionFilter=this.value;load();};
  el('cohort').onchange=function(){selectedCohort=this.value;renderCampaign();};
  el('campaign').onchange=function(){renderCampaign();};
  el('director-preview').closest('details').addEventListener('toggle',function(){if(this.open&&report)refreshDirectorPreview();});
  el('director').onclick=function(){
    if(!report || directorJob)return;
    var model=getDirectorModelPreference('webcap.director.model');
    if(!model){error(new Error('Select a Director model in the app header.'));return;}
    var ids=report.jobIds.slice(),session=report.sessionFilter,campaign=el('campaign').value;
    if(!previewFacts||previewKey!==JSON.stringify([ids,session,campaign])){error(new Error('Open the evidence preview before sending it to Director.'));return;}
    var reviewed=JSON.stringify(previewFacts);
    var source=folder,token=generation, context=JSON.stringify([folder,ids,session,campaign]);
    directorContext=context;
    el('director-result').textContent='';el('director-status').textContent='Preparing numerical evidence…';
    el('director').disabled=true;el('director-stop').classList.remove('hidden');
    fetch('/fs/run_analytics/interpret',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:source,jobIds:ids,session:session,campaignId:campaign,directorModel:model,reviewedFacts:reviewed})})
      .then(function(response){return response.json().then(function(data){if(!response.ok||!data.ok)throw new Error(data.error||'Director request failed.');return data.job;});})
      .then(function(job){
        if(!job||!job.jobId)throw new Error('Director did not return a job.');
        directorJob=job.jobId;trackTransientLlmJob(job);
        function poll(){
          return fetch('/fs/director/job?job='+encodeURIComponent(job.jobId)+'&consume=1')
            .then(function(response){return response.json();}).then(function(body){
              var value=body.job||{};
              if(value.status==='completed')return value.result;
              if(['failed','interrupted','stopped','cancelled'].includes(value.status))throw new Error(value.error||'Director '+value.status);
              if(source===folder&&token===generation)el('director-status').textContent=
                value.status==='queued'?'Queued in Director lane…':'Analyzing evidence…';
              return new Promise(function(resolve){setTimeout(resolve,1500);}).then(poll);
            });
        }
        return poll();
      }).then(function(result){
        if(source!==folder||token!==generation||context!==JSON.stringify([folder,report&&report.jobIds,report&&report.sessionFilter,el('campaign').value]))return;
        var analysis=result&&result.analysis;
        if(!analysis)throw new Error('Director produced no structured analysis.');
        el('director-status').textContent='Interpretation complete · model-derived, not a verified score.';
        el('director-result').innerHTML=['observed','hypotheses','tryNext','limits'].map(function(key){
          var names={observed:'Observed',hypotheses:'Hypotheses',tryNext:'Try next',limits:'Limits'};
          return '<h4>'+names[key]+'</h4><p>'+esc(analysis[key]||'')+'</p>';
        }).join('');
      }).catch(function(exc){if(source===folder&&token===generation){el('director-status').textContent='Director failed.';error(exc);}})
        .finally(function(){directorJob='';el('director-stop').classList.add('hidden');el('director').disabled=!report;});
  };
  el('director-stop').onclick=function(){
    if(!directorJob)return;
    cancelCaptionAssistJob(directorJob).catch(error);
    el('director-status').textContent='Stop requested…';
  };
  var epochMediaScope=null, epochMediaSerial=0, epochMediaOffset=0, epochMediaTotal=0, epochMediaLoading=false, epochMediaHasTests=false, epochMediaReturnMode='analytics';
  function epochMediaClose() {
    var back=epochMediaReturnMode;
    epochMediaSerial++;
    epochMediaScope=null;
    epochMediaLoading=false;
    epochMediaHasTests=false;
    el('epoch-media-focus').disabled=true;
    el('epoch-media-dialog').close();
    el('epoch-media-grid').replaceChildren();
    el('epoch-media-more').classList.add('hidden');
    if(back==='finder'||back==='screening'||back==='tests')window.epochFinderShowMode(back);
  }
  function epochMediaLoad(more) {
    if (!epochMediaScope || epochMediaLoading) return;
    var scope=epochMediaScope, serial=epochMediaSerial;
    epochMediaLoading=true;
    el('epoch-media-status').textContent=more?'Loading more recorded results…':'Loading recorded checkpoint results…';
    fetch('/fs/epoch_finder',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:folder,operation:'checkpoint_workspace',criteria:{
        jobId:scope.jobId,epoch:scope.epoch,limit:8,offset:more?epochMediaOffset:0
      }})}).then(function(response){return response.json().then(function(data){
        if(!response.ok||!data.ok)throw new Error(data.error||'Checkpoint results unavailable');
        return data;
      });}).then(function(data){
        if(serial!==epochMediaSerial || scope!==epochMediaScope)return;
        if(!more) {el('epoch-media-grid').replaceChildren();epochMediaOffset=0;epochMediaHasTests=false;}
        (data.media||[]).forEach(function(item) {
          var card=document.createElement('article');card.className='run-analytics-epoch-media-card';
          var url=item.source==='campaign'
            ? '/fs/epoch_finder/frame?folder='+encodeURIComponent(folder)+'&campaign='+encodeURIComponent(item.campaignId)+'&frame='+encodeURIComponent(item.frame||'')
            : '/fs/test_generations/media?folder='+encodeURIComponent(folder)+'&session='+encodeURIComponent(item.session)+'&media='+encodeURIComponent(item.mediaFile||'');
          var playable=item.source==='test' && (/\\.(mp4|webm|mov|mkv)$/i.test(item.mediaFile||'') || item.mediaKind==='video');
          if((item.source==='campaign'&&!item.frame)||item.framePruned||item.mediaAvailable===false) {
            var empty=document.createElement('p');empty.textContent=item.error||'Media pruned or unavailable';card.appendChild(empty);
          } else {
            var media=document.createElement(playable?'video':'img');
            media.src=url;
            if(playable){media.controls=true;media.preload='none';media.playsInline=true;}
            else {media.loading='lazy';media.alt='Generated checkpoint result';}
            card.appendChild(media);
            var link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener noreferrer';link.textContent='Open original ↗';card.appendChild(link);
          }
          var meta=document.createElement('p');
          meta.textContent=(item.source==='campaign'?'Campaign':'Test session')+' · '+(item.candidate||item.runName||'Epoch '+item.epoch);
          card.appendChild(meta);
          if(item.source==='test'){
            var savedRating=document.createElement('strong');
            savedRating.className='run-analytics-epoch-rating';
            savedRating.textContent=item.rating==null?'Unrated':'Rated '+item.rating+'/5';
            card.appendChild(savedRating);
          }
          var source=document.createElement('button');source.type='button';source.textContent='Open '+(item.source==='campaign'?'campaign':'session');
          source.addEventListener('click',function(){
            epochMediaClose();
            if(item.source==='campaign')window.epochFinderInspectCampaign(item.campaignId,item.epoch,item.jobId);
            else window.openTestBenchAnalyticsSession(item.session);
          });card.appendChild(source);
          el('epoch-media-grid').appendChild(card);
        });
        epochMediaHasTests=epochMediaHasTests||(data.media||[]).some(function(item){return item.source==='test'&&item.mediaAvailable!==false;});
        epochMediaOffset += (data.media||[]).length;
        epochMediaTotal=Number(data.total||0);
        el('epoch-media-focus').disabled=!epochMediaHasTests && epochMediaOffset>=epochMediaTotal;
        el('epoch-media-status').textContent=epochMediaTotal?epochMediaOffset+' of '+epochMediaTotal+' recorded results':'No recorded media for this checkpoint.';
        if (!epochMediaTotal && !more) {
          var empty=document.createElement('p');
          empty.className='epoch-finder-muted';
          empty.textContent='No test sessions or campaign frames were recorded for this checkpoint. Try another epoch or return to Analytics.';
          el('epoch-media-grid').appendChild(empty);
        }
        el('epoch-media-more').classList.toggle('hidden',epochMediaOffset>=epochMediaTotal);
      }).catch(function(err){
        if(serial!==epochMediaSerial)return;
        el('epoch-media-status').textContent='Could not load results: '+String(err.message||err);
        error(err);
      }).finally(function(){if(serial===epochMediaSerial)epochMediaLoading=false;});
  }
  window.runAnalyticsViewEpoch=function(jobId,epoch,returnMode) {
    var id=String(jobId||'');
    var num=Number(epoch);
    if(!id||!Number.isInteger(num))throw new Error('Choose a valid saved checkpoint.');
    epochMediaReturnMode=['finder','screening','tests'].includes(returnMode)?returnMode:'analytics';
    el('epoch-media-close').textContent=epochMediaReturnMode==='finder'?'← Back to Campaign':epochMediaReturnMode==='screening'?'← Back to Screening':epochMediaReturnMode==='tests'?'← Back to Test results':'← Back to Analytics';
    window.epochFinderShowMode('analytics');
    epochMediaSerial++;
    epochMediaLoading=false;
    epochMediaScope={jobId:id,epoch:num};
    epochMediaOffset=0;
    epochMediaHasTests=false;
    el('epoch-media-grid').replaceChildren();
    el('epoch-media-more').classList.add('hidden');
    el('epoch-media-focus').disabled=false;
    el('epoch-media-title').textContent='Epoch '+num+' · combined generated results';
    el('epoch-media-dialog').showModal();
    epochMediaLoad(false);
  };
  el('epoch-media-focus').onclick=function(){
    if(!epochMediaScope)return;
    if(typeof window.testGenerationsOpenEpochFocusedReview!=='function'){
      error(new Error('Focused Review is unavailable.'));return;
    }
    var scope=epochMediaScope, button=this;
    button.disabled=true;
    try {
      window.testGenerationsOpenEpochFocusedReview(folder,scope.jobId,scope.epoch,function(){
        if(scope!==epochMediaScope)return;
        button.disabled=false;
        epochMediaLoad(false);
      });
    }catch(exc){button.disabled=false;error(exc);}
  };
  el('epoch-media-close').onclick=epochMediaClose;
  el('epoch-media-more').onclick=function(){epochMediaLoad(true);};
  el('epoch-media-dialog').addEventListener('close',function(){
    if(!epochMediaScope)return;
    epochMediaSerial++;
    epochMediaScope=null;
    epochMediaLoading=false;
    el('epoch-media-focus').disabled=true;
    el('epoch-media-grid').replaceChildren();
    el('epoch-media-more').classList.add('hidden');
    if(['finder','screening','tests'].includes(epochMediaReturnMode))window.epochFinderShowMode(epochMediaReturnMode);
  });
  el('table').onclick=function(event){
    var media=event.target.closest('[data-epoch-media-job]');
    if(media){
      window.runAnalyticsViewEpoch(media.dataset.epochMediaJob,Number(media.dataset.epochMediaEpoch));
      return;
    }
    var btn=event.target.closest('[data-inspect-campaign]');
    if(btn){window.epochFinderInspectCampaign(btn.dataset.inspectCampaign,Number(btn.dataset.epoch),btn.dataset.jobId);return;}
    var session=event.target.closest('[data-open-session]');
    if(session)window.openTestBenchAnalyticsSession(session.dataset.openSession);
  };

  var labSnapshot=null,labInventory=null,labRequest=0,labDiscovered=false,labShowAll=false;
  function labEnsureDetailIndex(){if(!labDiscovered){labDiscovered=true;discover();}}
  function lab(id){return document.getElementById('run-lab-'+id);}
  function labGroup(){return (labSnapshot&&labSnapshot.cohorts||[]).find(function(g){return g.id===lab('cohort').value;});}
  function labPoints(){return labSnapshot&&labSnapshot.epochs||[];}

  function labEmpty(message){return '<p class="run-lab-empty">'+esc(message)+'</p>';}
  function labRanked(){
    var byCount=lab('sort').value==='count';
    return labPoints().filter(function(p){return p.ratedCount>0&&p.allManualAverage!=null;}).sort(function(a,b){
      var primary=byCount?b.ratedCount-a.ratedCount:b.allManualAverage-a.allManualAverage;
      var secondary=byCount?b.allManualAverage-a.allManualAverage:b.ratedCount-a.ratedCount;
      return primary||secondary||a.jobId.localeCompare(b.jobId)||a.epoch-b.epoch;
    });
  }
  function labDetail(){labEnsureDetailIndex();var scope=document.querySelector('#run-analytics-screen .epoch-finder-sidebar .epoch-finder-panel:nth-of-type(2) details');if(scope){scope.open=true;scope.scrollIntoView({behavior:'smooth',block:'start'});}lab('status').textContent='Select 1–6 runs and click Analyze selected to inspect detailed evidence.';}
  function labRunRender(){
    var old=lab('run').value;
    var names=new Map((labSnapshot.epochs||[]).filter(function(p){return p.ratedCount>0;}).map(function(p){
      return [p.jobId,p.runName||'Run '+p.jobId.slice(-8)];
    }));
    lab('run').innerHTML='<option value="">All runs</option>'+Array.from(names).map(function(pair){
      return '<option value="'+esc(pair[0])+'">'+esc(pair[1])+'</option>';
    }).join('');
    if(names.has(old))lab('run').value=old;
    labResults();
  }
  function labLeaders(ranked){
    var byAverage=ranked.slice().sort(function(a,b){
      return b.allManualAverage-a.allManualAverage||b.ratedCount-a.ratedCount||
        a.jobId.localeCompare(b.jobId)||a.epoch-b.epoch;
    });
    var highest=byAverage[0]||null;
    var supported=byAverage.find(function(p){return p.ratedCount>=5;})||null;
    var primary=supported||highest;
    var alternate=primary&&highest!==primary?highest:
      byAverage.find(function(p){return p!==primary;})||null;
    return {primary:primary,highest:highest,supported:supported,alternate:alternate};
  }
  function labFeatured(ranked){
    var leaders=labLeaders(ranked),primary=leaders.primary;
    var picks=primary?[{
      point:primary,label:leaders.supported?'Best-supported contender':'Provisional leader',
      note:leaders.supported?
        'Highest average among epochs with at least 5 saved ratings · not a statistical confidence score':
        'No epoch has 5 saved ratings yet · this result is provisional'
    }]:[];
    if(leaders.supported&&leaders.highest!==primary){
      picks.push({point:leaders.highest,label:'Highest average · provisional',
        note:leaders.highest.ratedCount+' rating(s) · fewer than the 5-rating minimum'});
    }
    lab('featured').classList.toggle('is-single',picks.length<2);
    if(!picks.length){lab('featured').innerHTML=labEmpty('No saved Test ratings yet. Rate renders to identify a contender.');return;}
    lab('featured').innerHTML=picks.map(function(item){
      var p=item.point;
      if(!p)return '<div class="run-lab-feature"><small>'+esc(item.label)+'</small><p>Rate more saved renders to reveal another contender.</p></div>';
      var bins=p.ratingDistribution||{},strong=(bins['4']||0)+(bins['5']||0),weak=(bins['1']||0)+(bins['2']||0);
      var renders=p.topRenders||[];
      var examples=renders.map(function(render){
        var url='/fs/test_generations/media?folder='+encodeURIComponent(folder)+
          '&session='+encodeURIComponent(render.session)+'&media='+encodeURIComponent(render.mediaFile);
        var media=render.mediaKind==='video'
          ?'<video src="'+esc(url+'#t=0.1')+'" preload="metadata" muted playsinline aria-hidden="true"></video>'
          :'<img src="'+esc(url)+'" loading="lazy" decoding="async" alt="">';
        var rating=render.rating==null?'Unrated':render.rating+' ★';
        var vl=render.vlAgreement==null?'VL —':'VL '+render.vlAgreement+'%';
        var vlTitle=render.vlJudgments?'Saved VL attribute agreement across '+render.vlJudgments+' checks; not a human rating':'No saved VL attribute checks';
        return '<button type="button" class="run-lab-feature-preview" data-lab-feature="inspect" data-lab-job="'+esc(p.jobId)+'" data-lab-epoch="'+p.epoch+'" aria-label="Inspect epoch '+p.epoch+'; '+esc(rating)+'; '+esc(vl)+'">'+
          media+'<span class="run-lab-feature-preview-footer"><span class="run-lab-feature-preview-rating">'+esc(rating)+'</span><span class="run-lab-feature-preview-vl" title="'+esc(vlTitle)+'">'+esc(vl)+'</span></span></button>';
      }).join('');
      return '<div class="run-lab-feature'+(examples?' has-previews':'')+'"><div class="run-lab-feature-main"><small>'+esc(item.label)+'</small><h3>'+esc(p.runName||'Run '+p.jobId.slice(-8))+' · Epoch '+p.epoch+'</h3><strong>'+p.allManualAverage.toFixed(2)+'/5</strong><p>'+p.ratedCount+' of '+p.testCount+' Test renders rated · '+p.sessions.length+' sessions</p><p>'+strong+' rated 4–5★ · '+weak+' rated 1–2★</p><small>'+esc(item.note)+'</small><div class="run-lab-feature-actions"><button type="button" data-lab-feature="inspect" data-lab-job="'+esc(p.jobId)+'" data-lab-epoch="'+p.epoch+'">Inspect renders</button><button type="button" data-lab-feature="test" data-lab-job="'+esc(p.jobId)+'" data-lab-epoch="'+p.epoch+'">Prepare 10 tests</button></div></div>'+
        (examples?'<div class="run-lab-feature-previews" style="--preview-count:'+renders.length+'" aria-label="Saved Test render examples, rated first">'+examples+'</div>':'')+'</div>';
    }).join('');
  }
  function labHistory(){
    var host=lab('history');
    if(!labInventory){host.textContent='Finding current and archived run metadata…';return;}
    var records=labInventory.runs||[],archive=records.filter(function(p){return !!p.archive;});
    var ratedRuns=new Set((labSnapshot&&labSnapshot.epochs||[]).filter(function(p){return p.ratedCount>0;}).map(function(p){return p.jobId;}));
    var missing=records.filter(function(p){return !ratedRuns.has(p.jobId);});
    var values=function(summary){
      var parts=[];
      if(summary.rank!=null)parts.push('Rank '+summary.rank);
      if(summary.lr!=null)parts.push('LR '+summary.lr);
      if(summary.capturedItems!=null)parts.push(summary.capturedItems+' items');
      return parts.join(' · ');
    };
    host.innerHTML='<div class="run-lab-history-summary"><strong>'+records.length+' runs found</strong><span>'+archive.length+' archives · '+ratedRuns.size+' runs with rated Test evidence · '+missing.length+' runs without surviving ratings</span></div>'+
      (archive.length?'<details><summary>Archived training configurations ('+archive.length+')</summary>'+
      archive.map(function(p){
        var sum=values(p.runSummary||{});
        return '<div class="run-lab-history-row"><div><strong>'+esc(p.label)+'</strong><small>Selected epoch '+(p.selectedEpoch==null?'unknown':p.selectedEpoch)+' · '+esc(sum||'No compact configuration saved')+'</small></div><small>'+ (ratedRuns.has(p.jobId)?'Rated Test evidence':'No surviving rated Test evidence')+'</small></div>';
      }).join('')+'</details>':'<p class="run-lab-footnote">No archived runs were found for this Set.</p>')+
      '<p class="run-lab-footnote">Archived selection is not a measured quality result. Detailed loss and timing are read only when you request AI Insights.</p>';
    if(labInventory.warnings&&labInventory.warnings.length){
      var count=labInventory.warnings.length;
      host.insertAdjacentHTML('beforeend','<details><summary>'+count+' training-history notice'+(count===1?'':'s')+'</summary><p class="run-lab-footnote">'+esc(labInventory.warnings.join(' · '))+'</p></details>');
    }
  }
  function labDiscoveries(){
    var group=labGroup(),hidden=new Set(labSnapshot.hiddenVlGroups||[]);
    var attributes=(group&&group.attributes||[]).slice().sort(function(a,b){
      return Number(hidden.has(a.id||a.label))-Number(hidden.has(b.id||b.label));
    });
    lab('discoveries').innerHTML=attributes.length?attributes.map(function(a){
      var key=a.id||a.label,checked=!hidden.has(key);
      return '<div class="run-lab-insight'+(checked?'':' is-muted')+'"><div><label class="run-lab-insight-choice"><input type="checkbox" data-insights-group="'+esc(key)+'"'+(checked?' checked':'')+'><strong>'+esc(a.label)+'</strong></label><span>'+(100*a.matched).toFixed(0)+'% · '+a.judgments+' judgments</span></div><div class="run-lab-meter"><i style="width:'+(100*a.matched)+'%"></i></div></div>';
    }).join('')+'<p class="run-lab-footnote">Uncheck irrelevant attributes for this Set. Historical VL evidence is unchanged; rankings still use manual ratings.</p>':
      labEmpty('No VL judgments in this evaluation group.');
  }
  function labResults(){
    var points=labPoints(),ranked=labRanked(),visible=labShowAll?ranked:ranked.slice(0,12);
    var leaders=labLeaders(ranked);
    labFeatured(ranked);
    lab('contenders').innerHTML=ranked.length?visible.map(function(p,i){
      return '<div class="run-lab-contender"><b class="run-lab-position">'+(i+1)+'</b><div><strong>'+esc(p.runName||'Run '+p.jobId.slice(-8))+' · Epoch '+p.epoch+'</strong><small>'+p.ratedCount+' of '+p.testCount+' Test renders rated · '+p.sessions.length+' sessions</small></div><div class="run-lab-score"><b>'+p.allManualAverage.toFixed(2)+'/5</b><small>'+p.ratedCount+' ratings</small></div><button data-lab-job="'+esc(p.jobId)+'" data-lab-epoch="'+p.epoch+'">Inspect</button></div>';
    }).join('')+(ranked.length>12&&!labShowAll?'<button class="run-lab-more" type="button" data-lab-show-all>Show all '+ranked.length+' rated epochs</button>':''):
      labEmpty('No rated Test renders yet. Rate generated previews in Test sessions to identify contenders.');
    var total=points.reduce(function(n,p){return n+p.testCount;},0);
    var rated=points.reduce(function(n,p){return n+p.ratedCount;},0);
    var reviewed=points.reduce(function(n,p){return n+p.vlReviewedCount;},0);
    lab('coverage').innerHTML=total?[['Manually rated',rated],['VL-reviewed',reviewed]].map(function(row){
      return '<div class="run-lab-progress"><div><b>'+row[0]+'</b><span>'+row[1]+' / '+total+' Test renders</span></div><div class="run-lab-meter"><i style="width:'+(100*row[1]/total)+'%"></i></div></div>';
    }).join('')+'<p class="run-lab-footnote">Linked Test renders only; each render can have both a rating and a VL review.</p>':
      labEmpty('No generated Test renders linked to a training epoch.');
    var reviewable=Number((labSnapshot.coverage||{}).reviewableUnrated||0);
    var tooManyUnrated=reviewable>0&&total>0&&rated<total/2;
    if(tooManyUnrated||!ranked.length&&reviewable>0){
      lab('challenge-title').textContent='Improve your evidence: '+reviewable+' unrated renders available';
      lab('challenge-description').textContent='Blind-rate existing Test results without revealing their checkpoints. '+rated+' of '+total+' linked results have saved ratings.';
      lab('challenge-actions').innerHTML='<button type="button" data-lab-action="review">Blind rate</button><button type="button" data-lab-action="inspect">Inspect a contender</button>';
    }else if(leaders.primary&&leaders.alternate){
      var different=leaders.supported&&leaders.highest!==leaders.primary;
      lab('challenge-title').textContent=different?'Compare supported versus highest average':'Compare your leading rated epochs';
      lab('challenge-description').textContent=(leaders.supported?'Best-supported':'Provisional leader')+' '+leaders.primary.allManualAverage.toFixed(2)+'/5 ('+leaders.primary.ratedCount+' ratings) versus '+(different?'highest average':'next highest')+' '+leaders.alternate.allManualAverage.toFixed(2)+'/5 ('+leaders.alternate.ratedCount+' ratings). At least 5 ratings are needed for a supported contender.';
      lab('challenge-actions').innerHTML='<button type="button" data-lab-action="inspect">Inspect leader</button><button type="button" data-lab-action="challenger">Inspect '+(different?'highest average':'runner-up')+'</button>'+(reviewable?'<button type="button" data-lab-action="review">Blind rate</button>':'');
    }else{
      lab('challenge-title').textContent=reviewable?'Review existing unrated Test renders':'Explore what your training history reveals';
      lab('challenge-description').textContent=reviewable?'Review saved results before generating more Tests.':'Ask Director to compare active and archived training evidence.';
      lab('challenge-actions').innerHTML=(reviewable?'<button type="button" data-lab-action="review">Blind rate</button>':'')+'<button type="button" data-lab-action="ai">AI Insights</button><button type="button" data-lab-action="detail">Detailed evidence</button>';
    }
    lab('mission-meter').max=total||1;
    lab('mission-meter').value=rated;
    lab('mission-metrics').textContent=rated+' / '+total+' linked Test renders rated';
    lab('mission-hint').textContent=reviewable?reviewable+' available to blind-rate':'No available unrated Test media';
    lab('status').textContent=rated+' rated of '+total+' linked Test renders · '+ranked.length+' rated epochs across '+new Set(points.filter(function(p){return p.ratedCount>0;}).map(function(p){return p.jobId;})).size+' runs. Manual averages combine saved ratings from every Test session.';
    labChart();
  }
  function labChart(){
    var runId=lab('run').value;
    var points=labPoints().filter(function(p){return p.ratedCount>0&&p.allManualAverage!=null&&(!runId||p.jobId===runId);});
    if(!points.length){lab('chart').innerHTML=labEmpty('No rated epochs to plot for this selection.');return;}
    var lo=Math.min.apply(null,points.map(function(p){return p.epoch;})),hi=Math.max.apply(null,points.map(function(p){return p.epoch;}));
    var runs=new Map();
    points.forEach(function(p){if(!runs.has(p.jobId))runs.set(p.jobId,[]);runs.get(p.jobId).push(p);});
    var selected=!!lab('run').value,palette=['#f3b657','#83c6e9','#8bd6a7','#c4acef'];
    var paths=Array.from(runs.values()).map(function(series,i){
      series.sort(function(a,b){return a.epoch-b.epoch;});
      var xy=function(p){return [36+(p.epoch-lo)/(hi-lo||1)*600,175-(p.allManualAverage/5)*148];};
      var path=selected?'<path d="'+series.map(function(p,j){var a=xy(p);return (j?'L':'M')+a[0].toFixed(1)+','+a[1].toFixed(1);}).join(' ')+'" fill="none" stroke="'+palette[i%palette.length]+'" stroke-width="2.5"/>':'';
      return path+series.map(function(p){var a=xy(p);return '<circle cx="'+a[0]+'" cy="'+a[1]+'" r="4" fill="'+palette[i%palette.length]+'"><title>'+esc(p.runName||p.jobId)+' · Epoch '+p.epoch+': '+p.allManualAverage.toFixed(2)+'/5 ('+p.ratedCount+' ratings)</title></circle>';}).join('');
    });
    lab('chart').innerHTML='<svg viewBox="0 0 680 195" role="img" aria-label="Saved manual ratings by epoch and run"><path d="M36 15V175H645" stroke="currentColor" stroke-opacity=".25" fill="none"/>'+paths.join('')+'</svg><p class="run-lab-footnote">'+(selected?'Measured epochs for the selected run.':'All rated epochs · select a run to follow its trajectory.')+'</p>';
  }
  var evalTimer=null,evalBusy=false,evalInFlight=false,evalVisible=false,evalGeneration=0,evalPresentation='';
  function renderEvaluation(data){
    var e=data&&data.evaluation||{},total=Number(e.total||0),done=Number(e.completed||0),queued=Number(e.queued||0),running=Number(e.running||0),actionable=Number(e.actionable||0);
    var presentation=JSON.stringify([e,evalBusy]);
    if(evalPresentation===presentation)return;
    evalPresentation=presentation;
    lab('eval-meter').max=total||1;lab('eval-meter').value=done;
    lab('eval-percent').textContent=total?Math.round(done*100/total)+'%':'—';
    lab('eval-count').textContent=done+' / '+total+' renders evaluated';
    lab('eval-status').textContent=(running?running+' running · ':'')+(queued?queued+' queued · ':'')+
      (Number(e.failed||0)?e.failed+' failed · ':'')+
      (Number(e.stopped||0)?e.stopped+' stopped · ':'')+
      (actionable?actionable+' to evaluate':total&&done===total?'All caught up!':queued||running?'Evaluation in progress':'No available renders')+
      (Number(e.unavailable||0)?' · '+e.unavailable+' unavailable':'');
    lab('eval-start').disabled=evalBusy||!actionable;
    lab('eval-start').textContent=evalBusy?'Submitting…':actionable?'Evaluate missing '+actionable:
      queued||running?'Evaluation in progress':total&&done===total?'All evaluated ✓':'No renders to evaluate';
    lab('eval-stop').disabled=evalBusy||!queued&&!running;
  }
  function evalRequest(operation,criteria,scope){
    return fetch('/fs/test_generations',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:scope,operation:operation,criteria:criteria||{}})})
      .then(function(response){return response.json().then(function(data){
        if(!response.ok||data.ok===false)throw Error(data.error||'Test evaluation failed.');
        return data;
      });});
  }
  function evalRefresh(){
    if(!evalVisible||evalBusy||evalInFlight)return;
    var serial=evalGeneration,owner=folder;
    evalInFlight=true;
    return evalRequest('test_evaluation_progress',{},owner).then(function(data){
      if(serial===evalGeneration)renderEvaluation(data);
    }).catch(function(exc){
      if(serial!==evalGeneration)return;
      clearInterval(evalTimer);evalTimer=null;evalPresentation='';
      lab('eval-status').textContent='Evaluation progress failed: '+String(exc.message||exc);
      lab('eval-start').disabled=true;lab('eval-stop').disabled=true;
      error(exc);
    }).finally(function(){evalInFlight=false;});
  }
  function evalAction(operation){
    if(evalBusy)return;
    var serial=++evalGeneration,owner=folder;evalBusy=true;evalPresentation='';lab('eval-start').disabled=true;lab('eval-stop').disabled=true;
    lab('eval-status').textContent=operation==='test_evaluate_missing'?'Submitting missing evaluations…':'Stopping Test evaluations…';
    var work=operation==='test_evaluate_missing'?loadCaptionVisionCapabilities().then(function(){
      var model=getCaptionVisionModelId();if(!model)throw Error('Select a Vision model first.');return evalRequest(operation,{model:model},owner);
    }):evalRequest(operation,{},owner);
    return Promise.resolve(work).then(function(data){
      if(serial===evalGeneration){evalBusy=false;renderEvaluation(data);}
    }).catch(function(exc){
      if(serial===evalGeneration)lab('eval-status').textContent='Evaluation request failed: '+String(exc.message||exc);
      error(exc);
    }).finally(function(){evalBusy=false;evalRefresh();});
  }
  lab('eval-start').onclick=function(){evalAction('test_evaluate_missing');};
  lab('eval-stop').onclick=function(){evalAction('test_evaluation_stop');};
  window.runAnalyticsSetVisible=function(visible){
    evalVisible=visible;evalGeneration++;
    clearInterval(evalTimer);evalTimer=null;
    if(visible){evalRefresh();evalTimer=setInterval(evalRefresh,4000);}
  };
  function labRender(){
    var totals=labSnapshot.coverage||{},groups=labSnapshot.cohorts||[];
    lab('summary').innerHTML=[['Test sessions',totals.sessions],['Generated results',totals.generatedPreviews],['Rated previews',totals.ratedPreviews],['VL-reviewed previews',totals.vlReviewedPreviews]].map(function(pair){
      return '<div class="run-lab-stat"><small>'+pair[0]+'</small><strong>'+Number(pair[1]||0).toLocaleString()+'</strong></div>';
    }).join('');
    var old=lab('cohort').value;
    lab('cohort').innerHTML=groups.length?groups.map(function(g){
      return '<option value="'+esc(g.id)+'">'+esc((g.vlModelId||'VL')+' · '+(g.vlQuestionPreview||g.promptPreview||'Evaluation').slice(0,34)+' · '+g.vlJudgments+' checks · '+g.id.slice(0,6))+'</option>';
    }).join(''):'<option value="">No VL groups</option>';
    if(groups.some(function(g){return g.id===old;}))lab('cohort').value=old;
    labDiscoveries();
    labRunRender();
    lab('explorer').innerHTML=(labSnapshot.epochs||[]).length?labSnapshot.epochs.slice().sort(function(a,b){
      return b.ratedCount-a.ratedCount||b.testCount-a.testCount||a.jobId.localeCompare(b.jobId)||a.epoch-b.epoch;
    }).slice(0,15).map(function(p){
      return '<div class="run-lab-explorer-row"><div><strong>'+esc(p.runName||'Run '+p.jobId.slice(-8))+' · Epoch '+p.epoch+'</strong><small>'+p.ratedCount+' rated · '+p.testCount+' Test · '+p.campaignCount+' Campaign results</small></div><button data-lab-job="'+esc(p.jobId)+'" data-lab-epoch="'+p.epoch+'">Inspect results</button></div>';
    }).join(''):labEmpty('No saved generated epoch results in this Set.');
    lab('warnings').textContent=(labSnapshot.warnings||[]).join(' · ');
    labHistory();
  }
  var labAiJob='';
  function labAiStart(){
    if(labAiJob)return;
    var model=getDirectorModelPreference('webcap.director.model');
    if(!model){error(new Error('Select a Director model in the app header before requesting AI Insights.'));return;}
    var origin=folder;
    lab('ai-panel').classList.remove('hidden');
    lab('ai-panel').scrollIntoView({behavior:'smooth',block:'start'});
    lab('ai-result').replaceChildren();
    lab('ai-facts').textContent='';
    lab('ai-status').textContent='Collecting archived training metrics and saved ratings…';
    lab('ai').disabled=true;
    function send(body){
      return fetch('/fs/run_analytics/interpret',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(Object.assign({folder:origin,mode:'insights'},body))})
        .then(function(response){return response.json().then(function(data){
          if(!response.ok||!data.ok)throw new Error(data.error||'AI Insights request failed.');
          return data;
        });});
    }
    send({previewOnly:true}).then(function(preview){
      if(origin!==folder)throw new Error('Insights Set changed during evidence collection.');
      lab('ai-facts').textContent=JSON.stringify(preview.facts,null,2);
      lab('ai-status').textContent='Submitting reviewed facts to Director…';
      return send({directorModel:model,reviewedFacts:JSON.stringify(preview.facts)});
    }).then(function(response){
      var job=response.job;
      if(!job||!job.jobId)throw new Error('Director did not return a job.');
      labAiJob=job.jobId;
      trackTransientLlmJob(job);
      lab('ai-stop').classList.remove('hidden');
      function poll(){
        return fetch('/fs/director/job?job='+encodeURIComponent(job.jobId)+'&consume=1')
          .then(function(response){return response.json().then(function(data){
            if(!response.ok||data.ok===false)throw new Error(data.error||'Director status unavailable.');
            return data;
          });}).then(function(data){
            var status=data.job||{};
            if(status.status==='completed')return status.result;
            if(['failed','interrupted','stopped','cancelled'].includes(status.status))throw new Error(status.error||'Director '+status.status);
            if(origin===folder)lab('ai-status').textContent=status.status==='queued'?'Queued in Director lane…':'Director is interpreting training evidence…';
            return new Promise(function(resolve){setTimeout(resolve,1500);}).then(poll);
          });
      }
      return poll();
    }).then(function(result){
      if(origin!==folder)return;
      var interpretation=result&&result.analysis;
      if(!interpretation)throw new Error('Director produced no structured AI Insights.');
      lab('ai-status').textContent='AI interpretation complete — hypotheses require validation.';
      var titles={observed:'Observed evidence',hypotheses:'Possible patterns',tryNext:'What to test next',limits:'What remains uncertain'};
      lab('ai-result').innerHTML=['observed','hypotheses','tryNext','limits'].map(function(key){
        return '<section><h4>'+titles[key]+'</h4><p>'+esc(interpretation[key]||'No findings reported.')+'</p></section>';
      }).join('');
    }).catch(function(exc){
      if(origin===folder){
        lab('ai-status').textContent='AI Insights unavailable: '+String(exc.message||exc);
        error(exc);
      }
    }).finally(function(){
      labAiJob='';
      lab('ai').disabled=false;
      lab('ai-stop').classList.add('hidden');
    });
  }
  lab('ai').onclick=labAiStart;
  lab('ai-stop').onclick=function(){
    if(!labAiJob)return;
    lab('ai-status').textContent='Stopping Director interpretation…';
    cancelCaptionAssistJob(labAiJob).catch(error);
  };
  var reviewItems=[],reviewIndex=0,reviewRated=0,reviewSkipped=0,reviewBusy=false;
  var reviewTotal=0,reviewExcluded=[],reviewExhausted=false,reviewLoadFailed=false,reviewSession=0;
  function labReviewApi(operation,criteria,endpoint){
    return fetch(endpoint||'/fs/epoch_finder',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:folder,operation:operation,criteria:criteria||{}})})
      .then(function(response){return response.json().then(function(data){
        if(!response.ok||data.ok===false)throw new Error(data.error||'Insights action failed.');
        return data;
      });});
  }
  function labReviewProgress(){
    var current=reviewItems[reviewIndex],completed=reviewRated+reviewSkipped;
    lab('review-meter').max=Math.max(1,reviewTotal);
    lab('review-meter').value=Math.min(completed,reviewTotal);
    lab('review-progress').textContent=(current?'Render '+(reviewIndex+1)+' · ':'')+
      reviewRated+' rated · '+reviewSkipped+' skipped · '+Math.max(0,reviewTotal-completed)+' remaining';
  }
  function labReviewButtons(){
    var current=reviewItems[reviewIndex],done=!current;
    labReviewProgress();
    lab('review-stars').classList.toggle('hidden',done);
    lab('review-dialog').classList.toggle('is-complete',done&&reviewExhausted);
    lab('review-back').classList.toggle('hidden',reviewIndex===0);
    lab('review-skip').classList.toggle('hidden',done||!!current.reviewRating);
    lab('review-next').classList.toggle('hidden',!reviewLoadFailed&&(done||!(current.reviewRating||current.reviewSkipped)));
    lab('review-next').textContent=reviewLoadFailed?'Retry loading →':'Next →';
    lab('review-undo').classList.toggle('hidden',done||!current.reviewRating);
  }
  function labReviewRender(){
    var current=reviewItems[reviewIndex],done=!current;
    labReviewButtons();
    lab('review-reveal').textContent='';
    lab('review-status').textContent='';
    lab('review-media').replaceChildren();
    lab('review-wildcards').replaceChildren();
    lab('review-prompt').textContent='';
    if(done){
      if(reviewLoadFailed){
        lab('review-progress').textContent=reviewRated+' rated · '+reviewSkipped+' skipped · Loading interrupted';
        lab('review-status').textContent='Could not load more renders. Use Retry loading to continue.';
      }
      if(reviewExhausted){
        lab('review-progress').textContent=reviewItems.length
          ? 'All available renders reviewed · '+reviewRated+' rated · '+reviewSkipped+' skipped'
          : 'No available unrated renders';
        lab('review-status').textContent=reviewItems.length
          ? 'Review complete. Go Back to correct a rating or close whenever you like.'
          : 'No reviewable saved Test media found. Historical outputs may be unavailable or unlinked.';
      }
      return;
    }
    var url='/fs/test_generations/media?folder='+encodeURIComponent(folder)+'&session='+encodeURIComponent(current.session)+'&media='+encodeURIComponent(current.mediaFile);
    var video=/\.(mp4|webm|mov|mkv)$/i.test(current.mediaFile)||current.mediaKind==='video';
    var media=document.createElement(video?'video':'img');
    media.src=url;
    if(video){media.controls=true;media.preload='auto';media.playsInline=true;media.muted=true;media.defaultMuted=true;media.autoplay=true;media.loop=true;}
    else {media.alt='Test render under blind review';}
    lab('review-media').appendChild(media);
    var wildcards=(current.wildcards||[]).map(function(item){return typeof item==='string'?item:(item&&(item.phrase||item.value||item.label))||'';}).filter(Boolean);
    lab('review-wildcards').innerHTML=wildcards.length?wildcards.map(function(value){return '<span>'+esc(value)+'</span>';}).join(''):'<p class="run-lab-review-no-wildcards">No wildcard selections recorded for this render. See the actual prompt below.</p>';
    lab('review-prompt').textContent=current.prompt||'No resolved prompt recorded.';
    if(current.reviewRating){
      lab('review-reveal').textContent='Rated '+current.reviewRating+'/5 · Choose another score to correct it.';
    }else if(current.reviewSkipped){
      lab('review-reveal').textContent='Skipped · You can rate this render now.';
    }
  }
  function labReviewLoad(){
    var session=reviewSession;
    reviewBusy=true;
    reviewLoadFailed=false;
    labReviewRender();
    lab('review-progress').textContent='Finding unrated saved renders…';
    lab('review-status').textContent='';
    // Keep previously visited renders for Back, without asking for them again.
    var excluded=reviewItems.map(function(item){return item.id;}).concat(reviewExcluded);
    return labReviewApi('run_insights_review',{excluded:excluded}).then(function(data){
      if(session!==reviewSession)return;
      var batch=Array.isArray(data.items)?data.items:[];
      reviewTotal=Math.max(reviewTotal,reviewRated+reviewSkipped+Number(data.remaining||0));
      Array.prototype.push.apply(reviewItems,batch);
      reviewExhausted=!batch.length;
    }).catch(function(exc){
      if(session!==reviewSession)return;
      reviewLoadFailed=true;
      error(exc);
      lab('review-status').textContent=String(exc.message||exc);
    }).finally(function(){
      if(session!==reviewSession)return;
      reviewBusy=false;
      // A failed load is not the same thing as finishing the review.
      var loadError=lab('review-status').textContent;
      labReviewRender();
      if(loadError)lab('review-status').textContent=loadError;
    });
  }
  function labReviewOpen(){
    ++reviewSession;
    reviewItems=[];reviewIndex=0;reviewRated=0;reviewSkipped=0;
    reviewTotal=0;reviewExcluded=[];reviewExhausted=false;reviewLoadFailed=false;reviewBusy=false;
    lab('review-dialog').showModal();
    labReviewLoad();
  }
  function labReviewAdvance(skipped){
    if(reviewBusy)return;
    var item=reviewItems[reviewIndex];
    if(!item){if(reviewLoadFailed)labReviewLoad();return;}
    if(skipped){
      if(item.reviewRating)return;
      if(!item.reviewSkipped){
        item.reviewSkipped=true;
        reviewSkipped++;
        reviewExcluded.push(item.id);
      }
    }else if(!item.reviewRating&&!item.reviewSkipped)return;
    reviewIndex++;
    if(reviewIndex<reviewItems.length||reviewExhausted)labReviewRender();
    else labReviewLoad();
  }
  function labReviewBack(){
    if(reviewBusy||reviewIndex===0)return;
    --reviewIndex;
    labReviewRender();
  }
  function labReviewRate(rating){
    var item=reviewItems[reviewIndex];
    if(!item||reviewBusy||rating<1||rating>5)return;
    var session=reviewSession,saved=false;
    reviewBusy=true;
    Array.from(lab('review-stars').querySelectorAll('button')).forEach(function(b){b.disabled=true;});
    labReviewApi('test_rate_result',{session:item.session,mediaFile:item.mediaFile,rating:rating},'/fs/test_generations')
      .then(function(){
        if(session!==reviewSession)return;
        if(!item.reviewRating)reviewRated++;
        if(item.reviewSkipped){
          reviewSkipped--;
          item.reviewSkipped=false;
          reviewExcluded=reviewExcluded.filter(function(key){return key!==item.id;});
        }
        item.reviewRating=rating;
        saved=true;
      }).catch(function(exc){
        if(session!==reviewSession)return;
        error(exc);
        lab('review-status').textContent=String(exc.message||exc);
      }).finally(function(){
        if(session!==reviewSession)return;
        reviewBusy=false;
        Array.from(lab('review-stars').querySelectorAll('button')).forEach(function(b){b.disabled=false;});
        if(saved)labReviewAdvance(false);
      });
  }
  function labReviewUndo(){
    var item=reviewItems[reviewIndex];
    if(!item||!item.reviewRating||reviewBusy)return;
    var session=reviewSession;
    reviewBusy=true;
    labReviewApi('test_rate_result',{session:item.session,mediaFile:item.mediaFile,rating:0},'/fs/test_generations')
      .then(function(){
        if(session!==reviewSession)return;
        --reviewRated;
        item.reviewRating=0;
        labReviewRender();
      }).catch(function(exc){
        if(session!==reviewSession)return;
        error(exc);
        lab('review-status').textContent=String(exc.message||exc);
      }).finally(function(){if(session===reviewSession)reviewBusy=false;});
  }
  function labLoad(){
    evalRefresh();
    var serial=++labRequest,scope=folder;if(!labSnapshot)lab('status').textContent='Reading recorded Test and Campaign evidence…';
    fetch('/fs/epoch_finder',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({folder:scope,operation:'run_analytics_overview'})})
      .then(function(r){return r.json().then(function(d){if(!r.ok||!d.ok)throw Error(d.error||'Could not load evidence');return d;});})
      .then(function(d){
        if(serial!==labRequest||scope!==folder)return;
        if(JSON.stringify(labSnapshot)!==JSON.stringify(d)){labSnapshot=d;labRender();}
        return labReviewApi('run_insights_inventory').then(function(details){
          if(serial!==labRequest||scope!==folder)return;
          if(JSON.stringify(labInventory)!==JSON.stringify(details)){labInventory=details;labHistory();}
        }).catch(function(e){
          if(serial!==labRequest||scope!==folder)return;
          labInventory=null;lab('history').textContent='Training history unavailable: '+String(e.message||e);
          error(e);
        });
      })
      .catch(function(e){if(serial!==labRequest)return;labSnapshot=null;lab('status').textContent='Overview failed: '+String(e.message||e);error(e);});
  }
  lab('refresh').onclick=labLoad;
  Array.prototype.forEach.call(document.querySelectorAll('#run-analytics-screen .epoch-finder-sidebar details'),function(details){details.addEventListener('toggle',function(){if(details.open)labEnsureDetailIndex();});});
  lab('cohort').onchange=labDiscoveries;
  lab('discoveries').onchange=function(event){
    var input=event.target.closest('[data-insights-group]');if(!input)return;
    var hidden=new Set(labSnapshot.hiddenVlGroups||[]);
    if(input.checked)hidden.delete(input.dataset.insightsGroup);else hidden.add(input.dataset.insightsGroup);
    Array.from(lab('discoveries').querySelectorAll('input')).forEach(function(box){box.disabled=true;});
    labReviewApi('run_insights_groups',{hiddenVlGroups:Array.from(hidden)}).then(function(data){
      labSnapshot.hiddenVlGroups=data.hiddenVlGroups;labDiscoveries();
    }).catch(function(exc){error(exc);labDiscoveries();});
  };
  lab('featured').onclick=function(event){
    var b=event.target.closest('[data-lab-feature]');if(!b)return;
    if(b.dataset.labFeature==='inspect')window.runAnalyticsViewEpoch(b.dataset.labJob,Number(b.dataset.labEpoch));
    else window.testGenerationsPrepareContender(b.dataset.labJob,Number(b.dataset.labEpoch),10);
  };
  lab('review-close').onclick=function(){lab('review-dialog').close();};
  lab('review-dialog').addEventListener('close',function(){
    lab('review-media').replaceChildren();
    if(reviewRated)labLoad();
  });
  lab('review-stars').onclick=function(event){
    var b=event.target.closest('[data-insights-rating]');if(b)labReviewRate(Number(b.dataset.insightsRating));
  };
  lab('review-back').onclick=labReviewBack;
  lab('review-skip').onclick=function(){labReviewAdvance(true);};
  lab('review-next').onclick=function(){labReviewAdvance(false);};
  lab('review-undo').onclick=labReviewUndo;
  lab('review-dialog').addEventListener('keydown',function(event){
    if(event.ctrlKey||event.altKey||event.metaKey||event.target.tagName==='INPUT')return;
    if(/^[1-5]$/.test(event.key)){event.preventDefault();labReviewRate(Number(event.key));}
    if(event.key.toLowerCase()==='s'){event.preventDefault();labReviewAdvance(true);}
    if(event.key==='ArrowLeft'){event.preventDefault();labReviewBack();}
    if(event.key==='ArrowRight'){event.preventDefault();labReviewAdvance(false);}
  });
  lab('run').onchange=labChart;
  lab('sort').onchange=function(){labShowAll=false;labResults();};
  lab('detail').onclick=labDetail;
  ['contenders','explorer'].forEach(function(id){lab(id).onclick=function(event){if(event.target.closest('[data-lab-show-all]')){labShowAll=true;labResults();return;}var b=event.target.closest('[data-lab-job]');if(b)window.runAnalyticsViewEpoch(b.dataset.labJob,Number(b.dataset.labEpoch));};});
  lab('challenge-actions').onclick=function(event){
    var b=event.target.closest('[data-lab-action]');if(!b)return;
    var action=b.dataset.labAction;
    if(action==='detail'){labDetail();return;}
    if(action==='review'){labReviewOpen();return;}
    if(action==='ai'){labAiStart();return;}
    var leaders=labLeaders(labRanked()),p=action==='challenger'?leaders.alternate:(leaders.primary||labPoints()[0]);
    if(p)window.runAnalyticsViewEpoch(p.jobId,p.epoch);else labDetail();
  };
})();
