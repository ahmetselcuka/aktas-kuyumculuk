import { pathToFileURL } from 'node:url';
import { subscribe } from 'node:diagnostics_channel';
import { setDefaultResultOrder } from 'node:dns';
const DATABASE = process.env.FIREBASE_DATABASE_URL || 'https://aktas-kuyumculuk-default-rtdb.firebaseio.com';
const LIVE_PATH = process.env.FIREBASE_LIVE_RATES_PATH || 'aktasKuyumculuk/liveRates.json';
const INTERVAL = Math.max(5000, Number(process.env.FETCH_INTERVAL_MS) || 20000);
const TIMEOUT = Math.max(1000, Number(process.env.API_TIMEOUT_MS) || 15000);
const SOCKET_URL = 'wss://hrmsocketonly.haremaltin.com/socket.io/?EIO=4&transport=websocket';
export const PRODUCTS = [
  ['22','22 Ayar','AYAR22','TRY','gram'],
  ['GA','24 Ayar','KULCEALTIN','TRY','gram'],
  ['C','Çeyrek (Yeni)','CEYREK_YENI','TRY','adet'],
  ['Y','Yarım (Yeni)','YARIM_YENI','TRY','adet'],
  ['CMR','Tek Lira (Yeni)','TEK_YENI','TRY','adet'],
  ['ATA','Ata Lira (Yeni)','ATA_YENI','TRY','adet'],
  ['GR','Gremse (Yeni)','GREMESE_YENI','TRY','adet'],
  ['GUMUS','Gümüş','GUMUSTRY','TRY','gram'],
  ['ONS','Ons altın','ONS','USD','ons'],
  ['HAS','Has altın','ALTIN','TRY','gram']
];
function numeric(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || !v.trim()) return NaN;
  return Number(v.includes(',') ? v.replace(/\./g,'').replace(',','.') : v);
}
function sourceTime(value) {
  const m = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(value || '');
  if (!m) throw Error('Harem fiyat tarihi eksik');
  const iso = `${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}+03:00`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms > Date.now() + 300000) throw Error('Harem fiyat tarihi geçersiz');
  return new Date(ms).toISOString();
}
export function mapHaremPayload(payload) {
  const rates = PRODUCTS.map(([key,label,code,currency,unit]) => {
    const r = payload?.data?.[code];
    if (!r || r.code !== code) throw Error(`Harem ürünü eksik: ${code}`);
    const buy = numeric(r.alis), sell = numeric(r.satis), close = numeric(r.kapanis);
    if (![buy,sell].every(n => Number.isFinite(n) && n > 0) || sell < buy) throw Error(`Geçersiz Harem fiyatı: ${code}`);
    return {key,label,buy,sell,currency,unit,sourceCode:code,updatedAt:sourceTime(r.tarih),
      trend:['up','down'].includes(r.dir?.satis_dir) ? r.dir.satis_dir : 'flat',
      change:close > 0 ? ((sell-close)/close*100).toFixed(2) : '0.00'};
  });
  return {source:'Harem Altın · Yeni tarihli',updatedAt:new Date(Math.min(...rates.map(r=>Date.parse(r.updatedAt)))).toISOString(),
    receivedAt:new Date().toISOString(),rates};
}
// Engine.IO v4 / Socket.IO default namespace, as used by Harem's public price page.
// A fresh snapshot is read each cycle. Invalid/partial snapshots never replace stored prices.
export async function fetchHaremPayload() {
  // Use the same short-lived connection token as Harem's public price page.
  const response = await fetch('https://www.haremaltin.com/sock_t.php', {
    cache:'no-store', signal:AbortSignal.timeout(Math.min(8000,TIMEOUT))
  });
  const url = new URL(SOCKET_URL);
  if (response.ok) {
    const {t} = await response.json();
    if (typeof t !== 'string' || !t.trim()) throw Error('Harem oturum bilgisi eksik');
    url.searchParams.set('t', t);
  } else if (response.status !== 404) {
    throw Error('Harem oturum yanıtı: HTTP ' + response.status);
  }
  return new Promise((resolve,reject) => {
    const socket = new WebSocket(url.href);
    let settled = false, lastError;
    const quotes = Object.create(null);
    const finish = (error,payload) => {
      if (settled) return;
      settled = true; clearTimeout(timer); socket.close();
      error ? reject(error) : resolve(payload);
    };
    const timer = setTimeout(()=>finish(lastError || Error('Harem bağlantı zaman aşımı')),TIMEOUT);
    socket.onmessage = ({data}) => {
      const packet = String(data);
      try {
        if (packet.startsWith('0')) socket.send('40');
        else if (packet === '2') socket.send('3');
        else if (packet.startsWith('44')) finish(Error('Harem bağlantıyı reddetti'));
        else if (packet.startsWith('42')) {
          const [event,payload] = JSON.parse(packet.slice(2));
          if (event === 'price_changed') {
            // Some events only contain the products that changed on this connection.
            for (const [,,code] of PRODUCTS) {
              const quote = payload?.data?.[code];
              if (quote) quotes[code] = quote;
            }
            try { finish(null,mapHaremPayload({data:quotes})); }
            catch (error) { lastError = error; }
          }
        }
      } catch (error) { finish(error); }
    };
    socket.onerror = () => finish(Error('Harem WebSocket bağlantısı kurulamadı'));
    socket.onclose = e => finish(lastError || Error('Harem bağlantısı kapandı: ' + e.code));
  });
}
async function publish(payload) {
  const response = await fetch(`${DATABASE.replace(/\/$/,'')}/${LIVE_PATH}`,{
    method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(TIMEOUT)});
  if (!response.ok) throw Error(`Firebase yazma hatası: ${response.status}`);
}
async function runOnce() {
  const payload = await fetchHaremPayload();
  if (process.argv.includes('--dry-run')) console.log(JSON.stringify(payload,null,2));
  else { await publish(payload); console.log(`${payload.rates.length} ürün yazıldı. Kaynak: ${payload.source}; fiyat zamanı: ${payload.updatedAt}`); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Keep the session and socket on the same address family on dual-stack hosts.
  setDefaultResultOrder('ipv4first');
  // Report only status codes, never the request URL containing the session token.
  subscribe('undici:request:headers', ({request,response}) => {
    if (String(request.origin).includes('hrmsocketonly.haremaltin.com') && response.statusCode !== 101)
      console.error('Harem WebSocket HTTP',response.statusCode);
  });
  subscribe('undici:request:error', ({request,error}) => {
    if (String(request.origin).includes('hrmsocketonly.haremaltin.com') && error.code)
      console.error('Harem ağ hatası',error.code);
  });
  if (typeof WebSocket !== 'function') throw Error('Harem bağlantısı için Node.js 22 veya üzeri gerekli.');
  if (process.argv.includes('--watch')) {
    let failures = 0;
    async function tick() {
      const started = Date.now();
      // Exit a stuck cycle so Railway's on_failure policy can restart the worker.
      const watchdog = setTimeout(() => {
        console.error('Fiyat döngüsü yanıt vermedi. Yeniden başlatılıyor.');
        process.exit(1);
      }, TIMEOUT * 2 + 10000);
      try {
        await runOnce();
        failures = 0;
      } catch (error) {
        failures++;
        console.error('Son fiyatlar korunuyor:', failures, error.message);
      } finally {
        clearTimeout(watchdog);
      }
      const delay = failures ? Math.min(INTERVAL, 5000 * failures) : Math.max(1000, INTERVAL - (Date.now() - started));
      setTimeout(tick, delay);
    }
    await tick();
  } else await runOnce();
}
