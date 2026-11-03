// Recurring mall delivery policy, effective 2026-10-30 (Asia/Taipei).
// Only availability is changed; existing orders and payments are never modified.
function hanshinWeeklyRule_(date,mall) {
  if(String(date)<'2026-10-30')return null;
  var day=new Date(String(date)+'T00:00:00Z').getUTCDay();
  if(mall!=='漢神洲際購物廣場')return {
    weekday:day,mall:mall,lunchOpen:false,dinnerOpen:false,
    reason:'目前僅配送漢神洲際購物廣場，其他百貨暫停配送',
    effectiveFrom:'2026-10-30'
  };
  return {weekday:day,mall:mall,lunchOpen:day===0||day===6,dinnerOpen:day!==6,
    reason:'固定配送：週一至週五只送晚餐、週六只送午餐、週日午晚餐皆配送',
    effectiveFrom:'2026-10-30'};
}
function hanshinWeeklyRules_(ss) {
  ss=ss||SpreadsheetApp.openById(CONFIG.spreadsheetId);
  var names=mallOrderingNames_(ss),rows=[];
  names.forEach(function(mall) {
    for(var day=0;day<7;day++) {
      // 2026-11-01 is a Sunday; only weekday and effectiveFrom are published.
      rows.push(hanshinWeeklyRule_('2026-11-0'+(day+1),mall));
    }
  });
  return rows;
}
var hanshinBasePublicOrdering_ = publicMallOrdering_;
publicMallOrdering_ = function(ss) {
  ss=ss||SpreadsheetApp.openById(CONFIG.spreadsheetId);
  return hanshinBasePublicOrdering_(ss).concat(hanshinWeeklyRules_(ss));
};
var hanshinBaseAvailability_ = mallOrderAvailability_;
mallOrderAvailability_ = function(ss,date,mealPeriod,mall) {
  var rule=hanshinWeeklyRule_(date,mall);
  if(rule&&((mealPeriod==='午餐'&&!rule.lunchOpen)||(mealPeriod==='晚餐'&&!rule.dinnerOpen)))
    return {open:false,message:mall+' '+date+' '+mealPeriod+'暫停配送：'+rule.reason};
  return hanshinBaseAvailability_(ss,date,mealPeriod,mall);
};
var hanshinBaseGetOrdering_ = getMallOrdering_;
getMallOrdering_ = function(token,date) {
  var result=hanshinBaseGetOrdering_(token,date);
  result.rows=result.rows.map(function(row) {
    var rule=hanshinWeeklyRule_(date,row.mall);
    if(!rule)return row;
    return {date:row.date,mall:row.mall,lunchOpen:row.lunchOpen&&rule.lunchOpen,
      dinnerOpen:row.dinnerOpen&&rule.dinnerOpen,
      reason:row.reason||rule.reason};
  });
  return result;
};

// Manual read-only audit: no orders, payments, settings or authentication are written.
function auditMallDeliveryPolicy() {
  var ss=SpreadsheetApp.openById(CONFIG.spreadsheetId);
  var names=mallOrderingNames_(ss),publicRows=publicMallOrdering_(ss),results=[];
  ['2026-11-03','2026-11-07','2026-11-08'].forEach(function(date) {
    names.forEach(function(mall) {
      ['午餐','晚餐'].forEach(function(meal) {
        var day=new Date(date+'T00:00:00Z').getUTCDay();
        var expected=mall==='漢神洲際購物廣場'&&(meal==='午餐'?(day===0||day===6):day!==6);
        var backend=mallOrderAvailability_(ss,date,meal,mall).open;
        var blocked=publicRows.some(function(r) {
          return r.mall===mall&&(r.date===date||(r.weekday===day&&date>=r.effectiveFrom))&&
            (meal==='午餐'?!r.lunchOpen:!r.dinnerOpen);
        });
        if(backend!==expected||(!blocked)!==expected)throw new Error('Policy mismatch: '+date+' '+mall+' '+meal);
        results.push({date:date,mall:mall,meal:meal,open:backend});
      });
    });
  });
  console.log(JSON.stringify({passed:results.length,results:results}));
}
