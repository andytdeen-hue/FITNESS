import {createClient} from '@supabase/supabase-js';
const response=(code,body)=>({statusCode:code,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Health-Sync-Version':'2026-12-15.2'},body:JSON.stringify(body)});
function normalize(payload){
 const dayOk=d=>typeof d==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&!Number.isNaN(Date.parse(d+"T12:00:00Z"))&&new Date(d+"T12:00:00Z").toISOString().slice(0,10)===d;
 const fields={weight_lb:1500,steps:150000,active_kcal:15000,workout_kcal:15000};
 const rows=new Map();
 const put=(day,key,value)=>{if(!dayOk(day))throw Error("Invalid day (YYYY-MM-DD)");if(value===null||value===""||!Number.isFinite(Number(value))||Number(value)<0||Number(value)>fields[key]||(key==="weight_lb"&&Number(value)===0))throw Error("Invalid quantity for "+key);const row=rows.get(day)||{day};row[key]=key==="steps"?Math.round(Number(value)):Math.round(Number(value)*100)/100;rows.set(day,row);};
 const metrics=payload?.data?.metrics??payload?.metrics;
 if(Array.isArray(metrics)){
  const seen=new Map(),weights=new Map();
  for(const metric of metrics){
   if(!metric||typeof metric!=="object")continue;
   const name=String(metric.name||"").toLowerCase();
   const key=({body_mass:"weight_lb",weight_body_mass:"weight_lb",weight:"weight_lb",step_count:"steps",active_energy:"active_kcal",active_energy_burned:"active_kcal"})[name];
   if(!key)continue;
   if(!Array.isArray(metric.data))throw Error("Invalid metric data");
   for(const sample of metric.data){
    if(!sample||sample.qty==null)continue;
    const stamp=String(sample.date||sample.startDate||sample.start||"");const day=stamp.slice(0,10);
    const unit=String(sample.units||metric.units||"").trim().toLowerCase();let n=Number(sample.qty);
    if(!Number.isFinite(n)||n<0)throw Error("Invalid metric quantity");
    if(key==="weight_lb"){if(["kg","kilogram","kilograms"].includes(unit))n*=2.20462262185;else if(!["lb","lbs","pound","pounds"].includes(unit))throw Error("Unsupported weight unit");const prior=weights.get(day);if(prior&&prior>stamp)continue;weights.set(day,stamp);}
    else{
     if(key==="steps"&&!["count","steps"].includes(unit))throw Error("Unsupported steps unit");
     if(key==="active_kcal"){if(unit==="kj")n/=4.184;else if(!["kcal","calories","calorie"].includes(unit))throw Error("Unsupported energy unit");}
     const id=day+":"+key;
     if(seen.has(id)){const p=seen.get(id);if(p.stamp===stamp&&p.n===n)continue;throw Error("Multiple samples per day: enable Summarize Data and Days grouping, with combined/preferred data sources.");}
     seen.set(id,{stamp,n});
    }
    put(day,key,n);
   }
  }
 }else{
  const raw=Array.isArray(payload?.days)?payload.days:Array.isArray(payload)?payload:[payload];
  for(const row of raw){if(!row||typeof row!=="object")throw Error("Invalid daily summary");const day=row.day||row.date;if(!dayOk(day))throw Error("Invalid day or unsupported export format; use JSON Health Metrics");let found=false;for(const key of Object.keys(fields)){if(row[key]!=null&&row[key]!==""){put(day,key,row[key]);found=true;}}if(!found)throw Error("No recognized activity or weight fields");}
 }
 if(!rows.size)throw Error("No supported metrics found; select Step Count, Active Energy or Weight");
 if(rows.size>14)throw Error("Send no more than 14 days per request");
 return [...rows.values()].sort((a,b)=>a.day.localeCompare(b.day));
}
export const handler=async(event)=>{
 // Public, static readiness probe: never returns health data, tokens or configuration.
 if(event.httpMethod==='GET')return response(200,{status:'online',version:'2026-12-15.2',accepts:'Health Auto Export daily JSON'});
 if(event.httpMethod!=='POST')return response(405,{error:'POST required'});
 const expected=process.env.HEALTH_SYNC_TOKEN;
 const auth=event.headers?.authorization||event.headers?.Authorization||'';
 if(!expected||auth!==`Bearer ${expected}`)return response(401,{error:'Unauthorized'});
 const body=event.isBase64Encoded?Buffer.from(event.body||'','base64').toString('utf8'):(event.body||'');
 if(Buffer.byteLength(body,'utf8')>4000000)return response(413,{error:'Payload too large; use daily summaries and smaller exports'});
 if(!process.env.SUPABASE_URL||!process.env.SUPABASE_SERVICE_ROLE_KEY||!process.env.HEALTH_USER_ID)return response(503,{error:'Server not configured'});
 let payload;try{payload=JSON.parse(body)}catch{return response(400,{error:'Invalid JSON'})}
 let rows;try{rows=normalize(payload)}catch(error){console.warn('health-sync rejected payload format');return response(400,{error:error.message})}
 const supabase=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false}});
 // Group by supplied columns to avoid nulling out omitted fields. Updates replace
 // full-day totals rather than adding repeated exports to existing values.
 const groups=new Map(),at=new Date().toISOString();
 for(const row of rows){const mask=Object.keys(row).sort().join(',');if(!groups.has(mask))groups.set(mask,[]);groups.get(mask).push({user_id:process.env.HEALTH_USER_ID,...row,updated_at:at});}
 let saved=0;
 for(const group of groups.values()){
  const {error}=await supabase.from('daily_logs').upsert(group,{onConflict:'user_id,day',defaultToNull:false});
  if(error)return response(500,{error:'Unable to save records',days_saved:saved});
  saved+=group.length;
 }
 return response(200,{ok:true,days_saved:saved,at});
};
