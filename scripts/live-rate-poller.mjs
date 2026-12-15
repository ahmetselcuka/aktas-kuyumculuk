import {pathToFileURL} from 'node:url';
const base = process.env.FIREBASE_DATABASE_URL || 'https://aktas-kuyumculuk-default-rtdb.firebaseio.com';
const path = process.env.FIREBASE_LIVE_RATES_PATH || 'aktasKuyumculuk/liveRates.json';
const destination = base.replace(/\/$/,'')+'/'+path;
const timeout = () => AbortSignal.timeout(12000);
export const PRODUCTS = [
  ['22','22 Ayar','22 Ayar Bilezik','TRY','gram'],
  ['GA','24 Ayar','24 Ayar','TRY','gram'],
  ['C','Çeyrek (Yeni)','Çeyrek (Yeni)','TRY','adet'],
  ['Y','Yarım (Yeni)','Yarım (Yeni)','TRY','adet'],
  ['CMR','Tek Lira (Yeni)','Ziynet Lira (Yeni)','TRY','adet'],
  ['ATA','Ata Lira','Cumhuriyet','TRY','adet'],
  ['GR','Gremse (Yeni)',"2.5'luk (Yeni)",'TRY','adet'],
  ['GUMUS','Gümüş','GUMUS','TRY','gram'],
  ['ONS','Ons altın','ONS','USD','ons'],
  ['HAS','Has altın','ALTIN','TRY','gram']
];
export function mapGramhanePayload(data) {
  const date = data?.meta?.tarih;
  if(data?.meta?.status !== 'success'||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(date)) throw Error('Gramhane veri veya tarih hatası');
  const ms=Date.parse(date.replace(' ','T')+'+03:00');
  if(!Number.isFinite(ms)||ms>Date.now()+30000||new Date(ms+10800000).toISOString().slice(0,19)!==date.replace(' ','T')) throw Error('Geçersiz fiyat saati');
  const updatedAt=new Date(ms).toISOString();
  const rates=PRODUCTS.map(([key,label,sourceCode,currency,unit])=>{
    const group=['GUMUS','ONS','HAS'].includes(key)?data.kurlar:data.ziynet_ve_diger;
    const {alis:buy,satis:sell,yuzde}=group?.[sourceCode]??{};
    if(![buy,sell].every(n=>Number.isFinite(n)&&n>0)||sell<buy) throw Error('Eksik veya geçersiz fiyat '+sourceCode);
    return {key,label,sourceCode,currency,unit,buy,sell,updatedAt,change:Number.isFinite(yuzde)?yuzde.toFixed(2):'—',trend:yuzde>0?'up':yuzde<0?'down':'flat'};
  });
  return {source:'Gramhane',updatedAt,receivedAt:new Date().toISOString(),rates};
}
export async function fetchGramhanePayload(){
  const key=process.env.GRAMHANE_API_KEY?.trim();
  const url=new URL(key?'https://api.gramhane.com/v2/prices.json':'https://api.gramhane.com/v1/prices.json');
  if(key)url.searchParams.set('key',key);
  const res=await fetch(url,{headers:{'User-Agent':'AktasKuyumculuk/1.0'},signal:timeout(),redirect:'error'});
  if(!res.ok)throw Error('Gramhane HTTP '+res.status);
  return mapGramhanePayload(await res.json());
}
export async function runOnce(){
  const payload=await fetchGramhanePayload();
  if(process.argv.includes('--dry-run'))return console.log(JSON.stringify(payload));
  const r=await fetch(destination,{headers:{'X-Firebase-ETag':'true'},signal:timeout()});
  const tag=r.headers.get('etag');
  if(!r.ok||!tag)throw Error('Firebase okuma hatası '+r.status);
  const old=await r.json();
  if(old?.maintenance===true)return console.log('Bakım açık. Gramhane verisi doğrulandı, yayın kapalı.',payload.rates.length,payload.updatedAt);
  if(Date.parse(old?.updatedAt)>Date.parse(payload.updatedAt))throw Error('Eski veri reddedildi');
  const result=await fetch(destination,{method:'PUT',headers:{'Content-Type':'application/json','If-Match':tag},body:JSON.stringify(payload),signal:timeout()});
  if(!result.ok)throw Error('Firebase güncelleme hatası '+result.status);
  console.log('Gramhane',payload.rates.length,payload.updatedAt);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const watch=process.argv.includes('--watch');
  do{
    try{await runOnce();}
    catch(e){console.error(e instanceof SyntaxError?'Geçersiz JSON':e.message);if(!watch)process.exitCode=1;}
    if(watch)await new Promise(resolve=>setTimeout(resolve,60000));
  }while(watch);
}
