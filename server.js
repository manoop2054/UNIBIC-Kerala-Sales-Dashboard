const express = require('express');
const https = require('https');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { performance } = require('perf_hooks');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const { getAccessControlPool, initializeAccessControlDatabase, getAccessControlDatabaseStatus } = require('./employee-access-control/postgres-db');
const { mountAccessControlRoutes } = require('./employee-access-control/access-control-routes');
const { mountControlStatementRoutes } = require('./control-statement-routes');
const { createDashboardSessionGuard, sendScopedJsonCache } = require('./employee-access-control/dashboard-data-security');
const sharedCache = require('./shared-cache/read-from-neon');
const sharedCacheControl = require('./shared-cache/manual-control');
const { installOpsLogging } = require('./shared-cache/ops-logger');

const app = express();
const opsLogger = installOpsLogging({ service: 'KERALA-SALES-DASHBOARD', app });
// Render terminates HTTPS at its trusted proxy; use one proxy hop for req.ip rate limiting.
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
const PORT = process.env.PORT || 10000;

async function isSharedCacheEnabled() {
  try {
    // The loader needs only the ON/OFF flag. Keep the full cache diagnostics
    // out of the GSV/SOH hot path so a cold Neon diagnostics query cannot stall it.
    return await sharedCacheControl.getEnabled();
  } catch (error) {
    console.warn('Kerala shared cache control status unavailable; using GitHub loader:', error.message);
    return false;
  }
}

const DASHBOARD = path.join(__dirname, 'UNIBIC_Kerala_Sales_Command_Center_FINAL_PATCHED.html');
const CACHE_DIR = path.join(os.tmpdir(), 'unibic-sales-cache');
const GSV_SHEET = process.env.GSV_SHEET_NAME || 'ACX_Sales_Register';
const SOH_SHEET = process.env.SOH_SHEET_NAME || 'LIVE STOCK REPORT';
let githubReleaseMetadataCache = { expiresAt: 0, release: null };
function githubReleaseMetadata() {
  if (githubReleaseMetadataCache.expiresAt > Date.now() && githubReleaseMetadataCache.release) return Promise.resolve(githubReleaseMetadataCache.release);
  return new Promise((resolve, reject) => {
    const request = https.get("https://api.github.com/repos/manoop2054/UNIBIC-Kerala-Sales-Dashboard/releases/latest", {
      headers: { "User-Agent": "UNIBIC-Dashboard-Data-Metadata", "Accept": "application/vnd.github+json" }
    }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => {
        try {
          if (response.statusCode !== 200) throw new Error("GitHub latest release API HTTP " + response.statusCode);
          const release = JSON.parse(body);
          if (!Array.isArray(release.assets)) throw new Error("Latest GitHub release has no assets");
          githubReleaseMetadataCache = { expiresAt: Date.now() + 60 * 1000, release };
          resolve(release);
        } catch (error) { reject(error); }
      });
    });
    request.setTimeout(8000, () => request.destroy(new Error("GitHub metadata timeout")));
    request.on("error", reject);
  });
}
async function githubReleaseAssetUrl(name) {
  try {
    const release = await githubReleaseMetadata();
    const asset = release.assets.find(item => item.name === name);
    if (!asset || !asset.browser_download_url) throw new Error("Latest GitHub release " + release.tag_name + " is missing asset " + name);
    return asset.browser_download_url;
  } catch (error) {
    // The repository is public; download the same latest-release asset directly
    // when GitHub's rate-limited release-metadata API is unavailable.
    console.warn('GitHub release metadata unavailable; using public latest-release asset URL:', error.message);
    return 'https://github.com/manoop2054/UNIBIC-Kerala-Sales-Dashboard/releases/latest/download/' + encodeURIComponent(name);
  }
}
async function githubReleaseAssetTimes() {
  try {
    const release = await githubReleaseMetadata();
    const byName = Object.fromEntries(release.assets.map(asset => [asset.name, asset.created_at]));
    const fmt = value => value ? new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: true
    }).format(new Date(value)) + " IST" : "Unavailable";
    return "GitHub Release: " + release.tag_name + " | GitHub Last Upload | GSV: " +
      fmt(byName["KL.LIVE.GSV.LINK-MANOOB.xlsx"]) + " | LIVE SOH: " + fmt(byName["LIVE.STOCK.xlsb"]);
  } catch (error) {
    return "GitHub release metadata unavailable: " + error.message;
  }
}


// UPDATED: Added all Excel header variations (QuantityinCBD, Discounts, AssesableValue, LocationCode etc.)
const GSV_FIELDS = new Set([
  'PostingDate','Posting Date','Date','Invoice Date','Transaction_Type','Transaction Type','TransactionType','Document_Type','Document Type','GSV IN LAKH','GSV','GSV Amount',
  'AmountToCustomer','Amount To Customer','Amount','QuantityinCBO','QuantityinCBD','Quantity in CBO','CBB','CBO','QuantityinBox',
  'QuantityinPcs','Quantity in Pcs','Qty PCS','Quantity','INDV_discount','INDV Discount','Discount',
  'INDV Amount','Return_Invoices','Return Invoice','Return Invoices','DBR_Code','DBR Code',
  'Sell_to_Customer_No','Sell-to Customer No.','Sell_to_Customer_No.','Customer_Account','Customer Account','Customer_No','Customer No','CustomerNo','Billed_to_Code','Bill-to Customer No.','DBR / Customer Code','DBR_Name','DBR Name',
  'Sell_to_Customer_Name','Customer_Name','Customer','Billed_to_Name','Ship_to_Name',
  'ItemId','Item ID','Item Code','ItemCode','ItemAttribute.SKUGroup','SKU Group','SKUGroup','SKU GROUP','SKU_Group','SKU Group Name','SKUGroupName','Product Group','Item Group','CJ','Description','Item Description','Invoice_No',
  'Invoice No','Invoice','Order_No','Order No','Order','NKAM_ABM','ABM','ABM Name','NKAM / ABM',
  'AnchorName','Anchor','Brand','BrandName','REGION','Region','region','Region Name','REGION NAME','Region_Name','REGION_NAME','AreaCode','Area Code','Area','Area Name','AREA NAME','Area_Name','AREA_NAME','Ship_to_Code',
  'Ship to Code','ShipCode','Customer_Posting_Group','Customer Posting Group','ExternalDocNo',
  'External Doc No','External Document No','MRP_Price','MRP Price','MRP','GST_Base_Amount',
  'GST Base Amount','GST_Base','DBR / Customer Code','Customer / DBR Name','Available Shelf Life %',
  'Unit_Price','UNIT PRICE','Unit Price','UNIT_PRICE','UnitPrice',
  'Line_Discount_Percent','Line Discount Percent','LineDiscountPercent','Scheme_Discount',
  'Scheme Discount','Scheme_Discount_Percent','Scheme Discount Percent','Discount_Percent','Discount Percent',
  'AssesableValue','AssessableValue','Assesable Value','LocationCode','Location Code','Location','Location_Code',
  'AnchorZoneName','Anchor Zone Name','ANCHOR ZONENAME','Anchor Zone','AnchorZone'
]);

const inFlight = new Map();
const gsvStatus = { stage: 'idle', rows: 0, startedAt: null, updatedAt: null, error: null };
app.get('/', (req, res) => res.sendFile(DASHBOARD));
app.get('/closing-stock-entry', (req, res) => res.sendFile(path.join(__dirname, 'closing-stock-entry.html')));

// Secure server-side proxy: the Apps Script token is never sent to the browser.
app.post('/api/closing-stock/submit', async (req, res) => {
  try {
    const token = process.env.CLOSING_STOCK_API_TOKEN;
    const webAppUrl = 'https://script.google.com/macros/s/AKfycbyFCrIU-ar8VMvmO1gQTLfO0ascFQi76c2B3LnWaiNJTCkCvxaEMvTZK9hx23sNt5Ov/exec';
    if (!token) return res.status(503).json({ success: false, message: 'Closing Stock API is not configured on the server.' });

    const body = req.body || {};
    const { submissionId, dbr, employeeName, employeeCode, items } = body;
    if (!submissionId || !dbr || !employeeName || !employeeCode || !Array.isArray(items) || !items.length || items.length > 250) {
      return res.status(400).json({ success: false, message: 'Required submission details or stock rows are missing.' });
    }
    for (const item of items) {
      const qty = Number(item && item.closingCbb);
      if (!item || !String(item.skuGroup || '').trim() || item.mrp === undefined || item.mrp === null || String(item.mrp).trim() === '' || !Number.isFinite(qty) || qty < 0) {
        return res.status(400).json({ success: false, message: 'Every SKU Group / MRP row must have a valid Closing Stock CBB quantity. Enter 0 when there is no stock.' });
      }
    }

    const upstream = await fetch(webAppUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        submissionId: String(submissionId),
        dbr: String(dbr),
        employeeName: String(employeeName),
        employeeCode: String(employeeCode),
        items: items.map(item => ({
          skuGroup: String(item.skuGroup).trim(),
          mrp: String(item.mrp).trim(),
          closingCbb: Number(item.closingCbb)
        }))
      }),
      redirect: 'follow'
    });
    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); }
    catch { throw new Error('Closing Stock API returned an unreadable response (HTTP ' + upstream.status + ').'); }
    if (!upstream.ok || result.success !== true) {
      return res.status(502).json({ success: false, message: result.message || 'Google Sheet submission failed.' });
    }
    queuePrimarySalesSync();
    return res.json({ success: true, rowsSaved: result.rowsSaved || 0, primarySalesSync: 'queued', message: result.message || 'Closing Stock submitted successfully.' });
  } catch (error) {
    console.error('Closing Stock submission failed:', error.message);
    return res.status(502).json({ success: false, message: error.message || 'Closing Stock submission failed.' });
  }
});
app.get('/admin-center-preview', (req, res) => res.sendFile(path.join(__dirname, 'employee-access-control', 'admin-panel-preview.html')));
app.get('/health', (req, res) => res.json({ ok: true, service: 'UNIBIC Sales Dashboard API' }));
const dashboardGuardOptions = {
  getPool: getAccessControlPool,
  initializeDatabase: initializeAccessControlDatabase,
  getDatabaseStatus: getAccessControlDatabaseStatus
};
const requireDashboardSession = createDashboardSessionGuard({ ...dashboardGuardOptions, dataKind: 'gsv' });
const requireSohSession = createDashboardSessionGuard({ ...dashboardGuardOptions, dataKind: 'soh' });
const requireChatSession = createDashboardSessionGuard({ ...dashboardGuardOptions, dataKind: 'chat' });
app.get('/api/gsv/aggregate', requireDashboardSession, async (req, res) => {
  try {
    if (!sharedCache.isConfigured || !await isSharedCacheEnabled()) {
      return res.status(503).json({ success: false, error: 'Neon shared GSV cache is disabled or not configured.' });
    }
    const result = await sharedCache.readMbqGsvAggregate();
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.json(result);
  } catch (error) {
    console.error('GSV Neon aggregate read failed:', error.message);
    res.status(503).json({ success: false, error: 'GSV Neon aggregate is unavailable', detail: error.message });
  }
});

app.get('/api/gsv/status', requireDashboardSession, (req, res) => res.json({ ...gsvStatus, inProgress: inFlight.has('gsv-compact.json') }));

app.get('/api/gsv/summary', requireDashboardSession, async (req, res) => {
  try {
    await getCache('gsv-compact.json', buildGsvCache);
    res.json({
      success: true,
      service: 'UNIBIC Sales Dashboard API',
      status: 'running',
      gsvRows: gsvStatus.rows,
      gsvLoadedAt: gsvStatus.updatedAt,
      loading: false,
      error: null
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      service: 'UNIBIC Sales Dashboard API',
      status: 'error',
      gsvRows: gsvStatus.rows,
      loading: false,
      error: error.message
    });
  }
});

function downloadToFile(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('Too many download redirects'));
    const client = url.startsWith('https:') ? https : http;
    const request = client.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, response => {
      if ([301,302,303,307,308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        return resolve(downloadToFile(new URL(response.headers.location, url).toString(), dest, redirects + 1));
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error('Download returned HTTP ' + response.statusCode));
      }
      const out = fs.createWriteStream(dest);
      response.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
      response.on('error', reject);
    });
    request.setTimeout(180000, () => request.destroy(new Error('Download timed out')));
    request.on('error', reject);
  });
}

function cellValue(value) {
  if (value == null) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map(x => x.text || '').join('');
    if (Object.prototype.hasOwnProperty.call(value, 'result')) return cellValue(value.result);
    if (Object.prototype.hasOwnProperty.call(value, 'text')) return value.text;
    if (Object.prototype.hasOwnProperty.call(value, 'hyperlink')) return value.text || value.hyperlink;
    return '';
  }
  return value;
}

// AUTOMATIC EXCEL COLUMN NORMALIZER FUNCTION
function normalizeRow(r) {
  if (!r) return {};
  const getVal = (keys) => {
    for (let k of keys) {
      if (r[k] !== undefined && r[k] !== null && String(r[k]).trim() !== '') return r[k];
    }
    return '';
  };
  return {
    ...r,
    Invoice_No: getVal(['Invoice_No','Invoice No','Invoice']),
    ItemId: getVal(['ItemId','Item ID','ItemCode','Item Code']),
    SKUGroup: getVal(['ItemAttribute.SKUGroup','SKU Group','SKUGroup','SKU GROUP','SKU_Group','SKU Group Name','SKUGroupName','Product Group','Item Group','CJ']),
    DBR_Code: getVal(['DBR_Code','DBR Code','DBR / Customer Code','Customer_Account','Customer Account','Customer_No','Customer No','CustomerNo','Sell_to_Customer_No','Sell-to Customer No.','Sell_to_Customer_No.','Billed_to_Code','Bill-to Customer No.','Ship_to_Code','Ship to Code','Location','LocationCode','Location Code']),
    Transaction_Type: getVal(['Transaction_Type','Transaction Type','TransactionType','Document_Type','Document Type']),
    QuantityinCBO: getVal(['QuantityinCBD','QuantityinCBO','Quantity in CBO','CBO','CBB','QuantityinBox']) || 0,
    Description: getVal(['Description','Item Description']),
    MRP_Price: getVal(['MRP_Price','MRP Price','MRP']) || 0,
    Unit_Price: getVal(['Unit_Price','Unit Price','UnitPrice']) || 0,
    Discount_Percent: getVal(['Discount_Percent','Discount Percent']) || 0,
    Line_Discount_Percent: getVal(['Line_Discount_Percent','Line Discount Percent']) || 0,
    AmountToCustomer: getVal(['AmountToCustomer','Amount To Customer']) || 0,
    AssesableValue: getVal(['AssesableValue','AssessableValue','Assesable Value']) || 0,
    LocationCode: getVal(['LocationCode','Location Code','Location_Code']),
    INDV_discount: getVal(['INDV_discount','INDV Discount']) || 0,
    Scheme_Discount: getVal(['Scheme_Discount','Scheme Discount']) || 0,
    Scheme_Discount_Percent: getVal(['Scheme_Discount_Percent','Scheme Discount Percent']) || 0,
    PostingDate: getVal(['PostingDate','Posting Date','Date','Invoice Date']),
    REGION: getVal(['REGION','Region','region','Region Name','REGION NAME','Region_Name','REGION_NAME']),
    Area: getVal(['Area','Area Name','AREA NAME','Area_Name','AREA_NAME','AreaCode','Area Code']),
    AnchorZoneName: getVal(['AnchorZoneName','Anchor Zone Name','ANCHOR ZONENAME','Anchor Zone','AnchorZone'])
  };
}

async function buildGsvCacheFromGitHub(cachePath, sourceFileName = 'gsv-source.xlsx') {
  const buildStarted = performance.now();
  let downloadMs = 0, normalizeMs = 0, writeWaitMs = 0;
  gsvStatus.stage = 'downloading workbook'; gsvStatus.rows = 0; gsvStatus.startedAt = new Date().toISOString(); gsvStatus.updatedAt = gsvStatus.startedAt; gsvStatus.error = null;
  console.log('GSV status: downloading source workbook');
  await fs.promises.mkdir(CACHE_DIR, { recursive: true });
  const source = path.join(CACHE_DIR, sourceFileName);
  const temp = cachePath + '.tmp';
  const downloadStarted = performance.now();
  await downloadToFile(await githubReleaseAssetUrl("KL.LIVE.GSV.LINK-MANOOB.xlsx"), source);
  downloadMs = performance.now() - downloadStarted;
  const sourceBytes = (await fs.promises.stat(source)).size;
  console.log('GSV timing: download complete', JSON.stringify({ seconds: +(downloadMs / 1000).toFixed(2), megabytes: +(sourceBytes / 1048576).toFixed(2) }));
  gsvStatus.stage = 'processing workbook'; gsvStatus.updatedAt = new Date().toISOString();
  console.log('GSV status: download complete; processing worksheet', GSV_SHEET);
  const output = fs.createWriteStream(temp, { encoding: 'utf8' });
  let first = true, header = null, selectedColumns = null, rowCount = 0, selectedSheetFound = false;
  // Batch serialized rows so the streaming writer does not await two file writes per row.
  let outputBatch = [];
  const write = chunk => new Promise((resolve, reject) => {
    const started = performance.now();
    const onDrain = () => { output.removeListener('error', onError); writeWaitMs += performance.now() - started; resolve(); };
    const onError = error => { output.removeListener('drain', onDrain); writeWaitMs += performance.now() - started; reject(error); };
    if (output.write(chunk)) { writeWaitMs += performance.now() - started; resolve(); }
    else { output.once('drain', onDrain); output.once('error', onError); }
  });

  try {
    await write('{"data":[');
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(source, {
      sharedStrings: 'cache', hyperlinks: 'ignore', worksheets: 'emit', styles: 'ignore'
    });
    for await (const sheet of reader) {
      if (sheet.name !== GSV_SHEET) continue;
      selectedSheetFound = true;
      for await (const row of sheet) {
        const values = row.values || [];
        if (!header) {
          header = values.map(v => String(cellValue(v) ?? '').trim());
          // Preselect relevant worksheet columns once instead of scanning every Excel column for every row.
          selectedColumns = [];
          for (let i = 1; i < header.length; i++) {
            const key = header[i];
            if (key && GSV_FIELDS.has(key)) selectedColumns.push({ index: i, key });
          }
          continue;
        }
        const rawObj = {};
        let hasRawField = false;
        for (const column of selectedColumns) {
          const value = cellValue(values[column.index]);
          if (value !== undefined && value !== null && value !== '') {
            rawObj[column.key] = value;
            hasRawField = true;
          }
        }
        if (!hasRawField) continue;

        // Clean & Normalize each row before writing JSON
        const normalizeStarted = performance.now();
        const obj = normalizeRow(rawObj);
        normalizeMs += performance.now() - normalizeStarted;

        outputBatch.push((first ? '' : ',') + JSON.stringify(obj));
        first = false;
        rowCount++;
        // Write in chunks of 1,000 rows instead of awaiting disk output for every row.
        if (outputBatch.length >= 1000) {
          await write(outputBatch.join(''));
          outputBatch = [];
        }
        if (rowCount % 10000 === 0) {
          if (outputBatch.length) {
            await write(outputBatch.join(''));
            outputBatch = [];
          }
          gsvStatus.rows = rowCount;
          gsvStatus.updatedAt = new Date().toISOString();
          console.log('GSV processing rows:', rowCount, '| elapsed seconds:', +((performance.now() - buildStarted) / 1000).toFixed(1), '| normalize seconds:', +(normalizeMs / 1000).toFixed(1), '| write-wait seconds:', +(writeWaitMs / 1000).toFixed(1), '|', await githubReleaseAssetTimes());
        }
      }
      break;
    }
    if (!selectedSheetFound) throw new Error('GSV worksheet not found: ' + GSV_SHEET);
    if (outputBatch.length) await write(outputBatch.join(''));
    await write(']}');
    await new Promise((resolve, reject) => output.end(err => err ? reject(err) : resolve()));
    await fs.promises.rename(temp, cachePath);
    gsvStatus.stage = 'ready'; gsvStatus.rows = rowCount; gsvStatus.updatedAt = new Date().toISOString(); gsvStatus.error = null;
    console.log('DATA SOURCE: GITHUB LATEST RELEASE | GSV compact cache ready:', rowCount, 'rows | CACHE UPDATED:', new Date().toISOString(), '|', await githubReleaseAssetTimes());
    return { source: 'github' };
    console.log('GSV timing: complete', JSON.stringify({ downloadSeconds: +(downloadMs / 1000).toFixed(2), processingAndWritingSeconds: +((performance.now() - buildStarted - downloadMs) / 1000).toFixed(2), normalizationSeconds: +(normalizeMs / 1000).toFixed(2), writeWaitSeconds: +(writeWaitMs / 1000).toFixed(2), totalSeconds: +((performance.now() - buildStarted) / 1000).toFixed(2), sourceMB: +(sourceBytes / 1048576).toFixed(2), rows: rowCount }));
  } catch (error) {
    gsvStatus.stage = 'failed'; gsvStatus.updatedAt = new Date().toISOString(); gsvStatus.error = error.message;
    output.destroy();
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}


// Monthly Primary Sales sync: GitHub Latest Release -> Google Sheet.
// Sales Order quantities are included and Sales Return quantities are deducted.
let primarySalesSyncQueue = Promise.resolve();

function queuePrimarySalesSync() {
  primarySalesSyncQueue = primarySalesSyncQueue.then(async () => {
    const result = await syncPrimarySalesFromGitHub();
    console.info('PRIMARY SALES MONTHLY SYNC COMPLETE', JSON.stringify(result));
    return result;
  }).catch(error => {
    console.error('PRIMARY SALES MONTHLY SYNC FAILED; Closing Stock submission remains saved:', error.message);
    return { success: false, error: error.message };
  });
  return primarySalesSyncQueue;
}

function primarySalesNumber(value) {
  const n = Number(String(value == null ? '' : value).replace(/[₹,\s]/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

function primarySalesKey(value) {
  return String(value == null ? '' : value).trim().toUpperCase().replace(/\s+/g, '');
}

function primarySalesDbrKey(value) {
  return primarySalesKey(String(value == null ? '' : value).split('|')[0]);
}

function primarySalesDateKey(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 80000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000).toISOString().slice(0, 10);
  }
  const raw = String(value == null ? '' : value).trim();
  let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return match[1] + '-' + match[2] + '-' + match[3];
  match = raw.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
  if (match) return match[3] + '-' + match[2].padStart(2, '0') + '-' + match[1].padStart(2, '0');
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
}

function primarySalesMonthBounds(month) {
  const match = String(month).match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]), monthNumber = Number(match[2]);
  if (monthNumber < 1 || monthNumber > 12) return null;
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return { start: match[1] + '-' + match[2] + '-01', end: lastDay };
}

async function getPrimarySalesGsvRows() {
  // Join the dashboard GSV cache build first, avoiding two simultaneous 147 MB workbook parses.
  const cachePath = await getCache('gsv-compact.json', buildGsvCache);
  const sourceMarkerPath = cachePath + '.source';
  let source = '';
  try {
    const marker = JSON.parse(await fs.promises.readFile(sourceMarkerPath, 'utf8'));
    source = marker.source || '';
  } catch (_) {}
  // Primary Sales must use the GitHub release, never Neon. If the shared cache
  // was populated from Neon, replace it from GitHub after the cache build completes.
  if (source !== 'github') {
    await buildGsvCacheFromGitHub(cachePath, 'gsv-primary-sales-source.xlsx');
    await fs.promises.writeFile(sourceMarkerPath, JSON.stringify({
      source: 'github', refreshId: null, updatedAt: new Date().toISOString()
    }), 'utf8');
    await fs.promises.rm(cachePath + '.gz', { force: true }).catch(() => {});
  }
  const parsed = JSON.parse(await fs.promises.readFile(cachePath, 'utf8'));
  if (!parsed || !Array.isArray(parsed.data)) throw new Error('GitHub GSV Primary Sales cache is invalid.');
  return parsed.data;
}

async function syncPrimarySalesFromGitHub() {
  const token = process.env.CLOSING_STOCK_API_TOKEN;
  const webAppUrl = process.env.CLOSING_STOCK_WEB_APP_URL ||
    'https://script.google.com/macros/s/AKfycbyFCrIU-ar8VMvmO1gQTLfO0ascFQi76c2B3LnWaiNJTCkCvxaEMvTZK9hx23sNt5Ov/exec';
  if (!token) throw new Error('CLOSING_STOCK_API_TOKEN is not configured.');
  
  const [gsvRows, sheetResponse] = await Promise.all([
    getPrimarySalesGsvRows(),
    fetch(webAppUrl + '?token=' + encodeURIComponent(token), { method: 'GET', redirect: 'follow' })
  ]);
  const sheetRaw = await sheetResponse.text();
  let sheetPayload;
  try { sheetPayload = JSON.parse(sheetRaw); }
  catch (_) { throw new Error('Google Sheet GET API returned an unreadable response.'); }
  if (!sheetResponse.ok || sheetPayload.success !== true || !Array.isArray(sheetPayload.data)) {
    throw new Error(sheetPayload.message || 'Unable to read Closing Stock submissions from Google Sheet.');
  }
  const sheetRows = sheetPayload.data;
  if (!sheetRows.length) return { success: true, submissions: 0, updatedRows: 0, message: 'No Closing Stock submissions found.' };

  const transactionValuesPresent = gsvRows.some(row => String(row.Transaction_Type || '').trim());
  if (!transactionValuesPresent) throw new Error('GSV cache does not contain Transaction_Type; no Primary Sales values were changed.');

  const primarySalesRows = gsvRows.filter(row => {
    const type = String(row.Transaction_Type || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
    return type === 'SALESORDER' || type === 'SALESRETURN';
  });
  if (!primarySalesRows.length) throw new Error('No Sales Order or Sales Return transactions found in the GitHub GSV workbook; no Primary Sales values were changed.');

  const salesTotals = new Map();
  const salesDbrMonths = new Set();
  let matchedSalesRows = 0;
  for (const row of primarySalesRows) {
    const dateKey = primarySalesDateKey(row.PostingDate);
    const monthBounds = dateKey ? primarySalesMonthBounds(dateKey.slice(0, 7)) : null;
    if (!monthBounds || dateKey < monthBounds.start || dateKey > monthBounds.end) continue;
    const dbr = primarySalesDbrKey(row.DBR_Code || row.LocationCode || row.Location);
    const sku = primarySalesKey(row.SKUGroup);
    const mrp = primarySalesNumber(row.MRP_Price);
    const quantity = primarySalesNumber(row.QuantityinCBO);
    if (!dateKey || !dbr || !sku || !Number.isFinite(mrp) || !Number.isFinite(quantity)) continue;
    const month = dateKey.slice(0, 7);
    const type = String(row.Transaction_Type || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
    const signedQuantity = type === 'SALESRETURN' ? -Math.abs(quantity) : Math.abs(quantity);
    const key = month + '|' + dbr + '|' + sku + '|' + mrp.toFixed(2);
    salesTotals.set(key, (salesTotals.get(key) || 0) + signedQuantity);
    salesDbrMonths.add(month + '|' + dbr);
    matchedSalesRows++;
  }
  if (!matchedSalesRows) throw new Error('Sales Order / Sales Return rows are missing valid Posting Date / DBR / SKU Group / MRP / CBB fields.');

  const submissions = new Map();
  for (const row of sheetRows) {
    const submissionId = String(row['Submission ID'] || '').trim();
    if (!submissionId) continue;
    const timestamp = primarySalesDateKey(row.Timestamp);
    const month = timestamp ? timestamp.slice(0, 7) : '';
    const dbr = primarySalesDbrKey(row.DBR);
    const sku = primarySalesKey(row['SKU Group']);
    const mrp = primarySalesNumber(row.MRP);
    if (!month || !primarySalesMonthBounds(month) || !dbr || !sku || !Number.isFinite(mrp)) continue;
    if (!submissions.has(submissionId)) submissions.set(submissionId, { submissionId, month, dbr, items: new Map() });
    const submission = submissions.get(submissionId);
    if (submission.month !== month || submission.dbr !== dbr) throw new Error('Inconsistent month or DBR found in submission ' + submissionId + '.');
    const itemKey = sku + '|' + mrp.toFixed(2);
    submission.items.set(itemKey, { skuGroup: String(row['SKU Group']).trim(), mrp, primarySalesCbb: 0 });
  }

  let updatedSubmissions = 0, updatedRows = 0, failedSubmissions = 0;
  const failures = [];
  for (const submission of submissions.values()) {
    if (!salesDbrMonths.has(submission.month + '|' + submission.dbr)) {
      failedSubmissions++;
      failures.push({ submissionId: submission.submissionId, message: 'No Sales Order / Sales Return rows matched this DBR and month; existing Primary Sales values were left unchanged.' });
      continue;
    }
    const items = Array.from(submission.items.entries()).map(([itemKey, item]) => {
      const key = submission.month + '|' + submission.dbr + '|' + itemKey;
      const total = salesTotals.get(key) || 0;
      return { ...item, primarySalesCbb: Math.round(total * 1000) / 1000 };
    });
    const upstream = await fetch(webAppUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, mode: 'PRIMARY_SALES_UPDATE', submissionId: submission.submissionId, items }),
      redirect: 'follow'
    });
    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); }
    catch (_) { throw new Error('Primary Sales update API returned an unreadable response for ' + submission.submissionId + '.'); }
    if (!upstream.ok || result.success !== true) {
      failedSubmissions++;
      failures.push({ submissionId: submission.submissionId, message: result.message || 'Google Sheet update failed.' });
      continue;
    }
    updatedSubmissions++;
    updatedRows += Number(result.updatedRows || 0);
  }
  return {
    success: failedSubmissions === 0,
    source: 'GitHub Latest Release',
    transactionType: 'Sales Order less Sales Return',
    dateBasis: 'Full calendar month',
    submissions: submissions.size,
    updatedSubmissions,
    updatedRows,
    failedSubmissions,
    matchedSalesRows,
    failures: failures.slice(0, 10)
  };
}

async function isNeonDatasetCurrent(kind, activeVersion) {
  if (!activeVersion || !activeVersion.checksum) return false;
  const release = await githubReleaseMetadata();
  const assetName = kind === 'gsv' ? 'KL.LIVE.GSV.LINK-MANOOB.xlsx' : 'LIVE.STOCK.xlsb';
  const asset = release.assets.find(item => item.name === assetName);
  const expectedChecksum = String(asset && asset.digest || '').replace(/^sha256:/i, '').toLowerCase();
  return Boolean(expectedChecksum && String(activeVersion.checksum).toLowerCase() === expectedChecksum);
}

async function getCache(name, builder) {
  const cachePath = path.join(CACHE_DIR, name);
  const refreshMs = Math.max(60_000, Number(process.env.SALES_CACHE_REFRESH_MS || 15 * 60 * 1000));
  const kind = name.startsWith('gsv') ? 'gsv' : 'soh';
  let activeVersion = null;
  let useNeon = sharedCache.isConfigured && await isSharedCacheEnabled().catch(() => false);
  if (useNeon) {
    try {
      activeVersion = await sharedCache.getActiveDatasetVersion(kind);
      const release = await githubReleaseMetadata();
      const assetName = kind === 'gsv' ? 'KL.LIVE.GSV.LINK-MANOOB.xlsx' : 'LIVE.STOCK.xlsb';
      const asset = release.assets.find(item => item.name === assetName);
      const expectedChecksum = String(asset && asset.digest || '').replace(/^sha256:/i, '').toLowerCase();
      if (!expectedChecksum || String(activeVersion.checksum || '').toLowerCase() !== expectedChecksum) {
        console.warn('Neon cache is behind the latest GitHub Release; selecting GitHub fallback:', name);
        useNeon = false;
        activeVersion = null;
      }
    } catch (error) {
      console.warn('Neon cache unavailable; selecting GitHub fallback:', name, error.message);
      useNeon = false;
      activeVersion = null;
    }
  }
  const sourceMode = useNeon ? 'neon' : 'github';
  const sourceMarker = cachePath + '.source';
  let exists = false;
  let stale = true;
  let cachedSource = '', cachedRefreshId = null;
  try {
    const marker = (await fs.promises.readFile(sourceMarker, 'utf8')).trim();
    try { const parsed = JSON.parse(marker); cachedSource = parsed.source || ''; cachedRefreshId = parsed.refreshId || null; }
    catch (_) { cachedSource = marker; }
  } catch (_) {}
  try {
    const stat = await fs.promises.stat(cachePath);
    exists = stat.isFile();
    const versionChanged = useNeon && activeVersion && cachedRefreshId !== activeVersion.refreshId;
    stale = !exists || cachedSource !== sourceMode || Boolean(versionChanged) || (sourceMode === 'github' && (Date.now() - stat.mtimeMs) >= refreshMs);
    // When Neon is unavailable or stale, sourceMode is GitHub and this
    // builder refreshes the cache from the latest release instead.

  } catch (_) {}
  if (!stale) return cachePath;
  if (!inFlight.has(name)) {
    const refreshRunId = opsLogger.runId();
    const refreshStartedAt = performance.now();
    console.info('CACHE RUN START', JSON.stringify({ runId: refreshRunId, cache: name, requestedSource: sourceMode, cachedSource: cachedSource || 'unknown', cacheExists: exists, activeRefreshId: activeVersion && activeVersion.refreshId || null }));
    inFlight.set(name, (async () => {
      try {
        const buildResult = await builder(cachePath);
        const actualSource = buildResult && buildResult.source === 'neon' ? 'neon' : 'github';
        const refreshId = actualSource === 'neon' && buildResult.refreshId ? buildResult.refreshId : null;
        await fs.promises.writeFile(sourceMarker, JSON.stringify({ source: actualSource, refreshId, updatedAt: new Date().toISOString() }), 'utf8');
        await fs.promises.rm(cachePath + '.gz', { force: true }).catch(() => {});
        console.info('CACHE RUN COMPLETE', JSON.stringify({ runId: refreshRunId, cache: name, source: actualSource, status: buildResult && buildResult.reusedLastGood ? 'LAST_KNOWN_GOOD' : 'REFRESHED', refreshId, durationMs: Number((performance.now() - refreshStartedAt).toFixed(1)), cacheUpdatedAt: new Date().toISOString() }));
      } catch (error) {
        if (exists) {
          console.error('CACHE RUN FAILED - LAST KNOWN-GOOD RETAINED', JSON.stringify({ runId: refreshRunId, cache: name, source: sourceMode, durationMs: Number((performance.now() - refreshStartedAt).toFixed(1)), error: error.message }));
          return cachePath;
        }
        console.error('CACHE RUN FAILED - NO LOCAL CACHE', JSON.stringify({ runId: refreshRunId, cache: name, source: sourceMode, durationMs: Number((performance.now() - refreshStartedAt).toFixed(1)), error: error.message }));
        throw error;
      }
    })().finally(() => inFlight.delete(name)));
  } else {
    console.info('CACHE RUN JOINED', JSON.stringify({ cache: name, reason: 'another request is already refreshing this cache' }));
  }
  await inFlight.get(name);
  return cachePath;
}

async function buildSohCacheFromGitHub(cachePath) {
  await fs.promises.mkdir(CACHE_DIR, { recursive: true });
  const source = path.join(CACHE_DIR, 'soh-source.xlsb');
  const temp = cachePath + '.tmp';
  await downloadToFile(await githubReleaseAssetUrl("LIVE.STOCK.xlsb"), source);
  const workbook = XLSX.readFile(source, { cellDates: true });
  const sheetName = workbook.SheetNames.includes(SOH_SHEET) ? SOH_SHEET : workbook.SheetNames[0];
  if (!sheetName) throw new Error('No worksheet found in SOH workbook');
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });
  await fs.promises.writeFile(temp, JSON.stringify({ data: rows }));
  await fs.promises.rename(temp, cachePath);
  console.log('DATA SOURCE: GITHUB LATEST RELEASE | SOH cache ready:', rows.length, 'rows from', sheetName, '| CACHE UPDATED:', new Date().toISOString(), '|', await githubReleaseAssetTimes());
  return { source: 'github' };
}


async function buildGsvCache(cachePath) {
  if (sharedCache.isConfigured && await isSharedCacheEnabled()) {
    try {
      const activeVersion = await sharedCache.getActiveDatasetVersion('gsv');
      if (await isNeonDatasetCurrent('gsv', activeVersion)) {
        const result = await sharedCache.writeActiveDatasetJson('gsv', cachePath, normalizeRow);
        console.log('DATA SOURCE: NEON FULL-DETAIL CACHE | GSV rows:', result.rows,
          '| NEON CACHE UPDATED:', result.loadedAt || 'unknown',
          '| REFRESH ID:', result.refreshId, '| RELEASE:', result.releaseTag || 'unknown',
          '| CHECKSUM:', result.checksum || 'unknown');
        return result;
      }
      console.warn('GSV Neon cache checksum does not match latest GitHub Release; using GitHub.');
    } catch (error) {
      console.warn('GSV Neon full-detail cache unavailable; falling back to latest GitHub Release:', error.message);
    }
  }
  return buildGsvCacheFromGitHub(cachePath);
}

async function buildSohCache(cachePath) {
  if (sharedCache.isConfigured && await isSharedCacheEnabled()) {
    try {
      const activeVersion = await sharedCache.getActiveDatasetVersion('soh');
      if (await isNeonDatasetCurrent('soh', activeVersion)) {
        const result = await sharedCache.writeActiveDatasetJson('soh', cachePath);
        console.log('DATA SOURCE: NEON CACHE | LIVE SOH rows:', result.rows, '| NEON CACHE UPDATED:', result.loadedAt || 'unknown', '| REFRESH ID:', result.refreshId, '| RELEASE:', result.releaseTag || 'unknown', '| CHECKSUM:', result.checksum || 'unknown', '|', await githubReleaseAssetTimes());
        return result;
      }
      console.warn('LIVE SOH Neon cache checksum does not match latest GitHub Release; using GitHub.');
    } catch (error) {
      console.warn('LIVE SOH Neon shared cache unavailable:', error.message);
    }
  }
  return buildSohCacheFromGitHub(cachePath);
}

const gzipInFlight = new Map();

async function ensureGzipCache(file) {
  const gzipPath = file + '.gz';
  try { await fs.promises.access(gzipPath); return gzipPath; } catch (_) {}
  if (!gzipInFlight.has(file)) {
    const temp = gzipPath + '.tmp';
    gzipInFlight.set(file, pipeline(
      fs.createReadStream(file),
      zlib.createGzip({ level: zlib.constants.Z_BEST_SPEED }),
      fs.createWriteStream(temp)
    ).then(async () => {
      await fs.promises.rename(temp, gzipPath);
      return gzipPath;
    }).catch(async error => {
      await fs.promises.rm(temp, { force: true }).catch(() => {});
      throw error;
    }).finally(() => gzipInFlight.delete(file)));
  }
  return gzipInFlight.get(file);
}

async function sendJsonCache(req, res, file) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  const acceptsGzip = /(?:^|,)\s*gzip\s*(?:,|$)/i.test(String(req.headers['accept-encoding'] || ''));
  if (acceptsGzip) {
    try {
      const gzipPath = await ensureGzipCache(file);
      res.setHeader('Content-Encoding', 'gzip');
      res.sendFile(gzipPath, error => {
        if (error && !res.headersSent) res.status(500).json({ error: 'Unable to read compressed cached data' });
      });
      return;
    } catch (error) {
      console.warn('Gzip cache unavailable; serving JSON without compression:', error.message);
    }
  }
  res.sendFile(file, error => {
    if (error && !res.headersSent) res.status(500).json({ error: 'Unable to read cached data' });
  });
}

app.get(['/api/gsv', '/api/live-gsv'], requireDashboardSession, async (req, res) => {
  try {
    const file = await getCache('gsv-compact.json', buildGsvCache);
    if (req.isProtectedSuperAdmin) await sendJsonCache(req, res, file);
    else await sendScopedJsonCache(req, res, file);
  } catch (error) {
    console.error('GSV load failed:', error.stack || error.message);
    if (!res.headersSent) res.status(500).json({ error: 'GSV processing failed', detail: error.message });
  }
});

app.get(['/api/soh', '/api/live-soh'], requireSohSession, async (req, res) => {
  try {
    const file = await getCache('soh.json', buildSohCache);
    if (req.isProtectedSuperAdmin) await sendJsonCache(req, res, file);
    else await sendScopedJsonCache(req, res, file);
  } catch (error) {
    console.error('SOH load failed:', error.stack || error.message);
    if (!res.headersSent) res.status(500).json({ error: 'SOH processing failed', detail: error.message });
  }
});


// Gemini-powered optional chatbot helpers. Local dashboard calculations remain authoritative.
const queryRate = new Map();
const chatRate = new Map();

async function callGemini(prompt, maxOutputTokens = 1200, jsonMode = false) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API key is not configured');
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens,
          ...(jsonMode ? { responseMimeType: 'application/json' } : {})
        }
      }),
      signal: controller.signal
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.warn('Gemini request failed:', response.status, payload.error?.status || payload.error?.message || 'API error');
      throw new Error('Gemini API request failed');
    }
    const answer = (payload.candidates || [])
      .flatMap(candidate => candidate.content?.parts || [])
      .map(part => typeof part.text === 'string' ? part.text : '')
      .join('').trim();
    if (!answer) throw new Error('Gemini returned no text');
    return answer;
  } finally {
    clearTimeout(timeout);
  }
}


// Gemini native function calling: Gemini selects a dashboard tool and returns
// arguments; the existing local query engine executes the query and calculates results.
async function callGeminiDashboardTool(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API key is not configured');
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  const functionDeclaration = {
    name: 'query_dashboard',
    description: 'Select the correct UNIBIC dashboard dataset, filters, metric and grouping for the user question. The application executes the query on real dashboard data; never invent results.',
    parameters: {
      type: 'OBJECT',
      properties: {
        dataset: { type: 'STRING', enum: ['sales','soh','target','claims','unknown'] },
        metric: { type: 'STRING', enum: ['gsv','cbb','discount','discount_percent','invoice_count','customer_count','item_count','stock_cbb','stock_rows','achievement_percent','claim_amount','claim_count','ranking','records','unknown'] },
        start_date: { type: 'STRING', description: 'Inclusive start date YYYY-MM-DD; empty if unspecified' },
        end_date: { type: 'STRING', description: 'Inclusive end date YYYY-MM-DD; empty if unspecified' },
        item: { type: 'STRING', description: 'Item code/name filter or empty' },
        customer: { type: 'STRING', description: 'Customer filter or empty' },
        dbr: { type: 'STRING', description: 'DBR/distributor filter or empty' },
        region: { type: 'STRING', description: 'Region filter or empty' },
        area: { type: 'STRING', description: 'Area filter or empty' },
        anchor_zone: { type: 'STRING', description: 'Anchor Zone filter or empty' },
        anchor: { type: 'STRING', description: 'Anchor filter or empty' },
        cfa: { type: 'STRING', description: 'CFA filter or empty' },
        warehouse: { type: 'STRING', description: 'Warehouse filter or empty' },
        invoice: { type: 'STRING', description: 'Invoice filter or empty' },
        group_by: { type: 'STRING', enum: ['none','date','item','customer','dbr','region','area','anchor_zone','anchor','cfa','warehouse','type','distributor','claim_reason','claim_month','status','pending_role'] },
        ranking_order: { type: 'STRING', enum: ['none','highest','lowest'] },
        top_n: { type: 'INTEGER', description: 'Number of ranked results, 1 to 100; default 20' }
      },
      required: ['dataset','metric','group_by','ranking_order','top_n']
    }
  };
  try {
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        tools: [{ functionDeclarations: [functionDeclaration] }],
        toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['query_dashboard'] } },
        generationConfig: { temperature: 0.1, maxOutputTokens: 900 }
      }),
      signal: controller.signal
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.warn('Gemini function-calling request failed:', response.status, payload.error?.status || payload.error?.message || 'API error');
      throw new Error('Gemini function-calling request failed');
    }
    const call = (payload.candidates || []).flatMap(c => c.content?.parts || [])
      .find(part => part.functionCall && part.functionCall.name === 'query_dashboard');
    if (!call || !call.functionCall.args) throw new Error('Gemini did not return a dashboard tool call');
    const plan = call.functionCall.args;
    if (!['sales','soh','target','claims','unknown'].includes(plan.dataset)) plan.dataset = 'unknown';
    if (!['gsv','cbb','discount','discount_percent','invoice_count','customer_count','item_count','stock_cbb','stock_rows','achievement_percent','claim_amount','claim_count','ranking','records','unknown'].includes(plan.metric)) plan.metric = 'unknown';
    plan.top_n = Math.max(1, Math.min(100, Number(plan.top_n) || 20));
    return plan;
  } finally {
    clearTimeout(timeout);
  }
}

app.post('/api/chat/interpret', requireChatSession, async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Gemini unavailable; local chatbot fallback remains available.' });
  const question = typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 2000) : '';
  if (!question) return res.status(400).json({ error: 'Question is required.' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now(), entry = queryRate.get(ip);
  if (entry && now - entry.start < 60000 && entry.count >= 20) return res.status(429).json({ error: 'Chat request limit reached; local chatbot fallback remains available.' });
  if (!entry || now - entry.start >= 60000) queryRate.set(ip, { start: now, count: 1 }); else entry.count++;
  const schema = {
    dataset: ['sales','soh','target','claims','unknown'],
    metric: ['gsv','cbb','discount','discount_percent','invoice_count','customer_count','item_count','stock_cbb','stock_rows','achievement_percent','claim_amount','claim_count','ranking','records','unknown'],
    start_date: 'ISO date YYYY-MM-DD or null', end_date: 'ISO date YYYY-MM-DD or null',
    item: 'string or null', customer: 'string or null', dbr: 'string or null',
    region: 'string or null', area: 'string or null', anchor_zone: 'string or null',
    anchor: 'string or null', cfa: 'string or null', warehouse: 'string or null',
    group_by: ['none','date','item','customer','dbr','region','area','anchor_zone','anchor','cfa','warehouse','type','distributor','claim_reason','claim_month','status','pending_role'],
    ranking_order: ['none','highest','lowest'], top_n: 'integer from 1 to 100'
  };
  const prompt = 'Convert the dashboard question into JSON only, with exactly these fields and no markdown: ' +
    JSON.stringify(schema) + '. The question may be Malayalam, English, or Manglish. Choose sales for GSV/CBB/invoices/customers/items/discounts/region/area/anchor zone/DBR; soh for live stock/CFA/warehouse/shelf life; target for targets and achievement; claims for DCR/LEP claims. Dates inclusive. Use null for unspecified filters. Use group_by for wise/by/per requests and ranking_order for rank/top/bottom. Never invent customer/filter values or figures. For records/details choose metric records and the closest group_by. top_n defaults to 20. Question: ' + question;
  try {
    const plan = await callGeminiDashboardTool(prompt);
    plan.top_n = Math.max(1, Math.min(100, Number(plan.top_n) || 20));
    res.json({ success: true, plan });
  } catch (error) {
    console.warn('Gemini query planner unavailable:', error.name || 'request error');
    res.status(502).json({ error: 'Gemini unavailable; local chatbot fallback remains available.' });
  }
});

// This optional language layer may only rephrase the already-computed local answer.
// All figures and filtering remain in the dashboard's local query engine.
app.post('/api/chat', requireChatSession, async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Gemini unavailable; local chatbot fallback remains available.' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now(), entry = chatRate.get(ip);
  if (entry && now - entry.start < 60000 && entry.count >= 20) return res.status(429).json({ error: 'Chat request limit reached; local chatbot fallback remains available.' });
  if (!entry || now - entry.start >= 60000) chatRate.set(ip, { start: now, count: 1 }); else entry.count++;
  const question = typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 2000) : '';
  const fallbackAnswer = typeof req.body?.fallbackAnswer === 'string' ? req.body.fallbackAnswer.trim().slice(0, 10000) : '';
  if (!question || !fallbackAnswer) return res.status(400).json({ error: 'Question and local answer are required.' });
  try {
    const prompt = 'You are the language assistant for the UNIBIC Kerala Sales Dashboard. The local dashboard has already computed the factual answer. Rewrite it clearly in the same language/style as the question (Malayalam, English, or Manglish). Do not invent or alter facts, figures, customers, dates, calculations, or capabilities. Do not add facts. If the local answer says data is unavailable or unsupported, say so honestly. Preserve tables and lists.\n\nUser question:\n' + question + '\n\nLocal dashboard answer:\n' + fallbackAnswer;
    const answer = await callGemini(prompt, 900, false);
    res.json({ success: true, answer });
  } catch (error) {
    console.warn('Gemini chatbot unavailable:', error.name || 'request error');
    res.status(502).json({ error: 'Gemini unavailable; local chatbot fallback remains available.' });
  }
});

mountControlStatementRoutes(app, {
  middleware: requireDashboardSession,
  getPool: getAccessControlPool,
  initializeDatabase: initializeAccessControlDatabase,
  getDatabaseStatus: getAccessControlDatabaseStatus
});

mountAccessControlRoutes(app, {
  getPool: getAccessControlPool,
  initializeDatabase: initializeAccessControlDatabase,
  getDatabaseStatus: getAccessControlDatabaseStatus
});

// Protected Super Admin control for the shared Neon cache endpoint.
sharedCacheControl.mount(app, {
  middleware: requireDashboardSession,
  authorize: req => req.isProtectedSuperAdmin === true
});

app.listen(PORT, () => {
  console.info('SERVICE STARTED', JSON.stringify({ port: PORT, environment: process.env.NODE_ENV || 'production', timezone: 'Asia/Kolkata', release: process.env.RENDER_GIT_COMMIT || 'unknown', instance: process.env.RENDER_INSTANCE_ID || 'unknown' }));
  // Initialize the isolated Employee Access Control database without blocking
  // startup of the existing dashboard if PostgreSQL is unavailable.
  initializeAccessControlDatabase()
    .then(() => console.log('Employee Access Control database status:', JSON.stringify(getAccessControlDatabaseStatus())))
    .catch(() => console.warn('Employee Access Control database is not ready; existing dashboard remains available.'));
  // Warm caches in the background after the HTTP listener is ready. Keep the large GSV
  // and LIVE SOH workbook processing sequential to reduce peak memory on small Render plans.
  setTimeout(() => {
    getCache('gsv-compact.json', buildGsvCache)
      .then(file => ensureGzipCache(file))
      .then(() => {
        console.log('GSV cache warmed and compressed');
        return getCache('soh.json', buildSohCache);
      })
      .then(file => ensureGzipCache(file))
      .then(() => console.log('SOH cache warmed and compressed'))
      .catch(error => console.error('Background cache warm-up failed:', error.message));
  }, 1000);
  // Refresh existing Google Sheet submissions once after each server start.
  setTimeout(() => queuePrimarySalesSync(), 15000);
});