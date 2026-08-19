const STORAGE_KEY = 'finanzas.investments.v1';
const RATE_STORAGE_KEY = 'finanzas.rateSource.v1';
const MANUAL_RATE_KEY = 'finanzas.manualRate.v1';
const SHEET_URL_KEY = 'finanzas.sheetApiUrl.v1';
const SHEET_TOKEN_KEY = 'finanzas.sheetApiToken.v1';

// URL y clave del Web App de Apps Script (Code.gs) que conecta con la planilla de Google Sheets.
// Se completan desde el botón "☁️ Sheets" y quedan guardadas en este navegador.
let sheetApiUrl = localStorage.getItem(SHEET_URL_KEY) || '';
let sheetApiToken = localStorage.getItem(SHEET_TOKEN_KEY) || '';

const CRYPTO_COINGECKO_IDS = { BTC: 'bitcoin', ETH: 'ethereum', USDT: 'tether' };
const CAP_PERIODS_PER_YEAR = { diaria: 365, mensual: 12, trimestral: 4, anual: 1 };

const fmtARS = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 });
const fmtUSD = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const fmtEUR = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'EUR', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 2 });
const fmtPct = (n) => `${(n * 100).toFixed(2)}%`;

// Los campos numéricos del formulario usan formato argentino: punto = separador de miles,
// coma = separador decimal (igual que se muestran los valores en toda la app). Los inputs
// nativos type="number" no soportan esto (interpretan "17.407" como 17,407, no como 17 mil
// cuatrocientos siete), así que se usan inputs de texto con este parser/formateador propios.
function parseArgNumber(str) {
  if (str === null || str === undefined) return NaN;
  const trimmed = String(str).trim();
  if (!trimmed) return NaN;
  return parseFloat(trimmed.replace(/\./g, '').replace(',', '.'));
}

function formatArgInput(num, maxDecimals = 8) {
  if (num === null || num === undefined || Number.isNaN(num)) return '';
  return num.toLocaleString('es-AR', { maximumFractionDigits: maxDecimals });
}

let investments = loadInvestments();
let dollarRate = { compra: null, venta: null, promedio: null, actualizado: null }; // solo informativo, no se usa en ningún cálculo
let cryptoDollarRate = { compra: null, venta: null, promedio: null, actualizado: null }; // fijo para cripto
let oficialDollarRate = { compra: null, venta: null, promedio: null, actualizado: null }; // fijo para plazo fijo / cuentas en USD
let mepDollarRate = { compra: null, venta: null, promedio: null, actualizado: null }; // fijo para acciones/CEDEARs y fondos en USD
let euroBlueRate = { compra: null, venta: null, promedio: null }; // fijo para plazo fijo/cuentas en EUR
let cryptoPrices = {}; // { BTC: 65000, ETH: 3200, USDT: 1 } en USD
let stockPrices = {}; // { GGAL: 4500, AAPL: 32000, ... } en ARS (precios de BYMA)
let fciFundsCache = null; // array de fondos de api.argentinadatos.com, o null si no se cargó todavía
let fciFundsLoading = false;
let historial = []; // [{ fecha, totalARSeq, totalUSDeq }] fotos reales del patrimonio, guardadas en Sheets
let inflacionData = null; // { interanual, ultimaFecha } o null si no se pudo obtener
let charts = {};

function loadInvestments() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    console.error('Error leyendo localStorage', e);
    return [];
  }
}

function saveInvestments() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(investments));
  pushToSheet();
}

function uid() {
  return 'inv_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

// ---------- Sincronización con Google Sheets (opcional) ----------
// Si no se configuró una URL de Sheets, la app funciona igual que antes (solo localStorage).

function updateSheetStatusDisplay(status) {
  const el = document.getElementById('sheetStatus');
  if (!el) return;
  if (!sheetApiUrl) { el.textContent = 'Sheets: sin conectar'; return; }
  if (status === 'syncing') el.textContent = 'Sheets: sincronizando...';
  else if (status === 'ok') el.textContent = 'Sheets: conectado ✓';
  else if (status === 'error') el.textContent = 'Sheets: error de conexión';
  else if (status === 'unauthorized') el.textContent = 'Sheets: clave incorrecta';
  else el.textContent = 'Sheets: configurado';
}

function pushToSheet() {
  if (!sheetApiUrl) return;
  // De paso guarda una "foto" del patrimonio total de hoy, para el gráfico de evolución histórica.
  const totalARSeq = investments.reduce((sum, inv) => sum + nativeToARS(inv.amount, inv), 0);
  const totalUSDeq = investments.reduce((sum, inv) => sum + nativeToUSD(inv.amount, inv), 0);
  const snapshot = { fecha: new Date().toISOString().slice(0, 10), totalARSeq, totalUSDeq };
  fetch(sheetApiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // evita el preflight CORS que Apps Script no maneja bien
    body: JSON.stringify({ investments, snapshot, token: sheetApiToken }),
  })
    .then((res) => res.json())
    .then((data) => updateSheetStatusDisplay(data.error === 'unauthorized' ? 'unauthorized' : 'ok'))
    .catch((e) => {
      console.error('No se pudo sincronizar con Google Sheets', e);
      updateSheetStatusDisplay('error');
    });
}

async function pullFromSheet() {
  if (!sheetApiUrl) { updateSheetStatusDisplay(); return; }
  updateSheetStatusDisplay('syncing');
  try {
    const url = `${sheetApiUrl}${sheetApiUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(sheetApiToken)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('respuesta no OK');
    const data = await res.json();
    if (data.error === 'unauthorized') { updateSheetStatusDisplay('unauthorized'); return; }
    investments = (data.investments || []).map((i) => ({ ...i, id: i.id || uid() }));
    historial = data.historial || [];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(investments));
    updateSheetStatusDisplay('ok');
    if (investments.some((i) => i.type === 'fondo')) ensureFciFundsLoaded();
    renderAll();
  } catch (e) {
    console.error('No se pudo leer la planilla de Google Sheets', e);
    updateSheetStatusDisplay('error');
  }
}

function openSheetSettings() {
  const urlInput = prompt('Pegá la URL del Web App de Apps Script (ver Code.gs):', sheetApiUrl);
  if (urlInput === null) return;
  const tokenInput = prompt('Pegá la clave (API_TOKEN de Code.gs):', sheetApiToken);
  if (tokenInput === null) return;
  sheetApiUrl = urlInput.trim();
  sheetApiToken = tokenInput.trim();
  localStorage.setItem(SHEET_URL_KEY, sheetApiUrl);
  localStorage.setItem(SHEET_TOKEN_KEY, sheetApiToken);
  if (!sheetApiUrl) { updateSheetStatusDisplay(); return; }

  // Si ya hay inversiones cargadas acá, nunca las pisamos en silencio: por defecto se suben
  // a la planilla (lo más seguro), y solo se trae lo de la planilla si el usuario lo pide.
  if (investments.length > 0) {
    const upload = confirm(`Ya tenés ${investments.length} inversión(es) cargadas en este dispositivo.\n\nAceptar = subirlas a la planilla (recomendado).\nCancelar = en cambio traer lo que ya haya en la planilla (esto reemplaza lo que ves acá).`);
    if (upload) {
      pushToSheet();
      updateSheetStatusDisplay('ok');
    } else {
      pullFromSheet();
    }
  } else {
    pullFromSheet();
  }
}

// ---------- Clave de acceso a la página (protección básica para redes compartidas) ----------
// Se guarda solo el hash, nunca la clave en texto plano. No es seguridad fuerte (alguien con
// acceso a las herramientas de desarrollador podría saltarla), pero alcanza para que quien
// abra la página en la misma red Wi-Fi no vea tus datos sin la clave.

const APP_LOCK_KEY = 'finanzas.lockHash.v1';
const APP_UNLOCK_SESSION_KEY = 'finanzas.unlocked.v1';

// Hash simple sin dependencias: crypto.subtle exige "contexto seguro" (https o localhost),
// y esta página también se abre por Wi-Fi en http:// plano (IP de red), donde no está disponible.
function simpleHash(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

function checkLock() {
  const storedHash = localStorage.getItem(APP_LOCK_KEY);
  if (!storedHash) return;
  if (sessionStorage.getItem(APP_UNLOCK_SESSION_KEY) === storedHash) return;
  document.getElementById('lockScreen').hidden = false;
  document.getElementById('lockPasswordInput').focus();
}

document.getElementById('lockForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('lockPasswordInput').value;
  const hash = simpleHash(input);
  const storedHash = localStorage.getItem(APP_LOCK_KEY);
  if (hash === storedHash) {
    sessionStorage.setItem(APP_UNLOCK_SESSION_KEY, storedHash);
    document.getElementById('lockScreen').hidden = true;
    document.getElementById('lockError').textContent = '';
    document.getElementById('lockPasswordInput').value = '';
  } else {
    document.getElementById('lockError').textContent = 'Clave incorrecta';
  }
});

document.getElementById('btnLockSettings').addEventListener('click', () => {
  const hasLock = !!localStorage.getItem(APP_LOCK_KEY);
  if (hasLock) {
    if (!confirm('Ya hay una clave configurada. Aceptar para sacarla, Cancelar para cambiarla por otra.')) {
      const newPass = prompt('Ingresá la nueva clave:');
      if (!newPass) return;
      localStorage.setItem(APP_LOCK_KEY, simpleHash(newPass));
      sessionStorage.setItem(APP_UNLOCK_SESSION_KEY, simpleHash(newPass));
      alert('Clave actualizada.');
    } else {
      localStorage.removeItem(APP_LOCK_KEY);
      sessionStorage.removeItem(APP_UNLOCK_SESSION_KEY);
      alert('Se sacó la clave de acceso.');
    }
    return;
  }
  const pass = prompt('Elegí una clave para proteger el acceso a esta página:');
  if (!pass) return;
  localStorage.setItem(APP_LOCK_KEY, simpleHash(pass));
  sessionStorage.setItem(APP_UNLOCK_SESSION_KEY, simpleHash(pass));
  alert('Listo. La próxima vez que abras la página en un navegador nuevo (por ejemplo desde el celu), te va a pedir esta clave.');
});

// ---------- Colapsar/expandir la lista de inversiones ----------

const TABLE_COLLAPSED_KEY = 'finanzas.tableCollapsed.v1';

function setTableCollapsed(collapsed) {
  document.getElementById('investmentsCollapsible').classList.toggle('collapsed', collapsed);
  document.getElementById('btnToggleTable').classList.toggle('collapsed', collapsed);
  localStorage.setItem(TABLE_COLLAPSED_KEY, collapsed ? '1' : '0');
}

document.getElementById('btnToggleTable').addEventListener('click', () => {
  const collapsed = !document.getElementById('investmentsCollapsible').classList.contains('collapsed');
  setTableCollapsed(collapsed);
});

// ---------- Cotización del dólar (fiat) ----------

async function fetchDollarRate(source) {
  const display = document.getElementById('dollarValueDisplay');
  const updated = document.getElementById('dollarUpdated');

  if (source === 'manual') {
    const manualInput = document.getElementById('manualRate');
    const val = parseArgNumber(manualInput.value) || parseArgNumber(localStorage.getItem(MANUAL_RATE_KEY)) || 0;
    dollarRate = { compra: val, venta: val, promedio: val, actualizado: 'Manual' };
    renderDollar();
    renderAll();
    return;
  }

  display.textContent = 'Cargando...';
  try {
    const res = await fetch(`https://dolarapi.com/v1/dolares/${source}`);
    if (!res.ok) throw new Error('respuesta no OK');
    const data = await res.json();
    dollarRate = {
      compra: data.compra,
      venta: data.venta,
      promedio: (data.compra + data.venta) / 2,
      actualizado: data.fechaActualizacion ? new Date(data.fechaActualizacion).toLocaleString('es-AR') : 'Desconocido',
    };
  } catch (e) {
    console.error('No se pudo obtener la cotización', e);
    display.textContent = 'Error al obtener cotización';
    updated.textContent = 'Probá con "Manual" o reintentá con 🔄';
    return;
  }
  renderDollar();
  renderAll();
}

function renderDollar() {
  const display = document.getElementById('dollarValueDisplay');
  const updated = document.getElementById('dollarUpdated');
  if (!dollarRate.promedio) {
    display.textContent = 'Sin datos';
    return;
  }
  display.textContent = `$${dollarRate.compra?.toFixed(2) ?? '-'} / $${dollarRate.venta?.toFixed(2) ?? '-'}`;
  updated.textContent = `Actualizado: ${dollarRate.actualizado}`;
}

document.getElementById('rateSource').addEventListener('change', (e) => {
  const source = e.target.value;
  localStorage.setItem(RATE_STORAGE_KEY, source);
  const manualInput = document.getElementById('manualRate');
  manualInput.style.display = source === 'manual' ? 'inline-block' : 'none';
  fetchDollarRate(source);
});

document.getElementById('manualRate').addEventListener('input', (e) => {
  localStorage.setItem(MANUAL_RATE_KEY, e.target.value);
  if (document.getElementById('rateSource').value === 'manual') fetchDollarRate('manual');
});

document.getElementById('refreshRate').addEventListener('click', () => {
  fetchDollarRate(document.getElementById('rateSource').value);
  fetchFixedDollarRate('cripto', (r) => { cryptoDollarRate = r; }, 'cryptoDollarValueDisplay');
  fetchFixedDollarRate('oficial', (r) => { oficialDollarRate = r; }, 'oficialDollarValueDisplay');
  fetchFixedDollarRate('bolsa', (r) => { mepDollarRate = r; }, 'mepDollarValueDisplay');
  fetchEuroBlueRate();
  fetchInflacion();
  fetchCryptoPrices();
  fetchStockPrices();
  if (fciFundsCache) fetchFciFunds();
});

// ---------- Dólares fijos por tipo de inversión ----------
// Cada tipo de inversión usa siempre el mismo dólar, sin importar qué cotización esté
// elegida arriba (esa es solo de referencia): cripto -> dólar cripto, acciones/CEDEARs
// y fondos en USD -> MEP, plazo fijo/cuentas en USD -> oficial.

async function fetchFixedDollarRate(source, setter, displayElId) {
  const display = document.getElementById(displayElId);
  if (display) display.textContent = 'Cargando...';
  try {
    const res = await fetch(`https://dolarapi.com/v1/dolares/${source}`);
    if (!res.ok) throw new Error('respuesta no OK');
    const data = await res.json();
    const rate = {
      compra: data.compra,
      venta: data.venta,
      promedio: (data.compra + data.venta) / 2,
      actualizado: data.fechaActualizacion ? new Date(data.fechaActualizacion).toLocaleString('es-AR') : 'Desconocido',
    };
    setter(rate);
    renderFixedDollar(displayElId, rate);
  } catch (e) {
    console.error(`No se pudo obtener el dólar ${source}`, e);
    if (display) display.textContent = 'Error al obtener cotización';
    renderAll();
    return;
  }
  renderAll();
}

function renderFixedDollar(displayElId, rate) {
  const display = document.getElementById(displayElId);
  if (!display) return;
  if (!rate.promedio) {
    display.textContent = 'Sin datos';
    return;
  }
  display.textContent = `$${rate.compra?.toFixed(2) ?? '-'} / $${rate.venta?.toFixed(2) ?? '-'}`;
}

// ---------- Euro blue (fijo para plazo fijo/cuentas en EUR) ----------
// Fuente: widget público de Ámbito Financiero (mismo proveedor que dolarapi.com usa para el dólar).

async function fetchEuroBlueRate() {
  const display = document.getElementById('euroBlueValueDisplay');
  if (display) display.textContent = 'Cargando...';
  try {
    const res = await fetch('https://mercados.ambito.com/euro/informal/variacion');
    if (!res.ok) throw new Error('respuesta no OK');
    const data = await res.json();
    const compra = parseArgNumber(data.compra);
    const venta = parseArgNumber(data.venta);
    euroBlueRate = { compra, venta, promedio: (compra + venta) / 2 };
  } catch (e) {
    console.error('No se pudo obtener el euro blue', e);
    if (display) display.textContent = 'Error al obtener cotización';
    renderAll();
    return;
  }
  if (display) display.textContent = `€${euroBlueRate.compra.toFixed(2)} / €${euroBlueRate.venta.toFixed(2)}`;
  renderAll();
}

// ---------- Inflación (IPC INDEC, vía ArgentinaDatos) ----------
// Se usa para comparar el rendimiento nominal en pesos contra la inflación real de los últimos 12 meses.

async function fetchInflacion() {
  try {
    const res = await fetch('https://api.argentinadatos.com/v1/finanzas/indices/inflacion');
    if (!res.ok) throw new Error('respuesta no OK');
    const data = await res.json();
    const last12 = data.slice(-12);
    const interanual = (last12.reduce((acc, m) => acc * (1 + m.valor / 100), 1) - 1) * 100;
    inflacionData = { interanual, ultimaFecha: data[data.length - 1].fecha };
  } catch (e) {
    console.error('No se pudo obtener la inflación', e);
    inflacionData = null;
  }
  renderAll();
}

// ---------- Precios de mercado de las criptomonedas (en USD) ----------

async function fetchCryptoPrices() {
  const ids = Object.values(CRYPTO_COINGECKO_IDS).join(',');
  try {
    const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`);
    if (!res.ok) throw new Error('respuesta no OK');
    const data = await res.json();
    Object.entries(CRYPTO_COINGECKO_IDS).forEach(([symbol, geckoId]) => {
      if (data[geckoId]?.usd) cryptoPrices[symbol] = data[geckoId].usd;
    });
  } catch (e) {
    console.error('No se pudieron obtener los precios de criptomonedas', e);
  }
  renderAll();
}

function getCryptoPriceUSD(inv) {
  if (inv.manualPriceUSD) return inv.manualPriceUSD;
  return cryptoPrices[inv.assetSymbol] || 0;
}

// ---------- Precios de acciones y CEDEARs (BYMA, en vivo vía data912.com) ----------

async function fetchStockPrices() {
  try {
    const [stocks, cedears] = await Promise.all([
      fetch('https://data912.com/live/arg_stocks').then((r) => r.json()),
      fetch('https://data912.com/live/arg_cedears').then((r) => r.json()),
    ]);
    [...stocks, ...cedears].forEach((s) => {
      if (s.c) stockPrices[s.symbol] = s.c;
    });
  } catch (e) {
    console.error('No se pudieron obtener los precios de acciones/CEDEARs', e);
  }
  renderAll();
}

function getStockPriceARS(inv) {
  return stockPrices[inv.ticker] || inv.manualPriceARS || 0;
}

// ---------- Fondos comunes de inversión (FCI, en vivo vía api.argentinadatos.com) ----------
// El listado completo pesa varios MB, así que se carga recién cuando hace falta
// (al elegir el tipo "Fondo" en el formulario, o si ya hay fondos guardados).

async function fetchFciFunds() {
  fciFundsLoading = true;
  updateFondoHint();
  try {
    const res = await fetch('https://api.argentinadatos.com/v1/finanzas/fci/fondos');
    if (!res.ok) throw new Error('respuesta no OK');
    const data = await res.json();
    fciFundsCache = data.fondos;
  } catch (e) {
    console.error('No se pudo obtener el listado de fondos comunes de inversión', e);
    fciFundsCache = fciFundsCache || [];
  }
  fciFundsLoading = false;
  updateFondoDatalist(document.getElementById('fFondoNombre')?.value || '');
  updateFondoHint();
  renderAll();
}

function ensureFciFundsLoaded() {
  if (fciFundsCache === null && !fciFundsLoading) fetchFciFunds();
}

function mapFondoMoneda(moneda) {
  const m = (moneda || '').toLowerCase();
  return m.includes('dólar') || m.includes('dolar') ? 'USD' : 'ARS';
}

function getFciEntry(inv) {
  return fciFundsCache?.find((f) => f.nombre === inv.fondoNombre);
}

// La API de CAFCI/ArgentinaDatos informa el valor cuotaparte "por mil" (convención estándar
// de los FCI argentinos): hay que dividir por 1000 para obtener el valor real de cada cuotaparte.
// Algunos bancos/brokers muestran la "cantidad de cuotapartes" en otra escala (ej. en miles),
// así que si el usuario cargó un precio manual, ese tiene prioridad sobre el valor en vivo.
function getFciValorCuotaparte(inv) {
  if (inv.manualPriceUnit) return inv.manualPriceUnit;
  const entry = getFciEntry(inv);
  return entry ? entry.rendimientos.valorCuotaparte / 1000 : 0;
}

function updateFondoDatalist(query) {
  const datalist = document.getElementById('fondoSuggestions');
  if (!datalist) return;
  datalist.innerHTML = '';
  if (!fciFundsCache || !query || query.length < 2) return;
  const q = query.toLowerCase();
  fciFundsCache
    .filter((f) => f.nombre.toLowerCase().includes(q))
    .slice(0, 20)
    .forEach((f) => {
      const opt = document.createElement('option');
      opt.value = f.nombre;
      datalist.appendChild(opt);
    });
}

function updateFondoHint() {
  const hint = document.getElementById('fondoHint');
  if (!hint) return;
  if (fciFundsLoading) {
    hint.textContent = 'Buscando fondos disponibles (puede tardar unos segundos, el listado es grande)...';
    return;
  }
  const nombre = document.getElementById('fFondoNombre')?.value;
  const entry = fciFundsCache?.find((f) => f.nombre === nombre);
  if (!entry) {
    hint.textContent = fciFundsCache ? 'Elegí un fondo de la lista de sugerencias.' : '';
    return;
  }
  const moneda = mapFondoMoneda(entry.moneda);
  const valorUnitario = entry.rendimientos.valorCuotaparte / 1000;
  const valorFormateado = `${moneda === 'ARS' ? '$' : 'US$'} ${valorUnitario.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
  hint.textContent = `Valor cuotaparte: ${valorFormateado} · Rendimiento últimos 12 meses: ${entry.rendimientos.doceMeses?.toFixed(2) ?? '-'}% · Moneda: ${moneda}`;

  const manualPriceInput = document.getElementById('fFondoManualPrice');
  if (manualPriceInput) manualPriceInput.placeholder = `Valor en vivo: ${valorFormateado} (dejalo vacío para usarlo)`;
}

document.getElementById('fFondoNombre').addEventListener('input', (e) => {
  updateFondoDatalist(e.target.value);
  updateFondoHint();
  const entry = fciFundsCache?.find((f) => f.nombre === e.target.value);
  if (entry && typeof entry.rendimientos.doceMeses === 'number') {
    document.getElementById('fRate').value = formatArgInput(entry.rendimientos.doceMeses, 2);
  }
});

// ---------- Cálculo financiero ----------

// Convierte un monto expresado en la unidad nativa de la inversión (ARS, USD, cripto, acción o cuotaparte) a ARS.
// Cada tipo usa siempre su propio dólar fijo (nunca el selector "de referencia" de arriba).
function nativeToARS(amount, inv) {
  if (inv.type === 'crypto') {
    const priceUSD = getCryptoPriceUSD(inv);
    return amount * priceUSD * (cryptoDollarRate.promedio || 0);
  }
  if (inv.type === 'accion') {
    return amount * getStockPriceARS(inv);
  }
  if (inv.type === 'fondo') {
    const nativeValue = amount * getFciValorCuotaparte(inv);
    return inv.currency === 'USD' ? nativeValue * (mepDollarRate.promedio || 0) : nativeValue;
  }
  // plazo_fijo / flexible
  if (inv.currency === 'ARS') return amount;
  if (inv.currency === 'EUR') return amount * (euroBlueRate.promedio || 0);
  return amount * (oficialDollarRate.promedio || 0);
}

// Convierte un monto expresado en la unidad nativa de la inversión a USD.
// Misma regla: cada tipo usa siempre su propio dólar fijo.
function nativeToUSD(amount, inv) {
  if (inv.type === 'crypto') {
    return amount * getCryptoPriceUSD(inv);
  }
  if (inv.type === 'accion') {
    const arsValue = amount * getStockPriceARS(inv);
    return mepDollarRate.promedio ? arsValue / mepDollarRate.promedio : 0;
  }
  if (inv.type === 'fondo') {
    const nativeValue = amount * getFciValorCuotaparte(inv);
    if (inv.currency === 'USD') return nativeValue;
    return mepDollarRate.promedio ? nativeValue / mepDollarRate.promedio : 0;
  }
  // plazo_fijo / flexible
  if (inv.currency === 'USD') return amount;
  if (inv.currency === 'EUR') {
    const arsValue = amount * (euroBlueRate.promedio || 0);
    return oficialDollarRate.promedio ? arsValue / oficialDollarRate.promedio : 0;
  }
  return oficialDollarRate.promedio ? amount / oficialDollarRate.promedio : 0;
}

// Devuelve interés estimado diario/mensual/anual en la unidad nativa de la inversión
function computeInterest(inv) {
  if (inv.type === 'accion') return { daily: 0, monthly: 0, annual: 0 }; // las acciones no generan interés, solo ganancia/pérdida de mercado

  const capital = inv.amount;
  const tna = inv.rate / 100;
  const dailyRate = tna / 365;
  const daily = capital * dailyRate; // devengado de hoy, es el mismo se capitalice o no

  if (!inv.compound) {
    // Interés simple: no se reinvierte, crece de forma lineal
    return { daily, monthly: capital * dailyRate * 30, annual: capital * tna };
  }

  // Interés compuesto: la tasa de crecimiento diaria equivalente depende de cada cuánto se capitaliza.
  // Plazo fijo con reinversión: se capitaliza recién en cada vencimiento (cada termDays).
  // Remunerado/flexible: según la frecuencia elegida (diaria/mensual/trimestral/anual).
  // Cripto / fondos: se capitaliza todos los días (el caso más habitual para esos activos).
  let growthPerDay;
  if (inv.type === 'plazo_fijo' && inv.termDays > 0) {
    growthPerDay = Math.pow(1 + dailyRate * inv.termDays, 1 / inv.termDays);
  } else if (inv.type === 'flexible') {
    const periodsPerYear = CAP_PERIODS_PER_YEAR[inv.capFrequency] || CAP_PERIODS_PER_YEAR.anual;
    const growthPerPeriod = 1 + tna / periodsPerYear;
    growthPerDay = Math.pow(growthPerPeriod, periodsPerYear / 365);
  } else {
    growthPerDay = 1 + dailyRate;
  }

  return {
    daily,
    monthly: capital * (Math.pow(growthPerDay, 30) - 1),
    annual: capital * (Math.pow(growthPerDay, 365) - 1),
  };
}

function maturityDate(inv) {
  if (inv.type !== 'plazo_fijo' || !inv.startDate || !inv.termDays) return null;
  const d = new Date(inv.startDate + 'T00:00:00');
  d.setDate(d.getDate() + Number(inv.termDays));
  return d;
}

// ---------- Render tabla de inversiones ----------

const TYPE_LABEL = { plazo_fijo: 'Plazo fijo', flexible: 'Flexible', crypto: 'Cripto', accion: 'Acción/CEDEAR', fondo: 'Fondo (FCI)' };
const MARKET_TYPES = ['crypto', 'accion', 'fondo'];

function renderTable() {
  const tbody = document.getElementById('investmentsBody');
  const emptyState = document.getElementById('emptyState');
  tbody.innerHTML = '';

  const countEl = document.getElementById('toggleCount');
  if (countEl) countEl.textContent = investments.length ? `(${investments.length})` : '';

  if (investments.length === 0) {
    emptyState.style.display = 'block';
    return;
  }
  emptyState.style.display = 'none';

  investments.forEach((inv) => {
    const { daily, monthly, annual } = computeInterest(inv);
    const mat = maturityDate(inv);
    const isMarket = MARKET_TYPES.includes(inv.type);

    let currentValue = '-';
    if (isMarket) {
      const arsVal = nativeToARS(inv.amount, inv);
      const usdVal = nativeToUSD(inv.amount, inv);
      const primaryIsUSD = inv.type === 'crypto' || (inv.type === 'fondo' && inv.currency === 'USD');
      const primary = primaryIsUSD ? fmtUSD.format(usdVal) : fmtARS.format(arsVal);
      const secondary = primaryIsUSD ? fmtARS.format(arsVal) : fmtUSD.format(usdVal);
      currentValue = `${primary} <span class="sub-inline">≈ ${secondary}</span>`;
      const gainHtml = gainLossDisplay(inv);
      if (gainHtml) currentValue += gainHtml;
    }

    const capitalCell = formatByCurrency(inv.amount, inv) + (inv.type === 'fondo' ? `<span class="sub-inline">${escapeHtml(inv.fondoNombre)}</span>` : '');

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(inv.platform)}</td>
      <td>${TYPE_LABEL[inv.type] || inv.type}</td>
      <td><span class="pill ${inv.type === 'crypto' ? 'crypto' : inv.type === 'accion' ? 'accion' : inv.currency.toLowerCase()}">${inv.type === 'accion' ? inv.ticker : inv.currency}</span></td>
      <td>${capitalCell}</td>
      <td>${currentValue}</td>
      <td>${inv.type === 'accion' ? '-' : fmtPct(inv.rate / 100)}</td>
      <td>${inv.type === 'plazo_fijo' ? `${inv.termDays} días` : 'Diario'}</td>
      <td>${inv.startDate ?? '-'}</td>
      <td>${mat ? mat.toLocaleDateString('es-AR') : '-'}</td>
      <td>${formatByCurrency(daily, inv)}</td>
      <td>${formatByCurrency(monthly, inv)}</td>
      <td>${formatByCurrency(annual, inv)}</td>
      <td>
        <button class="btn-edit" data-edit="${inv.id}">Editar</button>
        <button class="btn-danger" data-del="${inv.id}">Borrar</button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openModal(btn.dataset.edit));
  });
  tbody.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (confirm('¿Borrar esta inversión?')) {
        investments = investments.filter((i) => i.id !== btn.dataset.del);
        saveInvestments();
        renderAll();
      }
    });
  });
}

function gainLossDisplay(inv) {
  if (inv.type !== 'accion' || !inv.purchasePriceARS) return '';
  const currentPrice = getStockPriceARS(inv);
  if (!currentPrice) return '';
  const gainPct = (currentPrice / inv.purchasePriceARS - 1) * 100;
  const gainARS = (currentPrice - inv.purchasePriceARS) * inv.amount;
  const cls = gainPct >= 0 ? 'gain-positive' : 'gain-negative';
  const sign = gainPct >= 0 ? '+' : '';
  return `<span class="sub-inline ${cls}">${sign}${gainPct.toFixed(2)}% (${sign}${fmtARS.format(gainARS)})</span>`;
}

function unitLabel(inv) {
  if (inv.type === 'crypto') return inv.currency;
  if (inv.type === 'accion') return inv.ticker;
  if (inv.type === 'fondo') return 'cuotap.';
  return null;
}

function formatByCurrency(amount, inv) {
  const unit = unitLabel(inv);
  if (unit) {
    const decimals = inv.type === 'crypto' ? (inv.currency === 'BTC' ? 8 : 6) : inv.type === 'fondo' ? 4 : 2;
    return `${amount.toFixed(decimals)} ${unit}`;
  }
  if (inv.currency === 'ARS') return fmtARS.format(amount);
  if (inv.currency === 'EUR') return fmtEUR.format(amount);
  return fmtUSD.format(amount);
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ---------- Resumen / totales ----------

function renderSummary() {
  const grid = document.getElementById('summaryGrid');

  let totalARSeq = 0;
  let totalUSDeq = 0;
  let dailyARSeq = 0;
  let monthlyARSeq = 0;
  let annualARSeq = 0;

  let dailyUSDeq = 0;
  let monthlyUSDeq = 0;
  let annualUSDeq = 0;

  investments.forEach((inv) => {
    const { daily, monthly, annual } = computeInterest(inv);
    totalARSeq += nativeToARS(inv.amount, inv);
    totalUSDeq += nativeToUSD(inv.amount, inv);
    dailyARSeq += nativeToARS(daily, inv);
    monthlyARSeq += nativeToARS(monthly, inv);
    annualARSeq += nativeToARS(annual, inv);
    dailyUSDeq += nativeToUSD(daily, inv);
    monthlyUSDeq += nativeToUSD(monthly, inv);
    annualUSDeq += nativeToUSD(annual, inv);
  });

  const cards = [
    { label: 'Capital total', value: fmtARS.format(totalARSeq), sub: fmtUSD.format(totalUSDeq) },
    { label: 'Interés estimado diario', value: fmtARS.format(dailyARSeq), sub: fmtUSD.format(dailyUSDeq) },
    { label: 'Interés estimado mensual', value: fmtARS.format(monthlyARSeq), sub: fmtUSD.format(monthlyUSDeq) },
    { label: 'Interés estimado anual', value: fmtARS.format(annualARSeq), sub: fmtUSD.format(annualUSDeq) },
  ];

  // Rendimiento real: compara el rendimiento nominal ponderado de tus pesos (plazo fijo,
  // remunerado, fondos en ARS) contra la inflación de los últimos 12 meses (IPC INDEC).
  let arsWeighted = 0;
  let arsBase = 0;
  investments.forEach((inv) => {
    if (inv.currency !== 'ARS' || inv.type === 'accion') return;
    const { annual } = computeInterest(inv);
    arsBase += inv.amount;
    arsWeighted += annual;
  });
  if (inflacionData && arsBase > 0) {
    const nominal = (arsWeighted / arsBase) * 100;
    const real = ((1 + nominal / 100) / (1 + inflacionData.interanual / 100) - 1) * 100;
    const cls = real >= 0 ? 'gain-positive' : 'gain-negative';
    const sign = real >= 0 ? '+' : '';
    cards.push({
      label: 'Rendimiento real (ARS) vs. inflación',
      value: `<span class="${cls}">${sign}${real.toFixed(1)}%</span>`,
      subRaw: `Rendimiento esperado: ${nominal.toFixed(1)}% · Inflación 12m: ${inflacionData.interanual.toFixed(1)}% (a ${inflacionData.ultimaFecha})`,
    });
  }

  grid.innerHTML = cards.map((c) => `
    <div class="stat-card">
      <div class="label">${c.label}</div>
      <div class="value">${c.value}</div>
      ${c.sub ? `<div class="sub">≈ ${c.sub}</div>` : ''}
      ${c.subRaw ? `<div class="sub">${c.subRaw}</div>` : ''}
    </div>
  `).join('');
}

// ---------- Resumen por plataforma ----------

function renderPlatformSummary() {
  const tbody = document.getElementById('platformSummaryBody');
  const groups = {};

  investments.forEach((inv) => {
    if (!groups[inv.platform]) {
      groups[inv.platform] = { ars: 0, usd: 0, eur: 0, otros: {}, totalARSeq: 0, dailyARSeq: 0, monthlyARSeq: 0, annualARSeq: 0, weightedRateNum: 0 };
    }
    const g = groups[inv.platform];
    const { daily, monthly, annual } = computeInterest(inv);
    const arsEq = nativeToARS(inv.amount, inv);
    if (inv.type === 'crypto') {
      g.otros[inv.currency] = (g.otros[inv.currency] || 0) + inv.amount;
    } else if (inv.type === 'accion') {
      g.otros[inv.ticker] = (g.otros[inv.ticker] || 0) + inv.amount;
    } else if (inv.type === 'fondo') {
      g.otros[inv.fondoNombre] = (g.otros[inv.fondoNombre] || 0) + inv.amount;
    } else if (inv.currency === 'ARS') {
      g.ars += inv.amount;
    } else if (inv.currency === 'EUR') {
      g.eur += inv.amount;
    } else {
      g.usd += inv.amount;
    }
    g.totalARSeq += arsEq;
    g.dailyARSeq += nativeToARS(daily, inv);
    g.monthlyARSeq += nativeToARS(monthly, inv);
    g.annualARSeq += nativeToARS(annual, inv);
    g.weightedRateNum += arsEq * (inv.rate / 100);
  });

  tbody.innerHTML = Object.entries(groups).map(([platform, g]) => {
    const weightedRate = g.totalARSeq ? g.weightedRateNum / g.totalARSeq : 0;
    const otrosText = Object.entries(g.otros).map(([label, qty]) => `${qty.toLocaleString('es-AR', { maximumFractionDigits: label === 'BTC' ? 8 : 4 })} ${label}`).join(', ') || '-';
    return `
      <tr>
        <td>${escapeHtml(platform)}</td>
        <td>${fmtARS.format(g.ars)}</td>
        <td>${fmtUSD.format(g.usd)}</td>
        <td>${fmtEUR.format(g.eur)}</td>
        <td>${otrosText}</td>
        <td>${fmtARS.format(g.totalARSeq)}</td>
        <td>${fmtPct(weightedRate)}</td>
        <td>${fmtARS.format(g.dailyARSeq)}</td>
        <td>${fmtARS.format(g.monthlyARSeq)}</td>
        <td>${fmtARS.format(g.annualARSeq)}</td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="10" style="color:var(--text-dim);text-align:center;">Sin datos todavía</td></tr>';
}

// ---------- Gráficos ----------

function termBucket(inv) {
  if (inv.type === 'accion') return 'Acciones / CEDEARs';
  if (inv.type === 'fondo') return 'Fondos (FCI)';
  if (inv.type === 'crypto') return 'Cripto (sin plazo)';
  if (inv.type === 'flexible') return 'Diario / Flexible';
  const d = Number(inv.termDays) || 0;
  if (d <= 30) return 'Hasta 30 días';
  if (d <= 60) return '31-60 días';
  if (d <= 90) return '61-90 días';
  if (d <= 180) return '91-180 días';
  return 'Más de 180 días';
}

const PALETTE = ['#5b8cff', '#34d399', '#fbbf24', '#f87171', '#a78bfa', '#38bdf8', '#fb923c', '#f472b6'];

function destroyChart(key) {
  if (charts[key]) { charts[key].destroy(); delete charts[key]; }
}

function renderCharts() {
  const byPlatform = {};
  const byTerm = {};
  const interestByPlatform = {};

  investments.forEach((inv) => {
    const arsEq = nativeToARS(inv.amount, inv);
    byPlatform[inv.platform] = (byPlatform[inv.platform] || 0) + arsEq;

    const bucket = termBucket(inv);
    byTerm[bucket] = (byTerm[bucket] || 0) + arsEq;

    const { monthly } = computeInterest(inv);
    interestByPlatform[inv.platform] = (interestByPlatform[inv.platform] || 0) + nativeToARS(monthly, inv);
  });

  destroyChart('platform');
  charts.platform = new Chart(document.getElementById('chartPlatform'), {
    type: 'doughnut',
    data: {
      labels: Object.keys(byPlatform),
      datasets: [{ data: Object.values(byPlatform), backgroundColor: PALETTE }],
    },
    options: { plugins: { legend: { position: 'bottom', labels: { color: '#e8ecf5' } } } },
  });

  const byCurrency = {};
  investments.forEach((inv) => {
    const label = inv.type === 'crypto' ? 'Cripto' : inv.currency;
    byCurrency[label] = (byCurrency[label] || 0) + nativeToARS(inv.amount, inv);
  });
  destroyChart('currency');
  charts.currency = new Chart(document.getElementById('chartCurrency'), {
    type: 'doughnut',
    data: {
      labels: Object.keys(byCurrency),
      datasets: [{ data: Object.values(byCurrency), backgroundColor: PALETTE }],
    },
    options: { plugins: { legend: { position: 'bottom', labels: { color: '#e8ecf5' } } } },
  });

  destroyChart('term');
  const termOrder = ['Diario / Flexible', 'Cripto (sin plazo)', 'Acciones / CEDEARs', 'Fondos (FCI)', 'Hasta 30 días', '31-60 días', '61-90 días', '91-180 días', 'Más de 180 días'];
  const termLabels = termOrder.filter((t) => byTerm[t] !== undefined);
  charts.term = new Chart(document.getElementById('chartTerm'), {
    type: 'bar',
    data: {
      labels: termLabels,
      datasets: [{ label: 'Capital (ARS eq.)', data: termLabels.map((t) => byTerm[t]), backgroundColor: '#5b8cff' }],
    },
    options: {
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
        y: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
      },
    },
  });

  destroyChart('interestPlatform');
  charts.interestPlatform = new Chart(document.getElementById('chartInterestPlatform'), {
    type: 'bar',
    data: {
      labels: Object.keys(interestByPlatform),
      datasets: [{ label: 'Interés mensual (ARS eq.)', data: Object.values(interestByPlatform), backgroundColor: '#34d399' }],
    },
    options: {
      indexAxis: 'y',
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
        y: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
      },
    },
  });

  // Proyección 12 meses: capital total + interés compuesto mes a mes (usando tasa mensual estimada de cada inversión)
  destroyChart('projection');
  const months = Array.from({ length: 13 }, (_, i) => i);
  let baseARSeq = 0;
  investments.forEach((inv) => { baseARSeq += nativeToARS(inv.amount, inv); });
  const monthlyTotalRate = (() => {
    let weighted = 0;
    let base = 0;
    investments.forEach((inv) => {
      const arsEq = nativeToARS(inv.amount, inv);
      const { monthly } = computeInterest(inv);
      const monthlyARSeq = nativeToARS(monthly, inv);
      weighted += monthlyARSeq;
      base += arsEq;
    });
    return base ? weighted / base : 0;
  })();
  const projectionData = months.map((m) => baseARSeq * Math.pow(1 + monthlyTotalRate, m));

  charts.projection = new Chart(document.getElementById('chartProjection'), {
    type: 'line',
    data: {
      labels: months.map((m) => `Mes ${m}`),
      datasets: [{
        label: 'Capital proyectado (ARS eq., interés reinvertido)',
        data: projectionData,
        borderColor: '#5b8cff',
        backgroundColor: 'rgba(91,140,255,0.15)',
        fill: true,
        tension: 0.3,
      }],
    },
    options: {
      plugins: { legend: { labels: { color: '#e8ecf5' } } },
      scales: {
        x: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
        y: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
      },
    },
  });

  // Evolución real (no proyectada): usa las fotos guardadas en la planilla, una por día.
  destroyChart('historial');
  const historialEl = document.getElementById('historialEmptyState');
  if (historial.length < 2) {
    if (historialEl) historialEl.style.display = 'block';
  } else {
    if (historialEl) historialEl.style.display = 'none';
    const sorted = [...historial].sort((a, b) => a.fecha.localeCompare(b.fecha));
    charts.historial = new Chart(document.getElementById('chartHistorial'), {
      type: 'line',
      data: {
        labels: sorted.map((h) => h.fecha),
        datasets: [{
          label: 'Capital total real (ARS eq.)',
          data: sorted.map((h) => h.totalARSeq),
          borderColor: '#34d399',
          backgroundColor: 'rgba(52,211,153,0.15)',
          fill: true,
          tension: 0.3,
        }],
      },
      options: {
        plugins: { legend: { labels: { color: '#e8ecf5' } } },
        scales: {
          x: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
          y: { ticks: { color: '#9aa4bf' }, grid: { color: '#2a3350' } },
        },
      },
    });
  }
}

function renderAll() {
  renderSummary();
  renderTable();
  renderPlatformSummary();
  renderCharts();
}

// ---------- Modal (alta / edición) ----------

const modalOverlay = document.getElementById('modalOverlay');
const form = document.getElementById('investmentForm');

function applyTypeVisibility(type) {
  const isCrypto = type === 'crypto';
  const isPlazoFijo = type === 'plazo_fijo';
  const isAccion = type === 'accion';
  const isFondo = type === 'fondo';
  const isFlexible = type === 'flexible';

  document.getElementById('currencyField').style.display = isCrypto || isAccion || isFondo ? 'none' : 'flex';
  document.getElementById('cryptoAssetField').style.display = isCrypto ? 'flex' : 'none';
  document.getElementById('cryptoSymbolRow').style.display = isCrypto && document.getElementById('fCryptoAsset').value === 'OTHER' ? 'flex' : 'none';
  document.getElementById('cryptoPriceRow').style.display = isCrypto ? 'flex' : 'none';
  document.getElementById('accionAssetField').style.display = isAccion ? 'flex' : 'none';
  document.getElementById('accionPriceRow').style.display = isAccion ? 'flex' : 'none';
  document.getElementById('fondoSearchRow').style.display = isFondo ? 'flex' : 'none';
  document.getElementById('fondoPriceRow').style.display = isFondo ? 'flex' : 'none';
  document.getElementById('rateField').style.display = isAccion ? 'none' : 'flex';
  document.getElementById('fRate').required = !isAccion;
  document.getElementById('termDaysField').style.display = isPlazoFijo ? 'flex' : 'none';
  document.getElementById('compoundRow').style.display = isAccion ? 'none' : 'flex';
  document.getElementById('capFrequencyRow').style.display = isFlexible ? 'flex' : 'none';

  document.getElementById('fAmountLabel').textContent = isCrypto ? 'Cantidad (unidades del activo)'
    : isAccion ? 'Cantidad (acciones/CEDEARs)'
    : isFondo ? 'Cantidad de cuotapartes'
    : 'Capital invertido';
  document.getElementById('fRateLabel').textContent = isCrypto
    ? 'APY estimado (%) — dejalo en 0 si es solo tenencia sin interés'
    : isFondo
    ? 'Rendimiento anual estimado (%) — sugerido: últimos 12 meses del fondo'
    : 'TNA (tasa nominal anual %)';
  document.getElementById('fStartDateLabel').textContent = isCrypto || isAccion || isFondo ? 'Fecha de compra' : 'Fecha de inicio';
  document.getElementById('fCompoundLabel').lastChild.textContent = isPlazoFijo
    ? ' Reinvertir automáticamente al vencimiento (interés compuesto)'
    : isFlexible
    ? ' Capitalizar automáticamente (interés compuesto)'
    : ' Capitalización diaria automática (interés compuesto)';

  if (isCrypto) {
    const manualPriceInput = document.getElementById('fCryptoManualPrice');
    const asset = document.getElementById('fCryptoAsset').value;
    if (asset === 'OTHER') {
      manualPriceInput.placeholder = 'Requerido: no hay precio en vivo para activos personalizados';
      document.getElementById('fCryptoManualPriceLabel').textContent = 'Precio en USD (obligatorio para "Otro")';
    } else {
      const live = cryptoPrices[asset];
      manualPriceInput.placeholder = live ? `Precio en vivo: ${fmtUSD.format(live)} (dejalo vacío para usarlo)` : 'Precio en vivo no disponible, ingresalo manualmente';
      document.getElementById('fCryptoManualPriceLabel').textContent = 'Precio manual en USD (opcional, dejalo vacío para usar el precio de mercado en vivo)';
    }
  }

  if (isFondo) {
    ensureFciFundsLoaded();
    updateFondoHint();
  }
}

document.getElementById('fType').addEventListener('change', (e) => applyTypeVisibility(e.target.value));
document.getElementById('fCryptoAsset').addEventListener('change', () => applyTypeVisibility('crypto'));

document.getElementById('btnAdd').addEventListener('click', () => openModal());
document.getElementById('btnCancel').addEventListener('click', closeModal);
modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });

function openModal(editId) {
  form.reset();
  document.getElementById('editId').value = '';
  document.getElementById('modalTitle').textContent = 'Agregar inversión';
  document.getElementById('fType').value = 'plazo_fijo';
  applyTypeVisibility('plazo_fijo');

  if (editId) {
    const inv = investments.find((i) => i.id === editId);
    if (inv) {
      document.getElementById('editId').value = inv.id;
      document.getElementById('fPlatform').value = inv.platform;
      document.getElementById('fType').value = inv.type;
      document.getElementById('fAmount').value = formatArgInput(inv.amount);
      document.getElementById('fRate').value = formatArgInput(inv.rate, 4);
      document.getElementById('fTermDays').value = formatArgInput(inv.termDays || 30, 0);
      document.getElementById('fStartDate').value = inv.startDate;
      document.getElementById('fCompound').checked = !!inv.compound;
      document.getElementById('fCapFrequency').value = inv.capFrequency || 'anual';
      if (inv.type === 'crypto') {
        document.getElementById('fCryptoAsset').value = CRYPTO_COINGECKO_IDS[inv.currency] ? inv.currency : 'OTHER';
        if (!CRYPTO_COINGECKO_IDS[inv.currency]) document.getElementById('fCryptoSymbol').value = inv.currency;
        document.getElementById('fCryptoManualPrice').value = inv.manualPriceUSD ? formatArgInput(inv.manualPriceUSD, 8) : '';
      } else if (inv.type === 'accion') {
        document.getElementById('fTicker').value = inv.ticker;
        document.getElementById('fAccionPurchasePrice').value = inv.purchasePriceARS ? formatArgInput(inv.purchasePriceARS, 2) : '';
        document.getElementById('fAccionManualPrice').value = inv.manualPriceARS ? formatArgInput(inv.manualPriceARS, 2) : '';
      } else if (inv.type === 'fondo') {
        document.getElementById('fFondoNombre').value = inv.fondoNombre;
        document.getElementById('fFondoManualPrice').value = inv.manualPriceUnit ? formatArgInput(inv.manualPriceUnit, 6) : '';
        ensureFciFundsLoaded();
      } else {
        document.getElementById('fCurrency').value = inv.currency;
      }
      applyTypeVisibility(inv.type);
      document.getElementById('modalTitle').textContent = 'Editar inversión';
    }
  } else {
    document.getElementById('fStartDate').value = new Date().toISOString().slice(0, 10);
    // La mayoría de las inversiones (cuentas remuneradas, fondos, cripto) capitalizan a diario.
    document.getElementById('fCompound').checked = true;
  }
  modalOverlay.classList.add('open');
}

function closeModal() {
  modalOverlay.classList.remove('open');
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const id = document.getElementById('editId').value || uid();
  const type = document.getElementById('fType').value;

  const amount = parseArgNumber(document.getElementById('fAmount').value);
  if (Number.isNaN(amount)) { alert('La cantidad/capital ingresado no es un número válido. Usá punto para miles y coma para decimales (ej: 17.407,50).'); return; }
  const rateRaw = document.getElementById('fRate').value;
  const rate = parseArgNumber(rateRaw);
  if (type !== 'accion' && Number.isNaN(rate)) { alert('La tasa ingresada no es un número válido. Usá punto para miles y coma para decimales (ej: 34,80).'); return; }

  let inv;
  if (type === 'crypto') {
    const assetSelect = document.getElementById('fCryptoAsset').value;
    const symbol = assetSelect === 'OTHER' ? document.getElementById('fCryptoSymbol').value.trim().toUpperCase() : assetSelect;
    if (!symbol) { alert('Ingresá el símbolo del activo cripto.'); return; }
    const manualPriceUSD = parseArgNumber(document.getElementById('fCryptoManualPrice').value) || 0;
    if (assetSelect === 'OTHER' && !manualPriceUSD) { alert('Para un activo personalizado necesitás ingresar un precio en USD.'); return; }
    inv = {
      id,
      platform: document.getElementById('fPlatform').value.trim(),
      type: 'crypto',
      currency: symbol,
      assetSymbol: symbol,
      amount,
      rate: rate || 0,
      termDays: 0,
      startDate: document.getElementById('fStartDate').value,
      compound: document.getElementById('fCompound').checked,
      manualPriceUSD,
    };
  } else if (type === 'accion') {
    const ticker = document.getElementById('fTicker').value.trim().toUpperCase();
    if (!ticker) { alert('Ingresá el ticker de la acción o CEDEAR.'); return; }
    inv = {
      id,
      platform: document.getElementById('fPlatform').value.trim(),
      type: 'accion',
      currency: 'ARS',
      ticker,
      amount,
      rate: 0,
      termDays: 0,
      startDate: document.getElementById('fStartDate').value,
      compound: false,
      purchasePriceARS: parseArgNumber(document.getElementById('fAccionPurchasePrice').value) || 0,
      manualPriceARS: parseArgNumber(document.getElementById('fAccionManualPrice').value) || 0,
    };
  } else if (type === 'fondo') {
    const fondoNombre = document.getElementById('fFondoNombre').value.trim();
    const entry = fciFundsCache?.find((f) => f.nombre === fondoNombre);
    if (!entry) { alert('Elegí un fondo válido de la lista de sugerencias (esperá a que termine de cargar el listado).'); return; }
    inv = {
      id,
      platform: document.getElementById('fPlatform').value.trim(),
      type: 'fondo',
      currency: mapFondoMoneda(entry.moneda),
      fondoNombre,
      amount,
      rate: rate || 0,
      termDays: 0,
      startDate: document.getElementById('fStartDate').value,
      compound: document.getElementById('fCompound').checked,
      manualPriceUnit: parseArgNumber(document.getElementById('fFondoManualPrice').value) || 0,
    };
  } else {
    const termDays = Math.round(parseArgNumber(document.getElementById('fTermDays').value)) || 30;
    inv = {
      id,
      platform: document.getElementById('fPlatform').value.trim(),
      type,
      currency: document.getElementById('fCurrency').value,
      amount,
      rate,
      termDays,
      startDate: document.getElementById('fStartDate').value,
      compound: document.getElementById('fCompound').checked,
      capFrequency: document.getElementById('fCapFrequency').value,
    };
  }

  const existingIndex = investments.findIndex((i) => i.id === id);
  if (existingIndex >= 0) investments[existingIndex] = inv;
  else investments.push(inv);

  saveInvestments();
  closeModal();
  renderAll();
});

// ---------- Exportar / Importar JSON ----------

document.getElementById('btnExport').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(investments, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `finanzas-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById('btnImport').addEventListener('click', () => {
  document.getElementById('fileImport').click();
});

document.getElementById('btnSheetSettings').addEventListener('click', openSheetSettings);

document.getElementById('fileImport').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!Array.isArray(parsed)) throw new Error('El archivo no contiene una lista de inversiones');
      const merge = confirm(`Se encontraron ${parsed.length} inversiones en el archivo.\nAceptar = combinar con las actuales.\nCancelar = reemplazar todo.`);
      investments = merge ? [...investments, ...parsed.map((i) => ({ ...i, id: i.id || uid() }))] : parsed.map((i) => ({ ...i, id: i.id || uid() }));
      saveInvestments();
      if (investments.some((i) => i.type === 'fondo')) ensureFciFundsLoaded();
      renderAll();
    } catch (err) {
      alert('No se pudo leer el archivo: ' + err.message);
    }
  };
  reader.readAsText(file);
  e.target.value = '';
});

// ---------- Init ----------

(function init() {
  checkLock();
  setTableCollapsed(localStorage.getItem(TABLE_COLLAPSED_KEY) === '1');
  const savedSource = localStorage.getItem(RATE_STORAGE_KEY) || 'blue';
  document.getElementById('rateSource').value = savedSource;
  if (savedSource === 'manual') {
    document.getElementById('manualRate').style.display = 'inline-block';
    document.getElementById('manualRate').value = localStorage.getItem(MANUAL_RATE_KEY) || '';
  }
  fetchDollarRate(savedSource);
  fetchFixedDollarRate('cripto', (r) => { cryptoDollarRate = r; }, 'cryptoDollarValueDisplay');
  fetchFixedDollarRate('oficial', (r) => { oficialDollarRate = r; }, 'oficialDollarValueDisplay');
  fetchFixedDollarRate('bolsa', (r) => { mepDollarRate = r; }, 'mepDollarValueDisplay');
  fetchEuroBlueRate();
  fetchInflacion();
  fetchCryptoPrices();
  fetchStockPrices();
  if (investments.some((i) => i.type === 'fondo')) ensureFciFundsLoaded();
  renderAll();
  updateSheetStatusDisplay();
  if (sheetApiUrl) pullFromSheet();
})();
