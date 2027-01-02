(() => {
  'use strict';
  const cfg = window.SAVAGE_CONFIG || {};
  const DELIVERY_MEMORY_KEY = 'savage_delivery_profile_v1';
  const state = { malls: [], mallOrdering: [], menu: [], settings: {}, cart: new Map(), submitting: false, spinning: false, lastOrder: null, pendingOrder: null, requestId: null, submitTimer: null, editingOrderNo: '', originalPhone: '', historyLoading: false, historyOrders: [], handledOrderNo: '' };
  const $ = (id) => document.getElementById(id);
  const els = { deliveryDate:$('deliveryDate'), mall:$('mall'), building:$('building'), floor:$('floor'), categorySelect:$('categorySelect'), menuRoot:$('menuRoot'), menuLoading:$('menuLoading'), totalQty:$('totalQty'), totalPrice:$('totalPrice'), submitBtn:$('submitBtn'), linePayBox:$('linePayBox'), transferBox:$('transferBox'), invoiceExtraField:$('invoiceExtraField'), invoiceExtraLabel:$('invoiceExtraLabel'), invoiceCarrier:$('invoiceCarrier'), wheelDialog:$('wheelDialog'), prizeWheel:$('prizeWheel'), spinResult:$('spinResult'), submitOverlay:$('submitOverlay'), submitOverlayText:$('submitOverlayText'), siteMarquee:$('siteMarquee'), siteMarqueeText:$('siteMarqueeText'), businessStatusBanner:$('businessStatusBanner'), businessStatusTitle:$('businessStatusTitle'), businessStatusMessage:$('businessStatusMessage'), announcementDialog:$('announcementDialog') };

  function normalizePhone(value){
    const raw=String(value??'').trim();
    const digits=raw.replace(/\D/g,'');
    // 台灣手機 / 市內電話若只剩 9 碼，通常是試算表或舊記憶把開頭 0 吃掉。
    if(/^\d{9}$/.test(digits) && digits[0]!=='0') return '0'+digits;
    return raw;
  }

  function jsonp(action, params={}) {
    return new Promise((resolve,reject) => {
      const cb='__savage_cb_'+Date.now()+'_'+Math.random().toString(36).slice(2);
      const script=document.createElement('script');
      const timeout=setTimeout(()=>cleanup(new Error('菜單服務回應較慢，請重新載入再試')),action==='publicData'?45000:15000);
      let settled=false;
      function cleanup(err,data){if(settled)return;settled=true;clearTimeout(timeout);script.remove();if(err){window[cb]=()=>{delete window[cb]};setTimeout(()=>{delete window[cb]},120000);}else{delete window[cb]}err?reject(err):resolve(data)}
      window[cb]=(data)=>cleanup(null,data);
      const q=new URLSearchParams({action,callback:cb,...params});
      script.src=cfg.API_URL+'?'+q.toString();script.onerror=()=>cleanup(new Error('無法連線到訂單系統'));document.head.appendChild(script);
    });
  }

  async function requestLinePay(orderNo){
    const accepted=state.pendingOrder||{};
    const cutoff=cutoffReason(accepted.deliveryDate,accepted.mealPeriod);
    if(cutoff)throw new Error(cutoff+'；尚未啟動付款，請聯絡店家確認此訂單');
    if(!cfg.LINEPAY_API_URL) throw new Error('尚未設定 LINE Pay 付款服務');
    const r=await fetch(cfg.LINEPAY_API_URL.replace(/\/$/,'')+'/linepay/request',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({orderNo}),
      cache:'no-store'
    });
    let data={};
    try{data=await r.json()}catch(ignore){}
    if(!r.ok || !data.ok){
      throw new Error(data.returnMessage||data.error||('LINE Pay 連線失敗 ('+r.status+')'));
    }
    return data;
  }

  async function fetchLinePayReceipt(orderNo,transactionId){
    if(!cfg.LINEPAY_API_URL||!orderNo||!transactionId)return null;
    const url=cfg.LINEPAY_API_URL.replace(/\/$/,'')+'/linepay/order?orderNo='+encodeURIComponent(orderNo)+'&transactionId='+encodeURIComponent(transactionId);
    const r=await fetch(url,{cache:'no-store'});
    if(!r.ok)return null;
    const data=await r.json();
    return data&&data.ok?data:null;
  }

  function handleLinePayReturn(){
    const url=new URL(location.href),status=url.searchParams.get('linepay');
    if(!status)return;
    const orderNo=url.searchParams.get('orderNo')||'',code=url.searchParams.get('code')||'',transactionId=url.searchParams.get('tx')||'';
    let pending=null;
    try{pending=JSON.parse(localStorage.getItem('savage_linepay_pending')||'null')}catch(ignore){}
    localStorage.removeItem('savage_linepay_pending');
    url.searchParams.delete('linepay');url.searchParams.delete('orderNo');url.searchParams.delete('code');url.searchParams.delete('tx');
    history.replaceState({},'',url.pathname+(url.searchParams.toString()?'?'+url.searchParams.toString():'')+url.hash);
    const showPaymentPending=()=>{
      // A browser redirect is not proof of payment. Without a verified
      // server receipt the order is never presented as paid; the customer
      // can re-check via LINE Pay records or the order-history lookup.
      $('orderResultDialog').querySelector('h2').textContent='付款結果待確認';
      $('orderFailMessage').textContent=(orderNo?'訂單 '+orderNo+'：':'')+'目前無法確認付款結果。請查閱 LINE Pay 交易紀錄，或用「歷史訂單查詢」確認訂單狀態，也可以聯絡店家協助；請勿重複付款或重複送單。';
      if(typeof $('orderResultDialog').showModal==='function')$('orderResultDialog').showModal();else alert($('orderFailMessage').textContent);
    };
    setTimeout(async()=>{
      if(status==='success'){
        let receipt=null;
        if(orderNo&&/^\d{1,30}$/.test(transactionId)&&!(pending&&pending.orderNo&&pending.orderNo!==orderNo)){
          try{receipt=await fetchLinePayReceipt(orderNo,transactionId);}catch(ignore){}
        }
        const verified=!!receipt&&receipt.orderNo===orderNo&&receipt.paymentStatus==='已付款'&&Number.isFinite(Number(receipt.total))&&Number(receipt.total)>0;
        if(!verified){showPaymentPending();return;}
        const order=receipt.order||(pending&&pending.order)||{};
        renderOrderSuccess({orderNo:receipt.orderNo,total:receipt.total,paymentStatus:'已付款'},order);
        $('successPaymentStatus').textContent='已付款';
        $('successPaymentNote').textContent='LINE Pay 付款已完成。';
        $('editOrderBtn').hidden=true;showOrderSuccessView();
      }else{
        $('orderResultDialog').querySelector('h2').textContent='訂單送出失敗';
        const label=status==='cancel'?'LINE Pay 付款已取消':'LINE Pay 付款未完成';
        $('orderFailMessage').textContent=label+(orderNo?'（訂單 '+orderNo+'）':'')+'，本筆目前不會列為已付款'+(code?'（錯誤碼 '+code+'）':'')+'。';
        if(typeof $('orderResultDialog').showModal==='function')$('orderResultDialog').showModal();else alert($('orderFailMessage').textContent);
      }
    },300);
  }

  async function init(){
    if(!cfg.API_URL){showFatal('尚未設定 Apps Script API 網址');return}
    bindEvents();
    handleLinePayReturn();
    renderPaymentChoice();
    const slowNotice=setTimeout(()=>{els.menuLoading.innerHTML='<span class="spinner"></span>正在取得最新菜單，首次連線可能需要稍等…';},6000);
    try{
      const res=await jsonp('publicData');
      if(!res || res.ok===false) throw new Error(res && res.error || '資料載入失敗');
      state.malls=normalizeMallRows(res.data.malls||[]);state.menu=res.data.menu||[];state.settings=res.data.settings||{};state.mallOrdering=res.data.mallOrdering||[];
      setupDeliveryDate();renderMallOptions();renderMenu();renderPaymentInfo();restoreDeliveryProfile();renderBusinessNotice();
      els.menuLoading.hidden=true;els.menuRoot.hidden=false;updateSummary();
      if(Array.isArray(res.data.mallOrdering)){setInterval(refreshMallOrdering,60000);window.addEventListener("focus",refreshMallOrdering);}
    }catch(err){showFatal(err.message||String(err));}finally{clearTimeout(slowNotice);}
  }


  function looksLikeFloor(value){
    const v=String(value||'').trim().toUpperCase();
    return /^(B\d+|\d+F|RF|R|頂樓|地下\d+樓|\d+樓)$/.test(v);
  }
  function normalizeMallRows(rows){
    return rows.map(row=>{
      const copy={...row};
      const rawBuilding=String(copy['館別']||'').trim();
      const rawFloor=String(copy['樓層']||'').trim();

      // 百貨樓層表曾出現欄位內容顛倒：館別欄放 1F/B1，樓層欄放本館。
      // 只要其中一個值像樓層、另一個不像樓層，就固定把樓層格式放回「樓層」。
      if(looksLikeFloor(rawBuilding) && !looksLikeFloor(rawFloor)){
        copy['館別']=rawFloor || '本館';
        copy['樓層']=rawBuilding;
      }else if(!looksLikeFloor(rawBuilding) && looksLikeFloor(rawFloor)){
        copy['館別']=rawBuilding || '本館';
        copy['樓層']=rawFloor;
      }else{
        copy['館別']=rawBuilding || '本館';
        copy['樓層']=rawFloor;
      }
      return copy;
    }).filter(row=>row['百貨'] && row['館別'] && row['樓層']);
  }

  function localDateValue(date){
    const y=date.getFullYear(),m=String(date.getMonth()+1).padStart(2,'0'),d=String(date.getDate()).padStart(2,'0');
    return `${y}-${m}-${d}`;
  }
  function taipeiToday(){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}
  function cutoffReason(date,meal,now=Date.now()){
    if(!date)return '請選擇送餐日期';
    if(!['午餐','晚餐'].includes(meal))return '請選擇午餐或晚餐';
    const cutoff=Date.parse(date+'T'+(meal==='午餐'?'11:40':'16:00')+':00+08:00');
    if(!Number.isFinite(cutoff))return '送餐日期格式不正確';
    return now>=cutoff?`${date} ${meal}已截止，請選擇其他日期或餐期`:'';
  }
  function setupDeliveryDate(){
    const today=taipeiToday();els.deliveryDate.min=today;
    const nextDay=new Date(today+'T12:00:00+08:00');nextDay.setTime(nextDay.getTime()+86400000);
    const tomorrow=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(nextDay);
    if(!els.deliveryDate.value)els.deliveryDate.value=cutoffReason(today,'晚餐')?tomorrow:today;
    updateDeliveryDateHint();
    setInterval(applyOrderingAvailability,1000);
  }
  function updateDeliveryDateHint(){
    const value=els.deliveryDate.value;if(!value)return;
    const today=taipeiToday(),tomorrowDate=new Date(today+'T12:00:00+08:00');tomorrowDate.setTime(tomorrowDate.getTime()+86400000);
    const tomorrow=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit'}).format(tomorrowDate);
    $('deliveryDateHint').textContent=value===today?'今天送達櫃上':value===tomorrow?'明天送達櫃上':'請確認此日期送達櫃上';
  }
  function displayDeliveryDate(value){
    if(!value)return '';
    const d=new Date(value+'T00:00:00');
    return new Intl.DateTimeFormat('zh-TW',{year:'numeric',month:'2-digit',day:'2-digit',weekday:'short'}).format(d);
  }

  function bindEvents(){
    els.deliveryDate.addEventListener('change',()=>{updateDeliveryDateHint();applyOrderingAvailability();});
    els.mall.addEventListener('change',onMallChange);els.building.addEventListener('change',onBuildingChange);
    document.querySelectorAll('input[name="paymentMethod"]').forEach(x=>x.addEventListener('change',renderPaymentChoice));
    document.querySelectorAll('input[name="mealPeriod"]').forEach(x=>x.addEventListener('change',applyOrderingAvailability));
    document.querySelectorAll('input[name="invoiceType"]').forEach(x=>x.addEventListener('change',renderInvoiceChoice));
    els.submitBtn.addEventListener('click',submitOrder);$('newOrderBtn').addEventListener('click',()=>location.reload());$('editOrderBtn').addEventListener('click',startEditOrder);$('orderFailBtn').addEventListener('click',()=>$('orderResultDialog').close());
    $('spinBtn').addEventListener('click',openWheel);
    $('startSpinBtn').addEventListener('click',startSpin);
    $('closeWheelBtn').addEventListener('click',()=>{
      if(state.spinning){toast('輪盤正在轉動，請稍候');return}
      els.wheelDialog.close();
    });
    els.wheelDialog.addEventListener('cancel',event=>{if(state.spinning)event.preventDefault()});
    $('couponCode').addEventListener('input',e=>{e.target.value=e.target.value.toUpperCase().replace(/\s+/g,'')});
    $('clearDeliveryMemory').addEventListener('click',clearDeliveryMemory);
    $('closeAnnouncementBtn').addEventListener('click',()=>els.announcementDialog.close());
    $('ackAnnouncementBtn').addEventListener('click',()=>els.announcementDialog.close());
    $('openHistoryBtn').addEventListener('click',openHistoryDialog);
    $('closeHistoryBtn').addEventListener('click',()=>$('historyDialog').close());
    $('historyLookupBtn').addEventListener('click',lookupHistory);
    $('historyPhone').addEventListener('keydown',e=>{if(e.key==='Enter')lookupHistory()});
    $('historyResults').addEventListener('click',onHistoryResultClick);
    window.addEventListener('message',handleSubmitResponse);
  }

  function restoreDeliveryProfile(){
    let profile=null;
    try{profile=JSON.parse(localStorage.getItem(DELIVERY_MEMORY_KEY)||'null')}catch(ignore){}
    if(!profile)return;
    if(profile.mall){els.mall.value=profile.mall;onMallChange()}
    if(profile.building){els.building.value=profile.building;onBuildingChange()}
    if(profile.floor)els.floor.value=profile.floor;
    $('counterName').value=profile.counterName||'';
    $('contactName').value=profile.contactName||'';
    const restoredPhone=normalizePhone(profile.contactPhone||'');
    $('contactPhone').value=restoredPhone;
    if(restoredPhone && restoredPhone!==String(profile.contactPhone||'')){
      profile.contactPhone=restoredPhone;
      try{localStorage.setItem(DELIVERY_MEMORY_KEY,JSON.stringify(profile))}catch(ignore){}
    }
    $('rememberDelivery').checked=true;
    if(profile.mall||profile.counterName||profile.contactPhone)setTimeout(()=>toast('已帶入上次配送資料'),350);
  }

  function saveDeliveryProfile(){
    if(!$('rememberDelivery').checked){localStorage.removeItem(DELIVERY_MEMORY_KEY);return}
    const profile={
      mall:els.mall.value,building:els.building.value,floor:els.floor.value,
      counterName:$('counterName').value.trim(),contactName:$('contactName').value.trim(),
      contactPhone:normalizePhone($('contactPhone').value),savedAt:new Date().toISOString()
    };
    try{localStorage.setItem(DELIVERY_MEMORY_KEY,JSON.stringify(profile))}catch(ignore){}
  }

  function clearDeliveryMemory(){
    localStorage.removeItem(DELIVERY_MEMORY_KEY);
    $('rememberDelivery').checked=false;
    toast('已清除這台手機儲存的配送資料');
  }

  function renderMallOptions(){
    const malls=[...new Map(state.malls.map(x=>[x['百貨'],x])).keys()];
    els.mall.innerHTML='<option value="">請選擇百貨商場</option>'+malls.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('');
  }
  function onMallChange(){
    const rows=state.malls.filter(x=>x['百貨']===els.mall.value);const buildings=[...new Set(rows.map(x=>x['館別']))];
    els.building.disabled=!els.mall.value;els.floor.disabled=true;
    els.building.innerHTML='<option value="">請選擇館別／棟別</option>'+buildings.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('');
    els.floor.innerHTML='<option value="">請先選館別</option>';
    applyOrderingAvailability();
  }
  function onBuildingChange(){
    const rows=state.malls.filter(x=>x['百貨']===els.mall.value&&x['館別']===els.building.value).sort((a,b)=>Number(a['樓層排序'])-Number(b['樓層排序']));
    els.floor.disabled=!els.building.value;els.floor.innerHTML='<option value="">請選擇樓層</option>'+rows.map(x=>`<option value="${esc(x['樓層'])}">${esc(x['樓層'])}</option>`).join('');
  }

  function renderMenu(){
    // 「餐盒加購優惠」不再是獨立品項區，改為每份餐盒逐份設定裡的加購來源。
    const groups=[...new Map(state.menu.sort((a,b)=>Number(a['分類排序'])-Number(b['分類排序'])||Number(a['品項排序'])-Number(b['品項排序'])).map(x=>[x['分類'],[]])).entries()].filter(([name])=>name!=='餐盒加購優惠');
    state.menu.forEach(item=>{const g=groups.find(x=>x[0]===item['分類']);if(g)g[1].push(item)});

    els.categorySelect.innerHTML='<option value="">請選擇餐點分類</option>'+groups.map(([name])=>`<option value="${escAttr(name)}">${categoryEmoji(name)} ${esc(name)}</option>`).join('');
    els.categorySelect.disabled=false;

    els.menuRoot.innerHTML=groups.map(([name,items],idx)=>`<section class="menu-category" id="category-${idx}" data-category="${escAttr(name)}"><button class="category-button" type="button" aria-expanded="false"><span>${categoryEmoji(name)} ${esc(name)}</span><span class="category-meta"><span class="category-count">${items.length}項</span><span class="category-chevron" aria-hidden="true">⌄</span></span></button><div class="category-items" hidden>${items.map(renderItem).join('')}</div></section>`).join('');

    els.menuRoot.querySelectorAll('.category-button').forEach(btn=>btn.addEventListener('click',()=>toggleCategory(btn)));
    els.categorySelect.addEventListener('change',jumpToCategory);
    els.menuRoot.querySelectorAll('[data-action]').forEach(btn=>btn.addEventListener('click',onQtyClick));
    els.menuRoot.addEventListener('change',onUnitCustomChange);
    els.menuRoot.addEventListener('click',onUnitActionClick);
  }

  function toggleCategory(btn, forceOpen){
    const box=btn.nextElementSibling;
    const shouldOpen=forceOpen===true?true:forceOpen===false?false:box.hidden;
    box.hidden=!shouldOpen;
    btn.setAttribute('aria-expanded',String(shouldOpen));
  }

  function jumpToCategory(){
    const name=els.categorySelect.value;
    if(!name)return;
    const target=[...els.menuRoot.querySelectorAll('.menu-category')].find(section=>section.dataset.category===name);
    if(!target)return;
    els.menuRoot.querySelectorAll('.menu-category').forEach(section=>toggleCategory(section.querySelector('.category-button'),section===target));
    requestAnimationFrame(()=>target.scrollIntoView({behavior:'smooth',block:'start'}));
  }
  function renderItem(item){
    const key=item['品項'],rice=String(item['飯量可選']).toLowerCase()!=='false',limited=String(item['限量品']).toLowerCase()==='true';
    const soldOut=String(item['今日售完']).toLowerCase()==='true'||(limited&&Number(item['每日庫存']||0)<=0),stock=Number(item['每日庫存']||0),showStock=String(item['顯示庫存']).toLowerCase()==='true'||(item['顯示庫存']===undefined&&limited);
    return `<article class="menu-item ${soldOut?'sold-out':''}" data-item="${escAttr(key)}"><div class="item-main"><div><div class="item-name">${esc(key)}${soldOut?'<span class="sold-out-badge">今日售完</span>':''}</div><div class="item-price">$${Number(item['價格'])}</div>${limited&&showStock&&!soldOut?`<div class="stock-note">今日剩餘：${stock} 份</div>`:''}</div><div class="qty-control"><button type="button" data-action="minus" data-name="${escAttr(key)}" ${soldOut?'disabled':''}>−</button><span class="qty-value" data-qty="${escAttr(key)}">0</span><button type="button" data-action="plus" data-name="${escAttr(key)}" ${soldOut?'disabled':''}>＋</button></div></div>${rice?`<div class="custom-options portion-options" data-options="${escAttr(key)}" hidden></div>`:''}</article>`;
  }
  // 逐份加購來源：直接讀菜單「餐盒加購優惠」分類，品項與價格以菜單為準，不寫死。
  function addonCatalog(){
    return state.menu.filter(item=>String(item['分類']||'')==='餐盒加購優惠');
  }
  function shellPastaAddon(){
    return addonCatalog().find(item=>String(item['品項']||'').includes('貝殼麵'))||null;
  }
  // 主食替換：貝殼麵與菇菇炊飯同屬「換主食」，彼此二擇一，且不列入飲料加購。
  function stapleKind(item){
    const n=String((item&&item['品項'])||'');
    if(n.includes('貝殼麵'))return 'shell';
    if(n.includes('炊飯'))return 'mushroom';
    return null;
  }
  function mushroomRiceAddon(){
    return addonCatalog().find(item=>stapleKind(item)==='mushroom')||null;
  }
  // 南瓜濃湯是獨立加購（每份可加一份）：不是飲料、不佔飲料杯數，也不是換主食。
  function isPumpkinSoup(item){
    return String((item&&item['品項'])||'').includes('南瓜濃湯');
  }
  function pumpkinSoupAddon(){
    return addonCatalog().find(item=>isPumpkinSoup(item))||null;
  }
  function drinkAddons(){
    return addonCatalog().filter(item=>!stapleKind(item)&&!isPumpkinSoup(item));
  }
  function drinkDisplayName(fullName){
    // 「加購 A.冷泡青茶」→「冷泡青茶」
    return String(fullName||'').replace(/^加購\s*/,'').replace(/^[A-Za-z][.、．]\s*/,'');
  }
  function portionAddonPrice(portion){
    let extra=0;
    if(portion.drink){
      const drink=drinkAddons().find(item=>item['品項']===portion.drink);
      if(drink)extra+=Number(drink['價格']||0);
    }
    if(portion.shellPasta){
      const shell=shellPastaAddon();
      if(shell)extra+=Number(shell['價格']||0);
    }
    if(portion.mushroomRice){
      const mush=mushroomRiceAddon();
      if(mush)extra+=Number(mush['價格']||0);
    }
    if(portion.pumpkinSoup){
      const soup=pumpkinSoupAddon();
      if(soup)extra+=Number(soup['價格']||0);
    }
    return extra;
  }
  function portionFromRiceOption(riceOption){
    // 歷史訂單「再訂一次」用：把飯量/客製文字還原成逐份設定；舊訂單只有飯種/飯量也能相容。
    const portion={rice:'紫米飯',amount:'正常飯',spice:false,drink:'',shellPasta:false,mushroomRice:false,pumpkinSoup:false};
    const segments=String(riceOption||'').split('／').map(x=>x.trim()).filter(Boolean);
    if(segments[0]==='義大利貝殼麵'){portion.shellPasta=true;segments.shift();}
    else if(segments[0]==='菇菇炊飯'){portion.mushroomRice=true;segments.shift();}
    else{
      if(segments[0])portion.rice=segments.shift();
      if(segments[0]&&['正常飯','半飯','無飯'].includes(segments[0]))portion.amount=segments.shift();
    }
    segments.forEach(seg=>{
      if(seg==='加辣（小魚干辣椒）')portion.spice=true;
      else if(seg.indexOf('加購：')===0){
        const label=seg.slice('加購：'.length).trim();
        const soup=pumpkinSoupAddon();
        if(soup&&drinkDisplayName(soup['品項'])===label)portion.pumpkinSoup=true;
        else{
          const found=drinkAddons().find(item=>drinkDisplayName(item['品項'])===label);
          if(found)portion.drink=found['品項'];
        }
      }
    });
    return portion;
  }
  function ensurePortions(entry){
    if(!Array.isArray(entry.portions))entry.portions=[];
    while(entry.portions.length<entry.qty)entry.portions.push({rice:'紫米飯',amount:'正常飯',spice:false,drink:'',shellPasta:false,mushroomRice:false,pumpkinSoup:false});
    if(entry.portions.length>entry.qty)entry.portions.length=entry.qty;
    entry.portions.forEach(portion=>{portion.spice=!!portion.spice;portion.drink=portion.drink||'';portion.shellPasta=!!portion.shellPasta;portion.mushroomRice=!!portion.mushroomRice;portion.pumpkinSoup=!!portion.pumpkinSoup;if(portion.shellPasta&&portion.mushroomRice)portion.mushroomRice=false;});
    return entry;
  }
  function riceSelect(value,name,index,disabled){
    return `<select data-portion-custom="rice" data-name="${escAttr(name)}" data-index="${index}" ${disabled?'disabled':''}>
      <option value="紫米飯" ${value==='紫米飯'?'selected':''}>紫米飯</option>
      <option value="紅藜麥白飯" ${value==='紅藜麥白飯'?'selected':''}>紅藜麥白飯</option>
    </select>`;
  }
  function amountSelect(value,name,index,disabled){
    return `<select data-portion-custom="amount" data-name="${escAttr(name)}" data-index="${index}" ${disabled?'disabled':''}>
      <option value="正常飯" ${value==='正常飯'?'selected':''}>正常飯</option>
      <option value="半飯" ${value==='半飯'?'selected':''}>半飯</option>
      <option value="無飯" ${value==='無飯'?'selected':''}>無飯</option>
    </select>`;
  }
  function spiceSelect(value,name,index){
    return `<select data-portion-custom="spice" data-name="${escAttr(name)}" data-index="${index}">
      <option value="false" ${!value?'selected':''}>不加辣</option>
      <option value="true" ${value?'selected':''}>加辣（小魚干辣椒）</option>
    </select>`;
  }
  function drinkSelect(value,name,index){
    const drinks=drinkAddons();
    if(!drinks.length)return '';
    const group=`portion-drink-${index}-${name}`;
    const chip=(val,label)=>`<label class="drink-chip"><input type="radio" name="${escAttr(group)}" data-portion-custom="drink" data-name="${escAttr(name)}" data-index="${index}" value="${escAttr(val)}" ${value===val?'checked':''}><span>${esc(label)}</span></label>`;
    return `<div class="portion-drink"><span class="portion-drink-title">加購飲料</span><div class="drink-chips">
      ${chip('','不加購')}
      ${drinks.map(item=>chip(item['品項'],`${drinkDisplayName(item['品項'])} +$${Number(item['價格']||0)}`)).join('')}
    </div></div>`;
  }
  function renderPortionOptions(name){
    const entry=state.cart.get(name),box=document.querySelector(`[data-options="${cssEsc(name)}"]`);
    if(!entry||!box)return;
    ensurePortions(entry);
    box.hidden=entry.qty===0;
    if(entry.qty===0){box.innerHTML='';return}
    const shell=shellPastaAddon();
    const mush=mushroomRiceAddon();
    const soup=pumpkinSoupAddon();
    box.innerHTML=`<div class="portion-options-head">
      <div><strong>每份餐盒設定</strong><small>${entry.qty>1?'每一份都可以選不同飯種、飯量、辣度與加購':'請選擇這份餐盒的飯種、飯量、辣度與加購'}</small></div>
      ${entry.qty>1?`<button type="button" class="apply-all-rice" data-portion-action="apply-all" data-name="${escAttr(name)}">全部套用第1份</button>`:''}
    </div>
    <div class="portion-list">${entry.portions.map((portion,index)=>`<div class="portion-row">
      <div class="portion-number">第 ${index+1} 份</div>
      <label><span>飯種</span>${riceSelect(portion.rice,name,index,portion.shellPasta||portion.mushroomRice)}</label>
      <label><span>飯量</span>${amountSelect(portion.amount,name,index,portion.shellPasta||portion.mushroomRice)}</label>
      <label><span>辣度</span>${spiceSelect(portion.spice,name,index)}</label>
      ${drinkSelect(portion.drink,name,index)}
      ${mush?`<label class="portion-shell"><input type="checkbox" data-portion-custom="mushroomRice" data-name="${escAttr(name)}" data-index="${index}" ${portion.mushroomRice?'checked':''} ${portion.shellPasta?'disabled':''}><span>換菇菇炊飯 +$${Number(mush['價格']||0)}</span></label>`:''}
      ${shell?`<label class="portion-shell"><input type="checkbox" data-portion-custom="shellPasta" data-name="${escAttr(name)}" data-index="${index}" ${portion.shellPasta?'checked':''} ${portion.mushroomRice?'disabled':''}><span>換義大利貝殼麵 +$${Number(shell['價格']||0)}</span></label>`:''}
      ${(mush&&shell)?`<div class="portion-staple-note">換主食只能選一種</div>`:''}
      ${soup?`<label class="portion-shell"><input type="checkbox" data-portion-custom="pumpkinSoup" data-name="${escAttr(name)}" data-index="${index}" ${portion.pumpkinSoup?'checked':''}><span>加購南瓜濃湯 +$${Number(soup['價格']||0)}</span></label>`:''}
    </div>`).join('')}</div>`;
  }
  // Sweet potato promotions have their own allowance, including economic bentos.
  function isSweetPotatoAddon(item){
    return String((item&&item['分類'])||'')==='冰心地瓜優惠';
  }
  function sweetPotatoRuleStatus(){
    return {bentoQty:cartQtyBy(item=>isRegularBento(item)||isEconomicBento(item)),potatoQty:cartQtyBy(isSweetPotatoAddon)};
  }
  function enforceSweetPotatoLimit(showToast=false){
    const status=sweetPotatoRuleStatus();
    let excess=Math.max(0,status.potatoQty-status.bentoQty);
    if(!excess)return;
    [...state.cart.entries()].filter(([,entry])=>entry.qty>0&&isSweetPotatoAddon(entry.item)).reverse().forEach(([name,entry])=>{
      const cut=Math.min(excess,entry.qty);entry.qty-=cut;excess-=cut;
      const qtyEl=document.querySelector(`[data-qty="${cssEsc(name)}"]`);
      if(qtyEl)qtyEl.textContent=entry.qty;
    });
    if(showToast)toast('地瓜加購數量已依餐盒份數調整，每份餐盒限一包');
  }
  function updateSweetPotatoAvailability(){
    const status=sweetPotatoRuleStatus(),remaining=Math.max(0,status.bentoQty-status.potatoQty);
    [...els.menuRoot.querySelectorAll('.menu-category')].filter(section=>section.dataset.category==='冰心地瓜優惠').forEach(section=>{
      section.classList.toggle('addon-disabled',status.bentoQty===0);
      const box=section.querySelector('.category-items');
      let note=section.querySelector('.addon-rule-note');
      if(!note&&box){note=document.createElement('div');note.className='addon-rule-note';box.prepend(note);}
      if(note)note.textContent=status.bentoQty>0
        ? `所有餐盒（含百元餐盒）每份可加購一包；已選 ${status.potatoQty} 包，還可加購 ${remaining} 包。與飲料優惠分開計算。`
        : '請先選擇餐盒（含百元餐盒），即可加購250g冰心地瓜49元，每份限一包。';
      section.querySelectorAll('[data-action="plus"]').forEach(btn=>{
        btn.disabled=remaining<=0;
        btn.title=status.bentoQty===0?'請先選擇餐盒':remaining===0?'每份餐盒限加購一包地瓜':'';
      });
    });
  }

  function isAddonItem(item){
    const category=String((item&&item['分類'])||'');
    return category==='餐盒加購優惠'||category.includes('加購');
  }
  function isEconomicBento(item){
    const category=String((item&&item['分類'])||'');
    return category.includes('外送百元')||category.includes('百元');
  }
  function isRegularBento(item){
    const category=String((item&&item['分類'])||'');
    return category.includes('餐盒')&&!isEconomicBento(item)&&!isAddonItem(item);
  }
  function cartQtyBy(test){
    return [...state.cart.values()].reduce((sum,entry)=>sum+(entry.qty>0&&test(entry.item)?Number(entry.qty):0),0);
  }

  function onQtyClick(e){
    const name=e.currentTarget.dataset.name,item=state.menu.find(x=>x['品項']===name);if(!item)return;
    const action=e.currentTarget.dataset.action;
    const limited=String(item['限量品']).toLowerCase()==='true',soldOut=String(item['今日售完']).toLowerCase()==='true'||(limited&&Number(item['每日庫存']||0)<=0);
    if(action==='plus'&&soldOut){toast(name+'今日已售完');return}
    if(action==='plus'&&isSweetPotatoAddon(item)){
      const status=sweetPotatoRuleStatus();
      if(status.bentoQty===0){toast('請先選擇餐盒（含百元餐盒），才能加購冰心地瓜');return}
      if(status.potatoQty>=status.bentoQty){toast('每份餐盒限加購一包冰心地瓜');return}
    }
    const entry=state.cart.get(name)||{item,qty:0,portions:[]};
    if(action==='plus'){
      if(limited&&entry.qty>=Number(item['每日庫存']||0)){toast(name+'目前只剩 '+Number(item['每日庫存']||0)+' 份');return}
      entry.qty++;
    }else entry.qty=Math.max(0,entry.qty-1);
    ensurePortions(entry);
    state.cart.set(name,entry);
    document.querySelector(`[data-qty="${cssEsc(name)}"]`).textContent=entry.qty;
    renderPortionOptions(name);
    enforceSweetPotatoLimit(action==='minus'&&(isRegularBento(item)||isEconomicBento(item)));
    updateSummary();
  }
  function onUnitCustomChange(e){
    const sel=e.target.closest('[data-portion-custom]');if(!sel)return;
    const entry=state.cart.get(sel.dataset.name);if(!entry)return;
    ensurePortions(entry);
    const index=Number(sel.dataset.index);if(!entry.portions[index])return;
    const field=sel.dataset.portionCustom;
    if(field==='spice')entry.portions[index].spice=sel.value==='true';
    else if(field==='shellPasta'){entry.portions[index].shellPasta=sel.checked===true;if(sel.checked)entry.portions[index].mushroomRice=false;}
    else if(field==='mushroomRice'){entry.portions[index].mushroomRice=sel.checked===true;if(sel.checked)entry.portions[index].shellPasta=false;}
    else if(field==='pumpkinSoup'){entry.portions[index].pumpkinSoup=sel.checked===true;}
    else entry.portions[index][field]=sel.value;
    state.cart.set(sel.dataset.name,entry);
    // 換主食（貝殼麵／菇菇炊飯二擇一）會停用/啟用該份的飯種與飯量，重繪該品項的逐份面板。
    if(field==='shellPasta'||field==='mushroomRice')renderPortionOptions(sel.dataset.name);
    if(field==='drink'||field==='shellPasta'||field==='mushroomRice'||field==='pumpkinSoup')updateSummary();
  }
  function onUnitActionClick(e){
    const btn=e.target.closest('[data-portion-action="apply-all"]');if(!btn)return;
    const entry=state.cart.get(btn.dataset.name);if(!entry||entry.qty<2)return;
    ensurePortions(entry);
    const first={...entry.portions[0]};
    entry.portions=entry.portions.map(()=>({...first}));
    state.cart.set(btn.dataset.name,entry);
    renderPortionOptions(btn.dataset.name);
    toast('已套用第1份的設定');
  }
  function updateSummary(){
    const entries=[...state.cart.values()].filter(x=>x.qty>0);const qty=entries.reduce((s,x)=>s+x.qty,0);
    const total=entries.reduce((s,entry)=>{
      if(String(entry.item['飯量可選']).toLowerCase()==='false')return s+Number(entry.item['價格'])*entry.qty;
      ensurePortions(entry);
      return s+entry.portions.reduce((ps,portion)=>ps+Number(entry.item['價格'])+portionAddonPrice(portion),0);
    },0);
    els.totalQty.textContent=qty;els.totalPrice.textContent=total.toLocaleString('zh-TW');els.submitBtn.dataset.cartEmpty=String(qty===0);updateSweetPotatoAvailability();applyOrderingAvailability();
  }
  function spicyPortionCount(){
    let count=0;
    [...state.cart.values()].filter(x=>x.qty>0).forEach(entry=>{
      if(String(entry.item['飯量可選']).toLowerCase()==='false')return;
      ensurePortions(entry);
      entry.portions.forEach(portion=>{if(portion.spice)count++;});
    });
    return count;
  }


  function settingTrue(v){return v===true||String(v||'').trim().toUpperCase()==='TRUE'}
  function dateInRange(value,start,end){
    if(!value)return false;
    if(start&&value<start)return false;
    if(end&&value>end)return false;
    return true;
  }
  function effectiveBusinessState(){
    const st=state.settings||{};
    const date=els.deliveryDate.value||localDateValue(new Date());
    const start=String(st['公告開始日期']||'').slice(0,10);
    const end=String(st['公告結束日期']||'').slice(0,10);
    const active=dateInRange(date,start,end);
    return {
      active,
      status:active?String(st['營業狀態']||'OPEN'):'OPEN',
      noticeEnabled:active&&settingTrue(st['公告啟用']),
      popupEnabled:active&&settingTrue(st['公告彈窗']),
      marqueeEnabled:active&&settingTrue(st['公告跑馬燈']),
      title:String(st['公告標題']||'系統公告'),
      message:String(st['公告內容']||'')
    };
  }
  function orderingBlockReason(){
    if(!document.querySelector('input[name="mealPeriod"]:checked')&&cutoffReason(els.deliveryDate.value,'午餐')&&cutoffReason(els.deliveryDate.value,'晚餐'))return '此配送日期的午晚餐都已截止，請選擇其他日期預訂';
    const cutoff=cutoffReason(els.deliveryDate.value,(document.querySelector('input[name="mealPeriod"]:checked')||{}).value);
    if(cutoff)return cutoff;
    const b=effectiveBusinessState();
    const mallReason=mallOrderingReason();
    if(!b.active)return mallReason;
    const meal=(document.querySelector('input[name="mealPeriod"]:checked')||{}).value||'午餐';
    if(b.status==='CLOSED')return '目前店休，暫停接受訂單';
    if(b.status==='LUNCH_CLOSED'&&meal==='午餐')return '本日午餐暫停接單';
    if(b.status==='DINNER_CLOSED'&&meal==='晚餐')return '本日晚餐暫停接單';
    return mallReason;
  }
  function statusDefaultCopy(status){
    return {
      CLOSED:['今日店休','今日暫停供應餐點，造成不便敬請見諒。'],
      LUNCH_CLOSED:['今日午餐暫停接單','今日午餐時段暫停供應，晚餐仍可正常預訂。'],
      DINNER_CLOSED:['今日晚餐暫停接單','今日晚餐時段暫停供應，午餐仍可正常預訂。'],
      ANNOUNCEMENT:['最新公告','請留意本店最新公告。'],
      OPEN:['正常營業','目前正常接受訂單。']
    }[status]||['系統公告',''];
  }
  function renderBusinessNotice(){
    const b=effectiveBusinessState();
    const defaults=statusDefaultCopy(b.status);
    const title=b.title||defaults[0],message=b.message||defaults[1];
    const shouldShow=b.noticeEnabled||b.status!=='OPEN';
    els.siteMarquee.hidden=!(shouldShow&&b.marqueeEnabled);
    els.siteMarqueeText.textContent=`📣 ${title}｜${message}`;
    els.businessStatusBanner.hidden=!shouldShow;
    els.businessStatusBanner.classList.toggle('closed',['CLOSED','LUNCH_CLOSED','DINNER_CLOSED'].includes(b.status));
    els.businessStatusTitle.textContent=title;
    els.businessStatusMessage.textContent=message;
    if(shouldShow&&b.popupEnabled){
      $('announcementDialogTitle').textContent=title;
      $('announcementDialogMessage').textContent=message;
      const key='savage_notice_seen_'+[title,message,state.settings['公告開始日期'],state.settings['公告結束日期']].join('|');
      if(!sessionStorage.getItem(key)){
        setTimeout(()=>{if(typeof els.announcementDialog.showModal==='function')els.announcementDialog.showModal();},250);
        sessionStorage.setItem(key,'1');
      }
    }
    applyOrderingAvailability();
  }
  function mallOrderingReason(selectedMeal){
    const date=els.deliveryDate.value,mall=els.mall.value;
    const meal=selectedMeal||(document.querySelector('input[name="mealPeriod"]:checked')||{}).value;
    if(!date||!mall||!meal)return '';
    const weekday=new Date(date+'T00:00:00Z').getUTCDay();
    const row=state.mallOrdering.find(r=>r.mall===mall&&
      (r.date===date||(Number.isInteger(r.weekday)&&r.weekday===weekday&&date>=(r.effectiveFrom||'')))&&
      ((meal==='午餐'&&!r.lunchOpen)||(meal==='晚餐'&&!r.dinnerOpen)));
    return row?`${mall} ${date} ${meal}暫停配送${row.reason?'：'+row.reason:'，請選擇其他日期或餐期'}`:'';
  }
  let mallOrderingRefreshing=false;
  async function refreshMallOrdering(){
    if(mallOrderingRefreshing||document.hidden)return;
    mallOrderingRefreshing=true;
    try{const r=await jsonp('mallOrderingPublic');if(r.ok&&Array.isArray(r.rows)){state.mallOrdering=r.rows;applyOrderingAvailability();}}
    catch(e){console.warn('暫時無法更新配送狀態，送單時將由伺服器再次確認');}
    finally{mallOrderingRefreshing=false;}
  }
  function applyOrderingAvailability(){
    document.querySelectorAll('input[name="mealPeriod"]').forEach(r=>{
      const cutoff=!!cutoffReason(els.deliveryDate.value,r.value);
      const unavailable=!!mallOrderingReason(r.value);
      r.disabled=cutoff||unavailable;
      if(r.disabled)r.checked=false;
      r.nextElementSibling.textContent=r.value+(cutoff?'（已截止）':unavailable?'（暫停配送）':'');
    });
    const reason=orderingBlockReason();
    const cartEmpty=els.submitBtn.dataset.cartEmpty!=='false';
    els.submitBtn.disabled=!!reason||cartEmpty||state.submitting;
    els.submitBtn.classList.toggle('ordering-closed',!!reason);
    if(reason){
      els.submitBtn.textContent=reason==='請選擇午餐或晚餐'?'請先選擇餐期':'此餐期暫停接單';
      els.businessStatusBanner.hidden=false;
      els.businessStatusBanner.classList.add('closed');
      els.businessStatusTitle.textContent=reason==='請選擇午餐或晚餐'?'請確認餐期':'此餐期無法訂購';
      els.businessStatusMessage.textContent=reason;
    }else{
      if(!state.submitting)els.submitBtn.textContent=state.editingOrderNo?'更新訂單':'送出訂單';
      const b=effectiveBusinessState(),defaults=statusDefaultCopy(b.status);
      els.businessStatusBanner.hidden=!(b.noticeEnabled||b.status!=='OPEN');
      els.businessStatusBanner.classList.remove('closed');
      els.businessStatusTitle.textContent=b.title||defaults[0];
      els.businessStatusMessage.textContent=b.message||defaults[1];
    }
  }

  function renderPaymentInfo(){
    const s=state.settings;
    $('bankName').textContent=s['銀行名稱']||'永豐銀行';
    $('bankCode').textContent=s['銀行代碼']||'807';
    $('bankAccount').textContent=s['轉帳帳號']||'1201800250286';
    $('bankHolder').textContent=s['轉帳戶名']||'禾盛餐食行';
  }
  function renderPaymentChoice(){
    const selected=document.querySelector('input[name="paymentMethod"]:checked');
    const v=selected?selected.value:'現金';
    const isLinePay=v==='LINE Pay';
    const isTransfer=v==='轉帳';
    els.linePayBox.hidden=!isLinePay;
    els.linePayBox.style.display=isLinePay?'grid':'none';
    els.transferBox.hidden=!isTransfer;
    els.transferBox.style.display=isTransfer?'block':'none';
  }
  function renderInvoiceChoice(){const v=document.querySelector('input[name="invoiceType"]:checked').value;const show=v!=='紙本發票';els.invoiceExtraField.hidden=!show;els.invoiceExtraLabel.textContent=v==='手機條碼載具'?'手機條碼載具':'公司統一編號';els.invoiceCarrier.placeholder=v==='手機條碼載具'?'例如：/ABC1234':'請輸入8碼統編'}

  function validate(){
    const blocked=orderingBlockReason();if(blocked){toast(blocked);return false}
    $('contactPhone').value=normalizePhone($('contactPhone').value);
    const required=[['deliveryDate','請選擇送餐日期'],['mall','請選擇百貨'],['building','請選擇館別'],['floor','請選擇樓層'],['counterName','請填寫櫃位／品牌'],['contactName','請填寫聯絡人'],['contactPhone','請填寫聯絡電話']];
    for(const [id,msg] of required){if(!$(id).value.trim()){toast(msg);$(id).focus();return false}}
    if(!/^[0-9+()\-\s]{8,20}$/.test($('contactPhone').value.trim())){toast('聯絡電話格式不正確');return false}
    const inv=document.querySelector('input[name="invoiceType"]:checked').value;if(inv!=='紙本發票'&&!els.invoiceCarrier.value.trim()){toast(inv==='手機條碼載具'?'請輸入載具號碼':'請輸入公司統編');return false}
    if(inv==='公司統編'&&!/^\d{8}$/.test(els.invoiceCarrier.value.trim())){toast('公司統編需為8碼數字');return false}
    const potatoStatus=sweetPotatoRuleStatus();
    if(potatoStatus.potatoQty>potatoStatus.bentoQty){toast('冰心地瓜需搭配餐盒，每份餐盒限加購一包');return false}
    // 逐份加購結構檢查：加購只存在於一般餐盒的逐份設定（百元餐盒/湯品/單點沒有逐份面板），
    // 每份最多一杯飲料由下拉結構保證；這裡只確認所選加購仍在目前菜單內。
    for(const entry of state.cart.values()){
      if(entry.qty<=0)continue;
      if(String(entry.item['飯量可選']).toLowerCase()==='false')continue;
      ensurePortions(entry);
      for(const portion of entry.portions){
        if(portion.drink&&!drinkAddons().some(item=>item['品項']===portion.drink)){toast('加購飲料選項已變更，請重新選擇');return false}
        if(portion.shellPasta&&!shellPastaAddon()){toast('換主食選項已變更，請重新選擇');return false}
        if(portion.mushroomRice&&!mushroomRiceAddon()){toast('換主食選項已變更，請重新選擇');return false}
        if(portion.pumpkinSoup&&!pumpkinSoupAddon()){toast('加購選項已變更，請重新選擇');return false}
      }
    }
    return true;
  }
  function buildOrderItems(){
    const rows=[];
    [...state.cart.values()].filter(x=>x.qty>0).forEach(entry=>{
      const riceEnabled=String(entry.item['飯量可選']).toLowerCase()!=='false';
      if(!riceEnabled){
        rows.push({category:entry.item['分類'],name:entry.item['品項'],price:Number(entry.item['價格']),qty:entry.qty,riceOption:'',addons:[],spice:false});
        return;
      }
      ensurePortions(entry);
      const groups=new Map();
      entry.portions.forEach(portion=>{
        const parts=[];
        if(portion.shellPasta)parts.push('義大利貝殼麵');
        else if(portion.mushroomRice)parts.push('菇菇炊飯');
        else parts.push(portion.rice,portion.amount);
        if(portion.spice)parts.push('加辣（小魚干辣椒）');
        const addons=[];
        const drinkItem=portion.drink?drinkAddons().find(item=>item['品項']===portion.drink):null;
        if(drinkItem){parts.push('加購：'+drinkDisplayName(drinkItem['品項']));addons.push({name:drinkItem['品項'],price:Number(drinkItem['價格']||0)});}
        if(portion.shellPasta){const shell=shellPastaAddon();if(shell)addons.push({name:shell['品項'],price:Number(shell['價格']||0)});}
        else if(portion.mushroomRice){const mush=mushroomRiceAddon();if(mush)addons.push({name:mush['品項'],price:Number(mush['價格']||0)});}
        if(portion.pumpkinSoup){const soup=pumpkinSoupAddon();if(soup){parts.push('加購：'+drinkDisplayName(soup['品項']));addons.push({name:soup['品項'],price:Number(soup['價格']||0)});}}
        const riceOption=parts.join('／');
        const price=Number(entry.item['價格'])+addons.reduce((s,a)=>s+a.price,0);
        const key=riceOption+'|'+price;
        const current=groups.get(key)||{category:entry.item['分類'],name:entry.item['品項'],price,qty:0,riceOption,addons,spice:!!portion.spice};
        current.qty++;
        groups.set(key,current);
      });
      rows.push(...groups.values());
    });
    return rows;
  }
  function buildOrderNote(){
    const utensils=$('utensils')?.value||'';
    return [utensils?'餐具需求：'+utensils:'',$('note').value.trim()].filter(Boolean).join('\n');
  }
  function buildPayload(){
    const selectedPayment=document.querySelector('input[name="paymentMethod"]:checked').value;
    return {clientRequestId:state.requestId,orderNo:state.editingOrderNo,originalPhone:state.originalPhone,deliveryDate:els.deliveryDate.value,mall:els.mall.value,building:els.building.value,floor:els.floor.value,counterName:$('counterName').value.trim(),contactName:$('contactName').value.trim(),contactPhone:normalizePhone($('contactPhone').value),mealPeriod:document.querySelector('input[name="mealPeriod"]:checked').value,paymentMethod:selectedPayment==='LINE Pay'?'線上付款':selectedPayment,invoiceType:document.querySelector('input[name="invoiceType"]:checked').value,invoiceCarrier:els.invoiceCarrier.value.trim(),couponCode:$('couponCode').value.trim().toUpperCase(),sideDishWish:$('sideDishWish').value.trim(),note:buildOrderNote(),items:buildOrderItems()};
  }
  function makeRequestId(){
    if(window.crypto&&crypto.randomUUID)return crypto.randomUUID();
    return 'req-'+Date.now()+'-'+Math.random().toString(36).slice(2);
  }
  function showSubmitOverlay(message){
    els.submitOverlayText.textContent=message||'訂單送出中，請勿重複點擊';
    els.submitOverlay.hidden=false;
    document.body.classList.add('is-submitting');
  }
  function hideSubmitOverlay(){
    els.submitOverlay.hidden=true;
    document.body.classList.remove('is-submitting');
  }
  $('utensilsDialog')?.addEventListener('click',event=>{
    const button=event.target.closest('[data-utensils]');
    if(!button)return;
    $('utensils').value=button.dataset.utensils;
    $('utensilsDialog').close();
    submitOrder(true);
  });
  $('closeUtensilsBtn')?.addEventListener('click',()=>$('utensilsDialog').close());
  function submitOrder(utensilsConfirmed=false){
    if(state.submitting||!validate())return;
    if(utensilsConfirmed!==true&&$('utensilsDialog')){$('utensilsDialog').showModal();return}
    if(buildOrderNote().length>300){toast('餐具需求與訂單備註合計請勿超過300字');$('note').focus();return}
    const meal=document.querySelector('input[name="mealPeriod"]:checked').value;
    const spicyCount=spicyPortionCount();
    const confirmText=`請確認送餐資訊：\n\n送餐日期：${displayDeliveryDate(els.deliveryDate.value)}\n餐期：${meal}\n地點：${els.mall.value}｜${els.building.value}｜${els.floor.value}\n櫃位：${$('counterName').value.trim()}\n餐具：${$('utensils')?.value||'未選擇'}\n加辣：${spicyCount>0?`共 ${spicyCount} 份（小魚干辣椒）`:'無'}\n\n確認後送出訂單？`;
    if(!window.confirm(confirmText))return;
    if(!validate())return;
    if(!state.requestId)state.requestId=makeRequestId();
    state.handledOrderNo='';
    state.submitting=true;els.submitBtn.disabled=true;els.submitBtn.textContent='送出中…';
    showSubmitOverlay('訂單送出中，請勿關閉頁面或重複點擊');
    state.pendingOrder=buildPayload();
    $('submitForm').action=cfg.API_URL;$('orderActionInput').value=state.editingOrderNo?'updateCustomerOrder':'submitOrder';$('payloadInput').value=JSON.stringify(state.pendingOrder);$('submitForm').submit();
    clearTimeout(state.submitTimer);
    state.submitTimer=setTimeout(()=>{
      if(state.submitting){
        state.submitting=false;els.submitBtn.textContent='重新確認送出';updateSummary();hideSubmitOverlay();
        toast('連線較久，請按「重新確認送出」；系統會避免重複訂單');
      }
    },30000);
  }
  // Accept only Apps Script HTTPS responses from the intended iframe (or its
  // nested sandbox), never unrelated windows with a matching message payload.
  function trustedApiMessage(event, frame) {
    if (!frame || !event.source) return false;
    if (!/^https:\/\/(?:script\.google\.com|script\.googleusercontent\.com|[a-z0-9-]+-script\.googleusercontent\.com)$/.test(event.origin)) return false;
    try {
      let source=event.source;
      for(let depth=0;depth<8&&source;depth++){
        if(source===frame.contentWindow)return true;
        const parent=source.parent;
        if(!parent||parent===source)break;
        source=parent;
      }
    } catch (_) {}
    return false;
  }
  async function handleSubmitResponse(event){
    if(!trustedApiMessage(event,$('submitFrame')))return;
    if(!event.data||event.data.source!=='savage-order-api')return;
    const d=event.data;
    if(d.action==='customerChangeMeal'){finishMealChange(d);return;}
    if(d.action==='spinReward'){handleSpinResponse(d);return}
    if(d.action==='customerHistory'){handleHistoryResponse(d);return}
    if(d.action==='customerCancelOrder'){handleCustomerCancelResponse(d);return}
    // Some iPhone iframe flows deliver the same successful order message twice.
    // Process it once so LINE Pay is never launched by two competing requests.
    if(d.ok&&d.orderNo&&state.handledOrderNo===d.orderNo)return;
    if(d.ok&&d.orderNo)state.handledOrderNo=d.orderNo;
    clearTimeout(state.submitTimer);state.submitting=false;els.submitBtn.textContent='送出訂單';hideSubmitOverlay();updateSummary();
    if(d.ok){
      saveDeliveryProfile();
      state.lastOrder={orderNo:d.orderNo,phone:$('contactPhone').value.trim(),rewardStatus:d.rewardStatus||null};state.requestId=null;
      renderOrderSuccess(d,state.pendingOrder||buildPayload());
      $('editOrderBtn').hidden=!!d.edited;if(d.edited){state.editingOrderNo='';state.originalPhone='';$('editBanner').hidden=true;$('submitBtn').textContent='送出訂單';}
      const selectedPayment=document.querySelector('input[name="paymentMethod"]:checked').value;
      if(selectedPayment==='LINE Pay'){
        try{
          showSubmitOverlay('訂單已建立，正在連接 LINE Pay…');
          const pay=await requestLinePay(d.orderNo);
          if(!pay || !pay.paymentUrl) throw new Error('LINE Pay 未回傳付款網址');
          try{localStorage.setItem('savage_linepay_pending',JSON.stringify({orderNo:d.orderNo,total:d.total,order:state.pendingOrder,savedAt:Date.now()}))}catch(ignore){}
          window.location.href=pay.paymentUrl;
          return;
        }catch(err){
          hideSubmitOverlay();
          $('orderFailMessage').textContent='訂單已建立（'+d.orderNo+'），但 LINE Pay 啟動失敗：'+(err.message||String(err))+'。請勿重複下單。';
          if(typeof $('orderResultDialog').showModal==='function') $('orderResultDialog').showModal(); else alert($('orderFailMessage').textContent);
          return;
        }
      }
      renderRewardProgress(d.rewardStatus);
      showOrderSuccessView();
    }else { const msg=d.error||'訂單送出失敗，請確認資料與網路連線後再試一次'; $('orderFailMessage').textContent=msg; if(typeof $('orderResultDialog').showModal==='function') $('orderResultDialog').showModal(); else alert(msg); }
  }

  function renderOrderSuccess(result,order){
    const items=Array.isArray(order.items)?order.items:[];
    const payment=order.paymentMethod||'—';
    const isLinePay=payment==='LINE Pay'||payment==='線上付款';
    const backendStatus=String(result.paymentStatus||'').trim();
    let paymentStatus='';
    let paymentNote='';
    if(backendStatus==='已付款')paymentStatus='已付款';
    else if(payment==='現金')paymentStatus='送達時付款';
    else if(payment==='轉帳')paymentStatus='等待轉帳／人工核對';
    else paymentStatus='付款資料已送出，待人工核對';
    if(isLinePay){
      paymentNote=paymentStatus==='已付款'
        ?'LINE Pay 付款已完成。'
        :'完成付款後，系統會自動更新付款狀態，不需要再傳手機後三碼。';
    }else if(payment==='轉帳'){
      paymentNote='完成轉帳後請保留明細，店家核對後會更新付款狀態。';
    }else{
      paymentNote='餐點送達櫃位時再以現金付款。';
    }
    $('successTitle').textContent=result.edited?'訂單更新成功':'訂單已成立';
    $('successLead').textContent=result.edited?'修改內容已成功送達店家。':'店家已收到您的訂單，請放心。';
    $('successOrderNo').textContent=result.orderNo||'—';
    $('successPaymentMethod').textContent=isLinePay?'LINE Pay':payment;
    $('successPaymentStatus').textContent=paymentStatus;
    $('successPaymentNote').textContent=paymentNote;
    $('successDeliveryDate').textContent=displayDeliveryDate(order.deliveryDate);
    $('successMealPeriod').textContent=order.mealPeriod||'—';
    $('successLocation').textContent=[order.mall,order.building,order.floor].filter(Boolean).join('｜')||'—';
    $('successCounter').textContent=order.counterName||'—';
    $('successContact').textContent=[order.contactName,order.contactPhone].filter(Boolean).join('｜')||'—';
    $('successTotal').textContent=Number(result.total||items.reduce((sum,item)=>sum+Number(item.price||0)*Number(item.qty||0),0)).toLocaleString('zh-TW');
    $('successItems').innerHTML=items.length?items.map(item=>{
      const qty=Number(item.qty||0),subtotal=Number(item.price||0)*qty;
      return `<li><div><strong>${esc(item.name||'餐點')}</strong>${item.riceOption?`<small>${esc(item.riceOption)}</small>`:''}</div><div><span>${qty} 份</span><strong>$${subtotal.toLocaleString('zh-TW')}</strong></div></li>`;
    }).join(''):'<li class="success-empty-item">餐點明細已記錄於訂單中</li>';
  }

  function showOrderSuccessView(){
    document.body.classList.add('order-success-mode');
    $('orderSuccessView').hidden=false;
    window.scrollTo({top:0,behavior:'auto'});
  }

  function hideOrderSuccessView(){
    $('orderSuccessView').hidden=true;
    document.body.classList.remove('order-success-mode');
  }


  function openHistoryDialog(){
    const phone=$('contactPhone').value.trim();
    if(phone&&!$('historyPhone').value)$('historyPhone').value=phone;
    $('historyResults').hidden=true;
    $('historyResults').innerHTML='';
    if(typeof $('historyDialog').showModal==='function')$('historyDialog').showModal();startHistoryAutoRefresh();
    setTimeout(()=>$('historyPhone').focus(),120);
  }
  function lookupHistory(){
    if(state.historyLoading)return;
    const phone=normalizePhone($('historyPhone').value);
    $('historyPhone').value=phone;
    if(!/^[0-9+()\-\s]{8,20}$/.test(phone)){toast('請輸入正確的聯絡手機');$('historyPhone').focus();return}
    state.historyLoading=true;
    $('historyLookupBtn').disabled=true;$('historyLookupBtn').textContent='查詢中…';$('historyLoading').hidden=false;$('historyResults').hidden=true;
    $('historyActionInput').value='customerHistory';
    $('historyPayloadInput').value=JSON.stringify({requestId:makeRequestId(),phone});
    $('historyForm').action=cfg.API_URL;$('historyForm').submit();
    setTimeout(()=>{if(state.historyLoading){state.historyLoading=false;$('historyLookupBtn').disabled=false;$('historyLookupBtn').textContent='查詢歷史訂單';$('historyLoading').hidden=true;toast('查詢逾時，請再試一次');}},20000);
  }
  function handleHistoryResponse(d){
    state.historyLoading=false;$('historyLookupBtn').disabled=false;$('historyLookupBtn').textContent='查詢歷史訂單';$('historyLoading').hidden=true;
    const box=$('historyResults');box.hidden=false;
    if(!d.ok){box.innerHTML=`<div class="history-error">${esc(d.error||'查詢失敗')}</div>`;return}
    state.historyOrders=Array.isArray(d.orders)?d.orders:[];
    if(!state.historyOrders.length){box.innerHTML='<div class="history-empty">目前找不到歷史訂單。</div>';return}
    box.innerHTML=`<div class="history-summary">共找到 <strong>${state.historyOrders.length}</strong> 筆最近訂單</div>`+state.historyOrders.map((o,i)=>{
      const items=(o.items||[]).map(x=>`<li><span>${esc(x.name)} ×${Number(x.qty||0)}</span>${x.riceOption?`<small>${esc(x.riceOption)}</small>`:''}</li>`).join('');
      return `<article class="history-order-card">
        <div class="history-order-top"><div><strong>${esc(o.deliveryDateDisplay||o.deliveryDate||'')}</strong><small>${esc(o.mealPeriod||'')}｜${esc(o.mall||'')} ${esc(o.building||'')} ${esc(o.floor||'')}</small></div><span class="history-status">${esc(o.status||'')}</span></div>
        <div class="history-counter">${o.mealChange?esc(o.mealChange.message):''}</div><div class="history-counter">${esc(o.counterName||'')}｜訂單 ${esc(o.orderNo||'')}</div>
        <ul>${items}</ul>
        <div class="history-order-bottom"><div><small>${esc(o.paymentMethod||'')}｜${esc(o.paymentStatus||'')}</small><strong>$${Number(o.total||0).toLocaleString('zh-TW')}</strong></div><div class="history-actions">${o.canChangeMeal?`<button type="button" class="history-reorder-button" data-history-change="${i}">更改餐期</button>`:''}<button type="button" class="history-reorder-button" data-history-reorder="${i}">再訂一次</button>${o.canCancel?`<button type="button" class="history-cancel-button" data-history-cancel="${i}">取消訂單</button>`:(String(o.status||'').includes('取消')?'':`<small class="history-cancel-note">${esc(o.cancelMessage||'已進入處理流程，如需取消請聯絡店家')}</small>`)}</div></div>
      </article>`;
    }).join('');
  }
  function onHistoryResultClick(e){
    const changeBtn=e.target.closest('[data-history-change]');
    if(changeBtn){openMealChange(Number(changeBtn.dataset.historyChange));return;}
    const cancelBtn=e.target.closest('[data-history-cancel]');
    if(cancelBtn){cancelHistoryOrder(Number(cancelBtn.dataset.historyCancel));return}
    const btn=e.target.closest('[data-history-reorder]');if(!btn)return;
    reorderFromHistory(Number(btn.dataset.historyReorder));
  }
  function cancelHistoryOrder(index){
    const order=state.historyOrders[index];if(!order||!order.canCancel)return;
    const paymentNote=order.paymentMethod==='LINE Pay'&&order.paymentStatus==='已付款'?'\n\n此筆已付款，取消後會標示「待退款」，請等待店家處理退款。':'';
    if(!confirm(`確定取消訂單 ${order.orderNo}？\n送餐日期：${order.deliveryDateDisplay||order.deliveryDate||''}${paymentNote}`))return;
    const phone=$('historyPhone').value.trim();
    $('historyPayloadInput').value=JSON.stringify({requestId:makeRequestId(),phone,pin,orderNo:order.orderNo,reason:'客人自行取消'});
    $('historyActionInput').value='customerCancelOrder';
    state.historyLoading=true;$('historyLoading').hidden=false;
    $('historyForm').action=cfg.API_URL;$('historyForm').submit();
  }
  function handleCustomerCancelResponse(d){
    state.historyLoading=false;$('historyLoading').hidden=true;
    if(!d.ok){toast(d.error||'取消失敗');return}
    toast(d.refundPending?'訂單已取消，付款將由店家確認退款':'訂單已取消');
    $('historyActionInput').value='customerHistory';
    lookupHistory();
  }
  function reorderFromHistory(index){
    const order=state.historyOrders[index];if(!order)return;
    document.querySelectorAll('input[name="mealPeriod"]').forEach(r=>r.checked=false);
    state.cart.clear();
    els.menuRoot.querySelectorAll('[data-qty]').forEach(el=>el.textContent='0');
    els.menuRoot.querySelectorAll('[data-options]').forEach(el=>{el.innerHTML='';el.hidden=true});
    let skipped=0;
    (order.items||[]).forEach(row=>{
      const item=state.menu.find(x=>x['品項']===row.name);
      if(!item){skipped++;return}
      const limited=String(item['限量品']).toLowerCase()==='true',soldOut=String(item['今日售完']).toLowerCase()==='true'||(limited&&Number(item['每日庫存']||0)<=0);
      if(soldOut){skipped++;return}
      const qty=Math.max(0,Math.floor(Number(row.qty)||0));if(!qty)return;
      const entry=state.cart.get(row.name)||{item,qty:0,portions:[]};
      const riceEnabled=String(item['飯量可選']).toLowerCase()!=='false';
      for(let n=0;n<qty;n++){
        entry.qty++;
        if(riceEnabled)entry.portions.push(portionFromRiceOption(row.riceOption));
      }
      state.cart.set(row.name,entry);
    });
    state.cart.forEach((entry,name)=>{
      const q=document.querySelector(`[data-qty="${cssEsc(name)}"]`);if(q)q.textContent=entry.qty;
      renderPortionOptions(name);
    });
    enforceSweetPotatoLimit(false);updateSummary();
    stopHistoryAutoRefresh();$('historyDialog').close();
    const first=els.menuRoot.querySelector('.menu-category');if(first)first.scrollIntoView({behavior:'smooth',block:'start'});
    toast(skipped?`已帶入可訂餐點，${skipped} 項目前無法再訂`:'已帶入上次餐點，可再調整後送出');
  }


  let mealChangeOrder=null,mealChangeRequest='',mealChangeTimer;
  function openMealChange(index){
    mealChangeOrder=state.historyOrders[index];if(!mealChangeOrder)return;
    stopHistoryAutoRefresh();
    $('changeMealOriginal').textContent=`原餐期：${mealChangeOrder.deliveryDate} ${mealChangeOrder.mealPeriod}`;
    $('changeMealDate').min=taipeiToday();$('changeMealDate').value=mealChangeOrder.deliveryDate;
    $('changeMealPeriod').value='';$('changeMealSubmit').disabled=false;
    $('changeMealDialog').showModal();
  }
  function sendMealChange(){
    if(!mealChangeOrder||!$('changeMealDate').value||!$('changeMealPeriod').value){toast('請選擇新的配送日期及餐期');return;}
    const date=$('changeMealDate').value,meal=$('changeMealPeriod').value;
    if(date<taipeiToday()){toast('不能選擇過去日期');return;}
    if(!confirm(`申請改為 ${date} ${meal}？\n若需店家確認，核准前仍依原餐期安排。原付款紀錄會保留。`))return;
    mealChangeRequest=makeRequestId();$('changeMealSubmit').disabled=true;
    $('historyActionInput').value='customerChangeMeal';
    $('historyPayloadInput').value=JSON.stringify({requestId:mealChangeRequest,orderNo:mealChangeOrder.orderNo,phone:$('historyPhone').value,deliveryDate:date,mealPeriod:meal});
    $('historyForm').action=cfg.API_URL;$('historyForm').submit();
    clearTimeout(mealChangeTimer);mealChangeTimer=setTimeout(()=>{ $('changeMealSubmit').disabled=false;toast('回應較慢，請查詢訂單確認結果，勿重複申請');},25000);
  }
  function finishMealChange(d){
    if(!mealChangeRequest||d.requestId!==mealChangeRequest)return;clearTimeout(mealChangeTimer);mealChangeRequest='';
    $('changeMealSubmit').disabled=false;
    if(!d.ok){toast(d.error||'更改失敗');return;}
    $('changeMealDialog').close();$('historyActionInput').value='customerHistory';
    alert(d.message);lookupHistory();startHistoryAutoRefresh();
  }
  $('changeMealSubmit').addEventListener('click',sendMealChange);
  $('changeMealClose').addEventListener('click',()=>{$('changeMealDialog').close();});
  $('changeMealDialog').addEventListener('close',startHistoryAutoRefresh);
  function startEditOrder(){
    if(!state.lastOrder)return;state.editingOrderNo=state.lastOrder.orderNo;state.originalPhone=state.lastOrder.phone;
    hideOrderSuccessView();$('editOrderNo').textContent=state.editingOrderNo;$('editBanner').hidden=false;$('submitBtn').textContent='更新原訂單';
    window.scrollTo({top:0,behavior:'smooth'});toast('可修改餐點與資料，完成後按「更新原訂單」');
  }

  function renderRewardProgress(status){
    const box=$('rewardProgress'),btn=$('spinBtn');
    if(!status){box.hidden=true;return}
    box.hidden=false;
    $('rewardProgressTitle').textContent=`你已累積 ${status.orderCount} 次下單`;
    if(status.availableSpins>0){
      $('rewardProgressText').textContent=`目前可轉 ${status.availableSpins} 次好運輪盤！`;
      btn.hidden=false;
    }else{
      const remain=Math.max(0,status.nextSpinIn||0);
      $('rewardProgressText').textContent=remain===0?'即將獲得下一次抽獎資格':`再下單 ${remain} 次，就能轉一次輪盤`;
      btn.hidden=true;
    }
  }

  let wheelFrame=null;
  let wheelAngle=0;
  let wheelLastTime=0;

  function wheelStage(){return els.prizeWheel.closest('.wheel-stage')}

  function stopWheelFrame(){
    if(wheelFrame!==null)cancelAnimationFrame(wheelFrame);
    wheelFrame=null;
    wheelLastTime=0;
  }

  function beginWheelMotion(){
    stopWheelFrame();
    els.prizeWheel.style.transition='none';
    wheelStage().classList.add('is-spinning');
    const step=(time)=>{
      if(!state.spinning)return;
      if(!wheelLastTime)wheelLastTime=time;
      const elapsed=Math.min(34,time-wheelLastTime);
      wheelLastTime=time;
      wheelAngle+=elapsed*.58;
      els.prizeWheel.style.transform=`rotate(${wheelAngle}deg)`;
      wheelFrame=requestAnimationFrame(step);
    };
    wheelFrame=requestAnimationFrame(step);
  }

  function wheelLandingAngle(prize){
    // 10 等分與後台機率一致：蒸蛋 1 格、折抵 1 格、沒中 8 格。
    let centerAngle;
    if(prize.includes('蒸蛋'))centerAngle=18;
    else if(prize.includes('折抵'))centerAngle=54;
    else{
      const noWinCenters=[90,126,162,198,234,270,306,342];
      centerAngle=noWinCenters[Math.floor(Math.random()*noWinCenters.length)];
    }
    return (360-centerAngle)%360;
  }

  function landWheel(prize,onComplete){
    stopWheelFrame();
    const currentMod=((wheelAngle%360)+360)%360;
    const landingMod=wheelLandingAngle(prize);
    const forwardOffset=(landingMod-currentMod+360)%360;
    const reducedMotion=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const duration=reducedMotion?1400:5200;
    const finalAngle=wheelAngle+(reducedMotion?2:6)*360+forwardOffset;
    let finished=false;
    let fallbackTimer;
    const finish=()=>{
      if(finished)return;
      finished=true;
      clearTimeout(fallbackTimer);
      els.prizeWheel.removeEventListener('transitionend',handleEnd);
      wheelAngle=finalAngle;
      wheelStage().classList.remove('is-spinning');
      wheelStage().classList.add('has-landed');
      onComplete();
    };
    const handleEnd=(event)=>{if(event.propertyName==='transform')finish()};
    els.prizeWheel.addEventListener('transitionend',handleEnd);
    fallbackTimer=setTimeout(finish,duration+350);
    requestAnimationFrame(()=>{
      els.prizeWheel.style.transition=`transform ${duration}ms cubic-bezier(.08,.72,.12,1)`;
      els.prizeWheel.style.transform=`rotate(${finalAngle}deg)`;
    });
  }

  function openWheel(){
    if(!state.lastOrder)return;
    stopWheelFrame();
    wheelAngle=0;
    wheelStage().classList.remove('is-spinning','has-landed');
    els.wheelDialog.classList.remove('wheel-winner','wheel-no-win');
    els.prizeWheel.style.transition='none';
    els.prizeWheel.style.transform='rotate(0deg)';
    els.spinResult.hidden=true;
    $('startSpinBtn').hidden=false;
    $('startSpinBtn').disabled=false;
    els.wheelDialog.showModal();
  }

  function startSpin(){
    if(state.spinning||!state.lastOrder)return;
    state.spinning=true;
    $('startSpinBtn').disabled=true;
    $('startSpinBtn').textContent='轉動中…';
    beginWheelMotion();
    $('spinPayloadInput').value=JSON.stringify({phone:state.lastOrder.phone,orderNo:state.lastOrder.orderNo});
    $('spinForm').action=cfg.API_URL;
    $('spinForm').submit();
  }

  function handleSpinResponse(d){
    if(!state.spinning)return;
    if(!d.ok){
      state.spinning=false;
      stopWheelFrame();
      wheelStage().classList.remove('is-spinning');
      els.prizeWheel.style.transition='transform .7s ease-out';
      $('startSpinBtn').disabled=false;
      $('startSpinBtn').textContent='開始轉動';
      toast(d.error||'輪盤暫時無法使用');
      return;
    }
    const prize=d.reward||'沒中，下次加油';
    const isNoWin=prize.includes('沒中')||prize.includes('加油')||(!prize.includes('蒸蛋')&&!prize.includes('折抵'));
    landWheel(prize,()=>{
      state.spinning=false;
      $('startSpinBtn').hidden=true;
      $('startSpinBtn').textContent='開始轉動';
      els.spinResult.hidden=false;
      els.wheelDialog.classList.add(isNoWin?'wheel-no-win':'wheel-winner');
      $('spinPrize').textContent=isNoWin?'這次沒中，下次加油！':prize;
      $('spinResultLead').textContent=isNoWin?'再接再厲':'恭喜獲得';
      $('spinCoupon').hidden=isNoWin;
      $('spinCoupon').textContent=d.couponCode||'';
      $('spinResultNote').textContent=isNoWin?'完成下一輪累積後，還可以再挑戰一次。':'下次點餐請填入此優惠碼，有效期限以系統記錄為準。';
      if(state.lastOrder&&state.lastOrder.rewardStatus){
        state.lastOrder.rewardStatus.availableSpins=Math.max(0,Number(state.lastOrder.rewardStatus.availableSpins||1)-1);
      }
    });
  }
  // V39：歷史訂單視窗開啟時自動更新配送狀態
  let historyAutoTimer=null;
  function startHistoryAutoRefresh(){
    stopHistoryAutoRefresh();
    historyAutoTimer=setInterval(()=>{
      const d=$('historyDialog');
      if(d&&d.open&&!state.historyLoading&&$('historyPhone').value.trim()) lookupHistory();
    },15000);
  }
  function stopHistoryAutoRefresh(){if(historyAutoTimer){clearInterval(historyAutoTimer);historyAutoTimer=null;}}

  function showFatal(msg){els.menuLoading.innerHTML=`<strong>載入失敗</strong><br>${esc(msg)}<br><button type="button" class="primary-button" onclick="location.reload()">重新載入</button>`}
  function toast(msg){const t=$('toast');t.textContent=msg;t.hidden=false;clearTimeout(toast.timer);toast.timer=setTimeout(()=>t.hidden=true,3200)}
  function categoryEmoji(name){if(name.includes('限量'))return'🔥';if(name.includes('百元'))return'🍱';if(name.includes('雞'))return'🐔';if(name.includes('豚'))return'🐷';if(name.includes('牛'))return'🐂';if(name.includes('魚'))return'🐟';if(name.includes('時蔬'))return'🥦';if(name.includes('湯'))return'🥣';if(name.includes('飲'))return'🥤';if(name.includes('加購'))return'➕';return'🍽️'}
  function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]))}
  const escAttr=esc;function cssEsc(s){return window.CSS&&CSS.escape?CSS.escape(s):String(s).replace(/(["\\])/g,'\\$1')}
  init();
})();
