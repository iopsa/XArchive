(function(){
  var stack=[{id:'',name:'Root'}], items=[], renderSeq=0, loadSeq=0, truncated=false;
  var renderLimit=500, searchQuery='', searchNextOffset=null, previewItems=[], previewIndex=-1;
  var sortKey=null, sortDir=1, statusCache={}, searchMode=false;
  // Deep-link: folder stack lives in the URL hash so refresh/share/back work.
  // Deep-link hash is scrambled (base64url) so folder ids/names are not
  // readable in the URL. Cosmetic only: ids still appear in API responses.
  function hashFor(st){
    if(st.length<2)return '';
    // Fixed-length 10-char folder code, same size at any depth.
    var last=st[st.length-1];
    if(last.code)return '#'+last.code;
    var raw=JSON.stringify(st.slice(1));
    var b64=btoa(unescape(encodeURIComponent(raw)))
      .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    return '#'+b64;
  }
  function stackToHash(){return hashFor(stack);}
  function copyText(text,okMsg){
    var done=function(){showToast(okMsg||'Link copied');};
    var fallback=function(){
      var ta=document.createElement('textarea');
      ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
      document.body.appendChild(ta);ta.select();
      var ok=false;
      try{ok=document.execCommand('copy');}catch(e){}
      ta.remove();
      if(ok)done();else showToast('Copy failed');
    };
    if(navigator.clipboard&&navigator.clipboard.writeText)
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    else fallback();
  }
  function stackFromHash(){
    var h=location.hash.replace(/^#/,'');
    var out=[{id:'',name:'Root'}];
    if(!h)return out;
    if(/^[A-Za-z0-9_-]{10}$/.test(h)){
      out.push({id:'f.'+h,name:'',code:h});
      return out;
    }
    try{
      var b64=h.replace(/-/g,'+').replace(/_/g,'/');
      while(b64.length%4)b64+='=';
      var parsed=JSON.parse(decodeURIComponent(escape(atob(b64))));
      if(Array.isArray(parsed))parsed.forEach(function(c){
        if(c&&c.id&&c.name)out.push({id:String(c.id),name:String(c.name)});
      });
      return out;
    }catch(e){}
    // Legacy plain format (id~name/id~name) from older shared links.
    h.split('/').forEach(function(part){
      var i=part.indexOf('~');
      if(i>0)try{
        out.push({id:decodeURIComponent(part.slice(0,i)),
                  name:decodeURIComponent(part.slice(i+1))});
      }catch(e){}
    });
    return out;
  }
  function navigate(){
    searchMode=false;
    var h=stackToHash();
    if(location.hash!==h)history.pushState(null,'',h||location.pathname);
    load();
  }
  window.addEventListener('popstate',function(){
    stack=stackFromHash();q.value='';searchMode=false;load();
  });
  var rows=document.getElementById('rows'), state=document.getElementById('state'),
      crumbs=document.getElementById('crumbs'), q=document.getElementById('q'),
      copyFolderBtn=document.getElementById('copyFolder'),
      moreBtn=document.getElementById('moreBtn');
  function previewKind(it){
    var mime=(it.mime_type||'').toLowerCase();
    if(/^(image|video|audio)\//.test(mime))return mime.split('/')[0];
    if(mime==='application/pdf')return 'pdf';
    if((mime.indexOf('text/')===0&&mime!=='text/html')||
       mime==='application/json'||mime==='application/xml')return 'text';
    return null;
  }
  function fmtSize(n){ if(n==null) return '—'; if(!n) return '0 B'; var u=['B','KB','MB','GB','TB'],i=0;
    while(n>=1024&&i<u.length-1){n/=1024;i++;} return n.toFixed(i?n<10?1:0:0)+' '+u[i]; }
  function fmtDate(s){ if(!s) return '—'; var d=new Date(s);
    if(isNaN(d))return '—';
    var p=function(x){return (x<10?'0':'')+x;};
    return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate()); }
  function renderCrumbs(){
    crumbs.textContent='';
    stack.forEach(function(c,i){
      if(i){var sep=document.createElement('span');sep.textContent='/';crumbs.appendChild(sep);}
      var b=document.createElement('button');b.textContent=c.name;
      b.onclick=function(){stack=stack.slice(0,i+1);navigate();};
      crumbs.appendChild(b);
    });
  }
  // Lazily ask the Worker whether Google has blocked each visible file
  // (malware/spam). Results are KV-cached server-side; here we just cap the
  // fan-out so huge folders do not fire thousands of requests at once.
  function markBlocked(job, reason){
    if(job.nameCell.querySelector('.badge'))return;
    var badge=document.createElement('span');
    badge.className='badge';
    badge.textContent='⚠ Blocked by Google';
    badge.title=reason==='blocked'?'This file cannot be downloaded.':reason;
    // Desktop: badge right after the name, left of the date column.
    // Mobile: under the name, where there is room for it.
    if(window.matchMedia&&window.matchMedia('(max-width:640px)').matches){
      job.nameCell.appendChild(badge);
    }else{
      badge.classList.add('badge-side');
      job.nameCell.style.display='flex';
      job.nameCell.style.alignItems='center';
      job.nameCell.style.gap='10px';
      job.nameCell.appendChild(badge);
    }
    if(job.link){job.link.remove();}
  }
  function checkStatuses(jobs, seq){
    // Batch endpoint: 50 files per request instead of one request per file.
    var pending=[];
    jobs.forEach(function(job){
      if(statusCache[job.id]!==undefined){
        if(statusCache[job.id])markBlocked(job,statusCache[job.id]);
      }else pending.push(job);
    });
    var chunks=[];
    for(var i=0;i<pending.length;i+=50)chunks.push(pending.slice(i,i+50));
    var idx=0;
    function next(){
      if(seq!==renderSeq||idx>=chunks.length)return;
      var chunk=chunks[idx++];
      var ids=chunk.map(function(j){return encodeURIComponent(j.id);}).join(',');
      fetch('/api/status?ids='+ids)
        .then(function(r){return r.ok?r.json():null;})
        .then(function(d){
          if(!d||!d.results)return;
          chunk.forEach(function(job){
            var s=d.results[job.id];
            if(!s)return;
            // Temporary quota state is not a verdict; do not cache it.
            if(!s.unavailable)
              statusCache[job.id]=s.blocked?(s.reason||'blocked'):false;
            if(s.blocked&&seq===renderSeq)markBlocked(job,s.reason||'blocked');
          });
        })
        .catch(function(){})
        .then(next);
    }
    for(var k=0;k<Math.min(4,chunks.length);k++)next();
  }
  function typeLabel(it){
    if(it.is_folder) return 'Dir';
    var m=(it.mime_type||'').toLowerCase();
    var ext=(it.name.split('.').pop()||'').toLowerCase();
    var byMime={
      'application/pdf':'Pdf','application/zip':'Zip',
      'application/gzip':'Arc','application/x-tar':'Arc',
      'application/x-7z-compressed':'Arc','application/x-rar-compressed':'Arc',
      'application/x-iso9660-image':'Iso','application/octet-stream':'File',
      'application/x-msdownload':'Exe','application/x-executable':'Exe',
      'application/vnd.android.package-archive':'Apk',
      'text/plain':'Txt','text/markdown':'Txt','text/csv':'Csv',
      'application/json':'Json',
      'application/msword':'Doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'Doc',
      'application/vnd.ms-excel':'Xls',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'Xls',
      'application/vnd.ms-powerpoint':'Ppt',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation':'Ppt'
    };
    if(byMime[m]) return byMime[m];
    if(m.indexOf('image/')===0) return 'Img';
    if(m.indexOf('video/')===0) return 'Vid';
    if(m.indexOf('audio/')===0) return 'Aud';
    if(m.indexOf('text/')===0) return 'Txt';
    var byExt={iso:'Iso',zip:'Zip',rar:'Arc','7z':'Arc',tar:'Arc',gz:'Arc',
      exe:'Exe',msi:'Exe',apk:'Apk',pdf:'Pdf',txt:'Txt',md:'Txt',csv:'Csv',json:'Json',
      jpg:'Img',jpeg:'Img',png:'Img',gif:'Img',webp:'Img',svg:'Img',
      mp4:'Vid',mkv:'Vid',webm:'Vid',mov:'Vid',mp3:'Aud',flac:'Aud',wav:'Aud',ogg:'Aud',
      doc:'Doc',docx:'Doc',xls:'Xls',xlsx:'Xls',ppt:'Ppt',pptx:'Ppt'};
    if(byExt[ext]) return byExt[ext];
    return ext&&ext!==it.name.toLowerCase()?ext.charAt(0).toUpperCase()+ext.slice(1,8):'File';
  }
  // Type column shows an icon only; the label stays as a tooltip.
  var TYPE_ICONS={
    Dir:'<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    Zip:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M12 3v3M12 9v2M12 14v2M10 18h4"/>',
    Arc:'<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
    Iso:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/>',
    Txt:'<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4M9 12h6M9 16h6"/>',
    Img:'<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m4 18 5-5 3 3 3-3 5 5"/>',
    Vid:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/>',
    Aud:'<path d="M9 18V6l10-2v11"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="15" r="2.5"/>',
    Pdf:'<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4M9 17v-6h2a2 2 0 0 1 0 4H9"/>',
    Exe:'<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m9 15 6-6M9 9h.01M15 15h.01"/>',
    Apk:'<rect x="6" y="8" width="12" height="10" rx="2"/><path d="M9 8 7 4M15 8l2-4M9.5 13h.01M14.5 13h.01M4 12v4M20 12v4"/>',
    Doc:'<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4M9 12h6M9 16h4"/>',
    Xls:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16M12 3v18"/>',
    Ppt:'<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v3M8 21l4-2 4 2"/>',
    Json:'<path d="M8 3H7a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h1M16 3h1a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-1"/>',
    Csv:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16"/>',
    File:'<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4"/>'
  };
  function typeIcon(label){
    var paths=TYPE_ICONS[label]||TYPE_ICONS.File;
    return '<span class="type-ico" title="'+label+'" role="img" aria-label="'+label+'">'+
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" '+
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+paths+'</svg></span>';
  }
  function render(){
    var seq=++renderSeq;
    var needle=q.value.trim().toLowerCase();
    rows.textContent='';
    var shown=items.filter(function(it){return !needle||it.name.toLowerCase().indexOf(needle)>=0;});
    if(sortKey){
      shown=shown.slice().sort(function(a,b){
        if(a.is_folder!==b.is_folder)return a.is_folder?-1:1;
        var x=a[sortKey],y=b[sortKey];
        if(sortKey==='name')return sortDir*String(x).localeCompare(String(y),undefined,{numeric:true,sensitivity:'base'});
        return sortDir*((Number(x)||0)-(Number(y)||0) ||
          String(x).localeCompare(String(y)));
      });
    }
    document.querySelectorAll('th.sortable').forEach(function(th){
      var base=th.dataset.sort==='name'?'Name':th.dataset.sort==='size'?'Size':'Last modified';
      th.textContent=base+(sortKey===th.dataset.sort?(sortDir>0?' ↑':' ↓'):'');
    });
    previewItems=shown.filter(function(it){return !it.is_folder&&previewKind(it);});
    copyFolderBtn.style.display=searchMode?'none':'';
    var visible=shown.slice(0,renderLimit);
    var jobs=[];
    visible.forEach(function(it){
      var tr=document.createElement('tr');
      var t=document.createElement('td');
      if(!it.is_folder&&it.has_thumb&&it.code&&String(it.mime_type||'').indexOf('image/')===0){
        var th=document.createElement('img');th.className='thumb';th.loading='lazy';th.alt='';
        th.src='/api/thumb/f.'+encodeURIComponent(it.code);
        th.onerror=function(){t.innerHTML=typeIcon(typeLabel(it));};
        t.appendChild(th);
      }else t.innerHTML=typeIcon(typeLabel(it));
      var n=document.createElement('td');n.className='name';
      if(it.is_folder){var b=document.createElement('button');b.className='nm';
        b.textContent=it.name+'/';b.title=it.name;
        b.onclick=function(){
          if(searchMode&&it.path_stack&&it.path_stack.length){
            // Rebuild the real breadcrumb from the search result path.
            stack=[{id:'',name:'Root'}].concat(it.path_stack);
            var last=stack[stack.length-1];
            if(last.name!==it.name)stack.push({id:it.id,name:it.name,code:it.code});
            else if(it.code)last.code=it.code;
          }
          else if(searchMode){stack=[{id:'',name:'Root'},{id:it.id,name:it.name,code:it.code}];}
          else stack.push({id:it.id,name:it.name,code:it.code});
          q.value='';navigate();
        };
        n.appendChild(b);}
      else{var sp=document.createElement('span');sp.className='nm';
        sp.textContent=it.name;sp.title=it.name;
        sp.onclick=function(){sp.classList.toggle('full');};
        n.appendChild(sp);}
      if(searchMode&&it.path){
        var sub=document.createElement('div');sub.className='path-sub';
        sub.textContent=it.is_folder
          ? (it.path.split('/').slice(0,-1).join('/')||'Root')
          : (it.path||'Root');
        sub.title=sub.textContent;
        n.appendChild(sub);
      }
      var m=document.createElement('td');m.className='meta hideS';m.textContent=fmtDate(it.modified_time);
      if(it.modified_time)m.title=new Date(it.modified_time).toLocaleString();
      var s=document.createElement('td');s.className='meta';
      s.textContent=(it.is_folder||it.is_native)?'—':fmtSize(it.size);
      var a=document.createElement('td'), link=null;
      if(it.is_folder){
        var fact=document.createElement('div');fact.className='act';
        var fcp=document.createElement('button');fcp.className='icon-btn';
        fcp.title='Copy folder link';fcp.setAttribute('aria-label','Copy link to folder '+it.name);
        fcp.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7L12.5 18.5"/></svg>';
        fcp.onclick=function(){
          var st;
          if(searchMode&&it.path_stack&&it.path_stack.length){
            st=[{id:'',name:'Root'}].concat(it.path_stack);
            if(st[st.length-1].name!==it.name)st.push({id:it.id,name:it.name,code:it.code});
            else if(it.code)st[st.length-1].code=it.code;
          }else if(searchMode){
            st=[{id:'',name:'Root'},{id:it.id,name:it.name,code:it.code}];
          }else{
            st=stack.concat([{id:it.id,name:it.name,code:it.code}]);
          }
          copyText(location.origin+location.pathname+hashFor(st),'Folder link copied');
        };
        fact.appendChild(fcp);
        a.appendChild(fact);
      }
      if(!it.is_folder){
        var act=document.createElement('div');act.className='act';
        var mime=(it.mime_type||'').toLowerCase();
        var previewable=/^(image|video|audio)\//.test(mime)||
          mime==='application/pdf'||
          (mime.indexOf('text/')===0&&mime!=='text/html')||
          mime==='application/json'||mime==='application/xml';
        if(previewable){
          var pv=document.createElement('button');pv.className='icon-btn';
          pv.title='Preview';pv.setAttribute('aria-label','Preview '+it.name);
          pv.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="3"/></svg>';
          pv.onclick=function(){openPreview(it);};
          act.appendChild(pv);
        }
        var cp=document.createElement('button');cp.className='icon-btn';
        cp.title='Copy download link';cp.setAttribute('aria-label','Copy download link for '+it.name);
        cp.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7L12.5 18.5"/></svg>';
        cp.onclick=function(){
          copyText(it.code
            ? location.origin+'/d/'+it.code
            : location.origin+'/api/download/'+encodeURIComponent(it.id));
        };
        act.appendChild(cp);
        var info=document.createElement('button');info.className='icon-btn';
        info.title='File details';info.setAttribute('aria-label','Details for '+it.name);
        info.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
        info.onclick=function(){openDetail(it);};
        act.appendChild(info);
        link=document.createElement('a');link.className='dl';
        link.textContent='Download';
        link.setAttribute('aria-label','Download '+it.name);
        link.href=it.code?'/d/'+encodeURIComponent(it.code):'/api/download/'+encodeURIComponent(it.id);
        act.appendChild(link);
        a.appendChild(act);
        jobs.push({id:it.id,nameCell:n,actCell:a,link:act});
      }
      tr.append(t,n,m,s,a);rows.appendChild(tr);
    });
    state.textContent=shown.length?'':(items.length?'Nothing matches the filter.':'This folder is empty.');
    // Folder summary: counts + total size of what is shown.
    var dirs=0,files=0,total=0;
    shown.forEach(function(it){
      if(it.is_folder)dirs++;else{files++;total+=Number(it.size)||0;}
    });
    var parts=[];
    if(dirs)parts.push(dirs+(dirs===1?' folder':' folders'));
    if(files)parts.push(files+(files===1?' file':' files'));
    if(total)parts.push(fmtSize(total)+' total');
    document.getElementById('summary').textContent=
      parts.length?parts.join(' · ')+((needle&&!searchMode)?' (filtered)':'')+(truncated?' (partial listing)':''):'';
    if(moreBtn){
      if(shown.length>visible.length){
        moreBtn.hidden=false;
        moreBtn.textContent='Show more ('+(shown.length-visible.length)+' more)';
      }else if(searchMode&&searchNextOffset!==null){
        moreBtn.hidden=false;moreBtn.textContent='More results';
      }else moreBtn.hidden=true;
    }
    checkStatuses(jobs,seq);
  }
  function load(){
    var seq=++loadSeq;
    renderLimit=500;searchNextOffset=null;
    renderCrumbs();state.textContent='Reading archive index…';rows.textContent='';document.getElementById('summary').textContent='';
    var cur=stack[stack.length-1];
    fetch('/api/files'+(cur.id?'?folder_id='+encodeURIComponent(cur.id):''))
      .then(function(r){if(!r.ok)throw new Error(r.status);return r.json();})
      .then(function(d){
        if(seq!==loadSeq)return; // a newer navigation superseded this one
        items=d.items||[];truncated=!!d.truncated;
        if(d.path_stack&&d.path_stack.length){
          stack=[{id:'',name:'Root'}].concat(d.path_stack);
          renderCrumbs();
          var short=hashFor(stack);
          if(short&&location.hash!==short)history.replaceState(null,'',short);
        }
        render();
        if(d.truncated)state.textContent='Listing truncated — showing the first '+items.length+' items.';})
      .catch(function(){
        if(seq!==loadSeq)return;
        if(stack.length>1){
          // Stale/invalid deep-link: fall back to Root instead of a dead end.
          stack=[{id:'',name:'Root'}];
          history.replaceState(null,'',location.pathname);
          load();
          state.textContent='That folder could not be opened, showing Root instead.';
          return;
        }
        items=[];rows.textContent='';
        state.textContent='The archive could not be read right now. Please try again later.';
      });
  }
  var toastTimer=null;
  function showToast(msg){
    var toast=document.getElementById('toast');
    toast.textContent=msg;toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer=setTimeout(function(){toast.classList.remove('show');},2000);
  }
  var filterTimer=null;
  if(moreBtn)moreBtn.onclick=function(){
    var needle=q.value.trim().toLowerCase();
    var total=items.filter(function(it){
      return !needle||it.name.toLowerCase().indexOf(needle)>=0;}).length;
    if(total>renderLimit){renderLimit+=500;render();}
    else if(searchMode&&searchNextOffset!==null)runSearch(searchQuery,searchNextOffset);
  };
  q.addEventListener('input',function(){
    renderLimit=500;
    clearTimeout(filterTimer);
    filterTimer=setTimeout(function(){render();},180);
  });
  q.addEventListener('keydown',function(e){
    if(e.key!=='Enter')return;
    var needle=q.value.trim();
    if(needle.length<2)return;
    e.preventDefault();
    runSearch(needle,0);
  });
  function runSearch(needle,offset){
    var seq=++loadSeq;
    searchQuery=needle;
    if(!offset){renderLimit=500;searchNextOffset=null;}
    state.textContent='Searching all folders…';
    fetch('/api/search?q='+encodeURIComponent(needle)+(offset?'&offset='+offset:''))
      .then(function(r){if(!r.ok)throw new Error(r.status);return r.json();})
      .then(function(d){
        if(seq!==loadSeq)return;
        searchMode=true;
        items=offset?items.concat(d.items||[]):(d.items||[]);
        truncated=!!d.truncated;
        searchNextOffset=(d.next_offset===null||d.next_offset===undefined)
          ?null:d.next_offset;
        crumbs.textContent='';
        var b=document.createElement('button');b.textContent='Root';
        b.onclick=function(){stack=[{id:'',name:'Root'}];q.value='';searchMode=false;navigate();};
        crumbs.appendChild(b);
        var sep=document.createElement('span');sep.textContent='/';crumbs.appendChild(sep);
        var label=document.createElement('span');
        label.textContent='Search: '+needle;crumbs.appendChild(label);
        render();
        state.textContent=items.length
          ?(truncated?'Showing the first '+items.length+' matches.':'')
          :'No matches in any folder.';
      })
      .catch(function(){
        if(seq===loadSeq)state.textContent='Search failed. Please try again later.';
      });
  }
  document.querySelectorAll('th.sortable').forEach(function(th){
    th.tabIndex=0;th.setAttribute('role','button');
    th.title='Sort by '+th.textContent;
    var toggle=function(){
      if(sortKey===th.dataset.sort)sortDir=-sortDir;
      else{sortKey=th.dataset.sort;sortDir=1;}
      document.querySelectorAll('th.sortable').forEach(function(o){
        o.removeAttribute('aria-sort');
      });
      th.setAttribute('aria-sort',sortDir>0?'ascending':'descending');
      render();
    };
    th.onclick=toggle;
    th.onkeydown=function(e){
      if(e.key==='Enter'||e.key===' '){e.preventDefault();toggle();}
    };
  });
  // In-page preview for image/video/audio via inline download.
  var preview=document.getElementById('preview'),
      previewBody=document.getElementById('previewBody'),
      previewName=document.getElementById('previewName');
  var lastFocus=null;
  function stepPreview(dir){
    if(!previewItems.length)return;
    var next=previewIndex+dir;
    if(next<0||next>=previewItems.length)return;
    openPreview(previewItems[next]);
  }
  var pvPrev=document.getElementById('previewPrev'),pvNext=document.getElementById('previewNext');
  if(pvPrev)pvPrev.onclick=function(){stepPreview(-1);};
  if(pvNext)pvNext.onclick=function(){stepPreview(1);};
  function openPreview(it){
    previewIndex=previewItems.indexOf(it);
    if(pvPrev)pvPrev.disabled=previewIndex<=0;
    if(pvNext)pvNext.disabled=
      previewIndex<0||previewIndex>=previewItems.length-1;
    if(statusCache[it.id]){
      showToast('Blocked by Google — cannot preview');
      return;
    }
    if(statusCache[it.id]===undefined){
      // Status not known yet: ask first so a blocked file gets the right
      // message instead of a misleading "cannot preview" error.
      fetch('/api/files/'+encodeURIComponent(it.id)+'/status')
        .then(function(r){return r.ok?r.json():null;})
        .then(function(d){
          if(d&&d.blocked){
            statusCache[it.id]=d.reason||'blocked';
            showToast('Blocked by Google — cannot preview');
            render();
          }else{
            if(d&&!d.unavailable)statusCache[it.id]=false;
            openPreviewNow(it);
          }
        })
        .catch(function(){openPreviewNow(it);});
      return;
    }
    openPreviewNow(it);
  }
  function openPreviewNow(it){
    lastFocus=document.activeElement;
    var mime=(it.mime_type||'').toLowerCase();
    var src='/api/download/'+encodeURIComponent(it.id)+'?inline=1';
    previewName.textContent=it.name;previewName.title=it.name;
    previewBody.textContent='';
    var el;
    if(mime==='application/pdf'){
      el=document.createElement('iframe');
      el.title=it.name;
      el.src=src;previewBody.appendChild(el);
      preview.classList.add('open');
      document.getElementById('previewClose').focus();
      return;
    }
    if(mime.indexOf('text/')===0||mime==='application/json'||mime==='application/xml'){
      // Fetch at most 512 KiB and render as plain text (never HTML).
      var pre=document.createElement('pre');
      pre.textContent='Loading…';
      previewBody.appendChild(pre);
      preview.classList.add('open');
      document.getElementById('previewClose').focus();
      var LIMIT=512*1024;
      fetch(src,{headers:{range:'bytes=0-'+(LIMIT-1)}})
        .then(function(r){if(!r.ok&&r.status!==206)throw new Error(r.status);return r.text();})
        .then(function(text){
          pre.textContent=text;
          if((Number(it.size)||0)>LIMIT){
            var note=document.createElement('div');
            note.className='trunc-note';
            note.textContent='Showing the first 512 KiB — download the file for the rest.';
            previewBody.appendChild(note);
          }
        })
        .catch(function(){
          pre.textContent='This file could not be previewed. Please download it instead.';
        });
      return;
    }
    if(mime.indexOf('image/')===0){el=document.createElement('img');el.alt=it.name;}
    else if(mime.indexOf('video/')===0){el=document.createElement('video');el.controls=true;el.autoplay=true;}
    else{el=document.createElement('audio');el.controls=true;el.autoplay=true;}
    var previewFailed=false;
    el.addEventListener('error',function(){
      if(previewFailed)return;previewFailed=true;
      previewBody.textContent='';
      var msg=document.createElement('div');
      msg.style.color='#ece5d3';msg.style.fontFamily="'Ubuntu',system-ui,sans-serif";
      msg.textContent='This format cannot be previewed in the browser. Please download the file instead.';
      previewBody.appendChild(msg);
    },true);
    el.src=src;previewBody.appendChild(el);
    preview.classList.add('open');
    document.getElementById('previewClose').focus();
  }
  function closePreview(){
    preview.classList.remove('open');previewBody.textContent='';
    if(lastFocus&&lastFocus.focus)lastFocus.focus();
  }
  document.getElementById('previewClose').onclick=closePreview;
  preview.addEventListener('click',function(e){if(e.target===preview)closePreview();});
  document.addEventListener('keydown',function(e){
    var previewOpen=preview.classList.contains('open');
    if(e.key==='Escape'&&previewOpen)closePreview();
    if(previewOpen&&e.key==='ArrowLeft')stepPreview(-1);
    if(previewOpen&&e.key==='ArrowRight')stepPreview(1);
    if(e.key==='Escape'&&detail.classList.contains('open'))closeDetail();
    if(e.key==='Tab'&&(previewOpen||detail.classList.contains('open'))){
      // Keep focus inside the open dialog.
      var dialog=previewOpen?preview:detail;
      var focusables=dialog.querySelectorAll('button:not([disabled]),video,audio,[tabindex]');
      if(focusables.length){
        var first=focusables[0],last=focusables[focusables.length-1];
        if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
        else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
      }
    }
    var tag=(document.activeElement||{}).tagName;
    if(e.key==='/'&&!previewOpen&&tag!=='INPUT'&&tag!=='TEXTAREA'){
      e.preventDefault();q.focus();
    }
  });
  // File details: size, modified, type, MD5 checksum (verify downloads).
  var detail=document.getElementById('detail'),
      detailBody=document.getElementById('detailBody'),
      detailName=document.getElementById('detailName');
  function openDetail(it){
    lastFocus=document.activeElement;
    detailName.textContent=it.name;detailName.title=it.name;
    detailBody.textContent='';
    var dl=document.createElement('dl');dl.className='detail-rows';
    function row(label,value,mono){
      var dt=document.createElement('dt');dt.textContent=label;
      var dd=document.createElement('dd');dd.textContent=value;
      if(mono)dd.className='mono';
      dl.append(dt,dd);
    }
    row('Type',typeLabel(it)+' · '+(it.mime_type||'unknown'));
    row('Size',it.is_native?'— (Google file, exports on download)':fmtSize(it.size)+
      (it.size?' ('+Number(it.size).toLocaleString()+' bytes)':''));
    row('Modified',it.modified_time?new Date(it.modified_time).toLocaleString():'—');
    if(searchMode&&it.path)row('Folder',it.path);
    row('MD5',it.md5||'— (not available)',true);
    detailBody.appendChild(dl);
    var actions=document.createElement('div');actions.className='detail-actions';
    if(it.md5){
      var cm=document.createElement('button');cm.textContent='Copy MD5';
      cm.onclick=function(){copyText(it.md5,'MD5 copied');};
      actions.appendChild(cm);
    }
    var cl=document.createElement('button');cl.textContent='Copy download link';
    cl.onclick=function(){
      copyText(it.code
        ? location.origin+'/d/'+it.code
        : location.origin+'/api/download/'+encodeURIComponent(it.id));
    };
    actions.appendChild(cl);
    var dn=document.createElement('button');dn.textContent='Download';
    dn.onclick=function(){
      location.href=it.code?'/d/'+encodeURIComponent(it.code):'/api/download/'+encodeURIComponent(it.id);
    };
    actions.appendChild(dn);
    detailBody.appendChild(actions);
    detail.classList.add('open');
    document.getElementById('detailClose').focus();
  }
  function closeDetail(){
    detail.classList.remove('open');detailBody.textContent='';
    if(lastFocus&&lastFocus.focus)lastFocus.focus();
  }
  document.getElementById('detailClose').onclick=closeDetail;
  detail.addEventListener('click',function(e){if(e.target===detail)closeDetail();});
  document.getElementById('copyFolder').onclick=function(){
    copyText(location.origin+location.pathname+stackToHash(),'Folder link copied');
  };
  // Theme slider: default follows the system, choice is remembered.
  var themeToggle=document.getElementById('themeToggle');
  function isDark(){
    var t=document.documentElement.dataset.theme;
    if(t)return t==='dark';
    return window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  themeToggle.checked=isDark();
  if(window.matchMedia){
    var mq=window.matchMedia('(prefers-color-scheme: dark)');
    var onScheme=function(){
      if(!document.documentElement.dataset.theme)themeToggle.checked=mq.matches;
    };
    if(mq.addEventListener)mq.addEventListener('change',onScheme);
  }
  themeToggle.addEventListener('change',function(){
    var mode=themeToggle.checked?'dark':'light';
    document.documentElement.dataset.theme=mode;
    try{localStorage.setItem('xarchive-theme',mode);}catch(e){}
  });
  if(window.matchMedia&&window.matchMedia('(max-width:640px)').matches)
    q.placeholder='Filter\u2026';
  fetch('/api/health').then(function(r){return r.json();}).then(function(d){
    if(d&&d.title){document.title=d.title;
      document.getElementById('footTitle').textContent=d.title;}
  }).catch(function(){});
  stack=stackFromHash();
  load();
})();
