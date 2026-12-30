/**
 * The page behind the e-mailed "pay again" / "set up automatic renewal" links: GET /api/platform/renew?t=<token>&mode=pay|auto.
 * It is served by the API itself (no site deploy needed) and only calls /api/platform/renew/{info,start,verify} on the same origin.
 * The token only identifies a shop; it can start a payment and nothing else.
 */
export function renewPageHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>looq store · renew your plan</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#f4f4f5;color:#111;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{width:100%;max-width:440px}.brand{font-size:22px;font-weight:800;letter-spacing:-.04em;margin:0 0 18px;color:#111}.brand span{font-weight:600;color:#5f6368}
.card{background:#fff;border:1px solid #e8e8e8;border-radius:20px;padding:28px}h1{margin:0 0 8px;font-size:26px;line-height:1.15;letter-spacing:-.03em}
p{margin:0 0 12px;color:#5f6368}.price{font-size:40px;font-weight:800;letter-spacing:-.04em;color:#111;margin:8px 0 2px}.price small{font-size:15px;font-weight:500;color:#5f6368}
button,a.btn{display:flex;align-items:center;justify-content:center;width:100%;height:52px;margin-top:18px;border:0;border-radius:999px;background:#FFCC00;color:#111;font-size:16px;font-weight:600;font-family:inherit;text-decoration:none;cursor:pointer}
button:hover,a.btn:hover{background:#f2c200}button:disabled{opacity:.6;cursor:default}a.alt{display:block;margin-top:14px;text-align:center;font-size:14px;font-weight:600;color:#111}
.err{margin-top:14px;padding:12px 14px;border:1px solid #e8b4b4;background:#fdf3f3;border-radius:12px;color:#111;font-size:14px}.small{font-size:13px;margin-top:14px}
</style></head><body><main><p class="brand">looq<span> store</span></p><div class="card" id="card"><p>Loading…</p></div></main>
<script nonce="${nonce}">
(function(){
var q=new URLSearchParams(location.search),T=q.get("t")||"",M=q.get("mode")==="auto"?"auto":"pay",card=document.getElementById("card");
var money=function(m){return "\\u20B9"+Math.round(m/100).toLocaleString("en-IN")};
var date=function(s){return new Date(s*1000).toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric"})};
var esc=function(s){return String(s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})};
function post(path,body){return fetch(path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json().catch(function(){return null}).then(function(j){if(!r.ok)throw Object.assign(new Error((j&&j.error&&j.error.message)||"Something went wrong. Please try again."),{code:j&&j.error&&j.error.code});return j&&j.data?j.data:j})},function(){throw new Error("Couldn't reach looq store. Check your connection and try again.")})}
function load(){return window.Razorpay?Promise.resolve():new Promise(function(res,rej){var s=document.createElement("script");s.src="https://checkout.razorpay.com/v1/checkout.js";s.nonce="${nonce}";s.onload=res;s.onerror=function(){rej(new Error("Couldn't load the payment window. Check your connection and try again."))};document.head.appendChild(s)})}
function view(h){card.innerHTML=h}
var admin=function(i){return i.adminUrl?'<a class="btn" href="'+esc(i.adminUrl)+'">Open my shop admin</a>':""};
var display={blocks:{cards:{name:"Pay by card",instruments:[{method:"card"}]},upi:{name:"UPI / QR",instruments:[{method:"upi"}]}},sequence:["block.cards","block.upi"],preferences:{show_default_blocks:true}};
function show(info){
  if(info.autoRenew)return view("<h1>Automatic renewal is on</h1><p>"+esc(info.shop)+" renews by itself each month. Nothing to pay now.</p>"+admin(info));
  if(M==="auto")view("<h1>Set up automatic renewal</h1><p>Save a card or set up UPI AutoPay for <b>"+esc(info.shop)+"</b>. "+(info.paidUntil?"You're paid until "+date(info.paidUntil)+"; the first automatic charge of "+money(info.priceMinor)+" + GST happens then.":"The first charge of "+money(info.priceMinor)+" + GST happens now.")+" You can stop it any time.</p><button id=\\"go\\">Set up automatic renewal</button><div id=\\"msg\\"></div>");
  else view("<h1>Renew "+esc(info.shop)+"</h1><p>"+(info.paidUntil?"Your plan runs until "+date(info.paidUntil)+". Pay now to add a month.":"Pay to open your shop.")+"</p><div class=\\"price\\">"+money(info.priceMinor)+" <small>+ GST / month</small></div><p class=\\"small\\">Card, UPI or QR. Secure payment by Razorpay.</p><button id=\\"go\\">Pay "+money(info.priceMinor)+" + GST</button><div id=\\"msg\\"></div><a class=\\"alt\\" href=\\"?t="+encodeURIComponent(T)+"&mode=auto\\">Or set up automatic renewal instead</a>");
  document.getElementById("go").onclick=function(){start(info)};
}
function err(e){var m=document.getElementById("msg");if(m)m.innerHTML='<div class="err">'+esc(e.message||e)+"</div>";var b=document.getElementById("go");if(b)b.disabled=false}
function success(info,r){
  if(r.state==="processing")return view("<h1>Payment received</h1><p>We're confirming it with Razorpay. Your plan updates in a minute; you don't need to do anything.</p>");
  if(r.state==="autorenew")return view("<h1>Automatic renewal is on</h1><p>"+(r.paidUntil?"Your first automatic charge happens on "+date(r.paidUntil)+".":"Your plan will renew each month.")+"</p>"+admin(info));
  view("<h1>Thank you, you're paid up</h1><p>"+esc(info.shop)+" is paid until <b>"+(r.paidUntil?date(r.paidUntil):"next month")+"</b>. A receipt is on its way to your e-mail.</p>"+admin(info));
}
function start(info){
  var b=document.getElementById("go");b.disabled=true;document.getElementById("msg").innerHTML="";
  Promise.all([load(),post("/api/platform/renew/start",{token:T,mode:M})]).then(function(a){
    var s=a[1];
    if(s.paid)return success(info,{state:"paid",paidUntil:s.paid.paidUntil});
    var o={key:s.keyId,name:"looq store",description:M==="auto"?"Automatic renewal for "+s.shop:"Hosted plan \\u00b7 "+money(s.priceMinor)+" a month + GST",prefill:{name:s.name||"",email:s.email||""},theme:{color:"#111111"},config:{display:display},
      handler:function(r){view("<h1>Confirming…</h1><p>Please keep this page open.</p>");post("/api/platform/renew/verify",Object.assign({token:T},r)).then(function(v){success(info,v)},function(e){view("<h1>We couldn't confirm it</h1><p>"+esc(e.message)+" If money left your account it will be applied automatically within a few minutes.</p>")})},
      modal:{ondismiss:function(){b.disabled=false}}};
    if(s.orderId)o.order_id=s.orderId;else o.subscription_id=s.subscriptionId;
    var rp=new window.Razorpay(o);rp.on("payment.failed",function(r){err(new Error((r&&r.error&&r.error.description)||"The payment didn't go through. You weren't charged."))});rp.open();
  }).catch(function(e){err(e)});
}
if(!T)view("<h1>This link isn't valid</h1><p>Sign in to your shop admin to pay.</p>");
else post("/api/platform/renew/info",{token:T}).then(show,function(e){view("<h1>This link doesn't work</h1><p>"+esc(e.message)+"</p>")});
})();
</script></body></html>`;
}

export const renewPageCsp = (nonce: string) =>
  `default-src 'none'; script-src 'nonce-${nonce}' 'strict-dynamic' https://checkout.razorpay.com; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:; ` +
  `connect-src 'self' https://*.razorpay.com; frame-src https://api.razorpay.com https://checkout.razorpay.com; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`;
