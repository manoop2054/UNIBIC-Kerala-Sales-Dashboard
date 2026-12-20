'use strict';

const MAX_ROWS = 1200;
const { rowMatchesScopes } = require('./employee-access-control/dashboard-data-security');
function cleanText(value, max = 240) {
  return String(value == null ? '' : value).trim().slice(0, max);
}
function numeric(value, label, allowNegative = false) {
  const n = Number(value);
  if (!Number.isFinite(n) || (!allowNegative && n < 0) || Math.abs(n) > 1e9) throw new Error('Invalid ' + label);
  return n;
}
function mountControlStatementRoutes(app, { middleware, getPool, initializeDatabase, getDatabaseStatus }) {
  async function ready(res) {
    try {
      await initializeDatabase();
      if (!getDatabaseStatus().ready) { res.status(503).json({ error: 'History database is not ready.' }); return null; }
      const pool = getPool();
      if (!pool) { res.status(503).json({ error: 'History database is not configured.' }); return null; }
      return pool;
    } catch (_) { res.status(503).json({ error: 'History database is not ready.' }); return null; }
  }
  async function permission(req, res, next) {
    const pool = await ready(res);
    if (!pool) return;
    if (req.isProtectedSuperAdmin === true) { req.controlPool = pool; return next(); }
    try {
      const result = await pool.query(
        "SELECT can_view FROM employee_permissions WHERE employee_id=$1 AND resource_key='tab.controlstatement'",
        [req.accessUser.employeeId]
      );
      if (!result.rows.length || result.rows[0].can_view !== true) return res.status(403).json({ error: 'CONTROL STATEMENT permission has not been assigned.' });
      req.controlPool = pool;
      return next();
    } catch (_) { return res.status(503).json({ error: 'Unable to verify CONTROL STATEMENT permission.' }); }
  }
  app.get('/api/control-statement/source', middleware, permission, async (req, res) => {
    try {
      const token = process.env.CLOSING_STOCK_API_TOKEN;
      const webAppUrl = process.env.CLOSING_STOCK_WEB_APP_URL ||
        'https://script.google.com/macros/s/AKfycbwpgN9IhpKlQN-QKq7OmwTF2VDGUJf66IsrRzy9nTIVn8X6x5IX0ESJ4Tk7nVXQtGT1/exec';
      if (!token) return res.status(503).json({ success: false, error: 'Closing Stock API token is not configured on the dashboard server.' });
      const upstream = await fetch(webAppUrl + '?token=' + encodeURIComponent(token), { method: 'GET', redirect: 'follow' });
      const raw = await upstream.text();
      let payload;
      try { payload = JSON.parse(raw); }
      catch (_) { throw new Error('Google Apps Script returned an unreadable response (HTTP ' + upstream.status + ').'); }
      if (!upstream.ok || payload.success !== true || !Array.isArray(payload.data)) {
        return res.status(502).json({ success: false, error: payload.message || 'Google Sheet read API did not return data.' });
      }
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ success: true, data: payload.data });
    } catch (error) {
      console.error('CONTROL STATEMENT Google Sheet read failed:', error.message);
      return res.status(502).json({ success: false, error: error.message || 'Unable to read Google Sheet submissions.' });
    }
  });
  app.get('/api/control-statement/history', middleware, permission, async (req, res) => {
    try {
      const anchor = cleanText(req.query.anchor, 160);
      const area = cleanText(req.query.area, 120);
      const distributor = cleanText(req.query.distributor, 200);
      const year = Number(req.query.year);
      const month = Number(req.query.month);
      if (!anchor) return res.status(400).json({ error: 'Anchor Zone is required.' });
      const result = await req.controlPool.query(
        `SELECT id, anchor_name, distributor_name, period_year, period_month, entry_date,
                entry_mode, opening_mode, snapshot_data, created_by, created_at, region, area, anchor_zone
         FROM control_statement_entries
         WHERE anchor_name=$1 AND ($2::int IS NULL OR period_year=$2)
           AND ($3::int IS NULL OR period_month=$3)
           AND ($4::text IS NULL OR area=$4)
           AND ($5::text IS NULL OR distributor_name=$5)
         ORDER BY created_at DESC, id DESC LIMIT 1000`,
        [anchor, Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null,
         Number.isInteger(month) && month >= 1 && month <= 12 ? month : null,
         area || null, distributor || null]
      );
      const visible = result.rows.filter(row => req.isProtectedSuperAdmin === true || rowMatchesScopes({ REGION: row.region, Area: row.area, AnchorZoneName: row.anchor_zone }, req.dataScopes));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, entries: visible });
    } catch (error) {
      console.error('CONTROL STATEMENT history failed:', error.message);
      res.status(500).json({ error: 'Unable to load entry history.' });
    }
  });
  app.post('/api/control-statement/entry', middleware, permission, async (req, res) => {
    try {
      const body = req.body || {};
      const anchor = cleanText(body.anchorName, 160);
      const distributor = cleanText(body.distributorName, 200);
      const year = Number(body.year), month = Number(body.month);
      const entryDate = cleanText(body.entryDate, 10);
      const region = cleanText(body.region, 100), area = cleanText(body.area, 120), anchorZone = cleanText(body.anchorZone, 120);
      const mode = body.mode === 'group' ? 'group' : 'sku';
      const openingMode = body.openingMode === 'manual' ? 'manual' : 'automatic';
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (!anchor || !distributor || !/^\d{4}-\d{2}-\d{2}$/.test(entryDate) ||
          !Number.isInteger(year) || year < 2000 || year > 2100 ||
          !Number.isInteger(month) || month < 1 || month > 12 ||
          rows.length < 1 || rows.length > MAX_ROWS || (entryDate && (Number(entryDate.slice(0,4)) !== year || Number(entryDate.slice(5,7)) !== month))) {
        return res.status(400).json({ error: 'Entry details are incomplete or exceed the row limit.' });
      }
      if (req.isProtectedSuperAdmin !== true && !rowMatchesScopes({ REGION: region, Area: area, AnchorZoneName: anchorZone }, req.dataScopes)) return res.status(403).json({ error: 'This Anchor is outside your assigned data scope.' });
      const safeRows = rows.map((r, index) => ({
        key: cleanText(r.key, 220),
        skuCode: cleanText(r.skuCode, 80),
        skuGroup: cleanText(r.skuGroup, 120),
        mrp: numeric(r.mrp, 'MRP'),
        description: cleanText(r.description, 300),
        primarySales: numeric(r.primarySales, 'Primary Sales', true),
        openingStock: numeric(r.openingStock, 'Opening Stock'),
        closingStock: numeric(r.closingStock, 'Closing Stock')
      }));
      if (safeRows.some(r => !r.key)) return res.status(400).json({ error: 'Every row must have a valid SKU or SKU Group key.' });
      const snapshot = {
        mode, openingMode, rows: safeRows,
        totals: safeRows.reduce((a, r) => ({
          openingStock: a.openingStock + r.openingStock,
          primarySales: a.primarySales + r.primarySales,
          closingStock: a.closingStock + r.closingStock
        }), { openingStock: 0, primarySales: 0, closingStock: 0 })
      };
      const client = await req.controlPool.connect();
      let saved;
      try {
        await client.query('BEGIN');
        const result = await client.query(
          `INSERT INTO control_statement_entries
            (anchor_name, distributor_name, period_year, period_month, entry_date,
             entry_mode, opening_mode, snapshot_data, created_by, region, area, anchor_zone)
           VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8::jsonb,$9,$10,$11,$12)
           RETURNING id, created_at`,
          [anchor, distributor, year, month, entryDate, mode, openingMode,
           JSON.stringify(snapshot), req.accessUser.employeeId, region, area, anchorZone]
        );
        saved = result.rows[0];
        await client.query(
          `INSERT INTO control_statement_audit (entry_id, actor_employee_id, action, details_json)
           VALUES ($1,$2,'CREATE_SNAPSHOT',$3::jsonb)`,
          [saved.id, req.accessUser.employeeId, JSON.stringify({ anchor, year, month, entryDate, rowCount: safeRows.length })]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      res.status(201).json({ success: true, id: saved.id, savedAt: saved.created_at });
    } catch (error) {
      console.error('CONTROL STATEMENT save failed:', error.message);
      res.status(400).json({ error: error.message === 'Invalid MRP' || error.message.startsWith('Invalid ') ? error.message : 'Unable to save weekly snapshot.' });
    }
  });
}
module.exports = { mountControlStatementRoutes };
