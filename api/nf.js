/* =========================================================
   /api/nf — verifica o Número Funcional (NF) na planilha de militares
   e devolve SOMENTE o nome (e posto/graduação, se houver) daquele NF.
   A planilha inteira nunca é enviada ao navegador.

   CONFIGURAÇÃO (Vercel → Project → Settings → Environment Variables):
     PLANILHA_NF_URL    (obrigatória) link da planilha Google. Aceita:
                        • link normal  .../spreadsheets/d/<ID>/edit#gid=<GID>
                          (planilha compartilhada como "Qualquer pessoa com o link: leitor")
                        • link "Publicar na Web" em CSV  .../pub?output=csv
                        • qualquer URL que devolva CSV
     PLANILHA_COL_NF    (opcional) nome exato da coluna do NF       — padrão: detecta "NF", "Nº Funcional"...
     PLANILHA_COL_NOME  (opcional) nome exato da coluna do nome     — padrão: detecta "Nome completo"/"Nome"
     PLANILHA_COL_POSTO (opcional) nome exato da coluna posto/grad. — padrão: detecta "Posto", "Graduação"
   O link fica só na Vercel: NÃO coloque no código (o repositório é público).
   ========================================================= */

const CACHE_MS = 5 * 60 * 1000;      // relê a planilha a cada 5 min
const RATE_MAX = 20, RATE_WIN = 60 * 1000;   // 20 consultas/min por IP

let cache = { at: 0, map: null, src: '' };
const hits = new Map();

function normNF(s) {
  return String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^0+(?=.)/, '');
}
function normHeader(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z0-9/ ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function toCsvUrl(u) {
  u = String(u || '').trim();
  if (/output=csv|format=csv|tqx=out:csv/i.test(u)) return u;
  if (/\/spreadsheets\/d\/e\//.test(u)) {               // "Publicar na Web"
    const gid = (u.match(/[#&?]gid=(\d+)/) || [])[1];
    const base = u.replace(/\/pub(html)?(\?.*|#.*)?$/, '/pub');
    return base + '?output=csv' + (gid ? '&gid=' + gid : '');
  }
  const id = (u.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/) || [])[1];
  if (id) {
    const gid = (u.match(/[#&?]gid=(\d+)/) || [])[1];
    return 'https://docs.google.com/spreadsheets/d/' + id + '/export?format=csv' + (gid ? '&gid=' + gid : '');
  }
  return u;
}

/* CSV com aspas, vírgula ou ponto e vírgula */
function parseCsv(text) {
  text = String(text).replace(/^﻿/, '');
  const head = text.split(/\r?\n/).slice(0, 15).join('\n');   // pode haver títulos acima da tabela
  const sep = (head.split(';').length > head.split(',').length) ? ';' : ',';
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function findCol(headers, envName, tests) {
  const wanted = process.env[envName];
  if (wanted) {
    const w = normHeader(wanted);
    const i = headers.findIndex(h => h === w);
    return i;
  }
  for (const t of tests) {
    const i = headers.findIndex(t);
    if (i >= 0) return i;
  }
  return -1;
}

function buildMap(rows) {
  // o cabeçalho pode não estar na 1ª linha (títulos acima da tabela): procura nas 15 primeiras
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const h = rows[r].map(normHeader);
    const iNF = findCol(h, 'PLANILHA_COL_NF', [
      x => x === 'NF', x => /^N F$/.test(x), x => /NUMERO FUNCIONAL|^NO? FUNCIONAL$|^FUNCIONAL$/.test(x),
      x => /^MATRICULA/.test(x),
    ]);
    const iNome = findCol(h, 'PLANILHA_COL_NOME', [
      x => x === 'NOME COMPLETO', x => x === 'NOME', x => /^NOME/.test(x) && !/GUERRA/.test(x),
    ]);
    if (iNF < 0 || iNome < 0) continue;
    const iPosto = findCol(h, 'PLANILHA_COL_POSTO', [
      x => /^POSTO?\b/.test(x), x => /^POST ?\/ ?GRAD/.test(x), x => /GRADUACAO/.test(x), x => x === 'P/G' || x === 'PG',
    ]);
    const map = new Map();
    for (let k = r + 1; k < rows.length; k++) {
      const row = rows[k];
      const nf = normNF(row[iNF]);
      const nome = String(row[iNome] || '').trim().replace(/\s+/g, ' ');
      if (!nf || !nome) continue;
      map.set(nf, { nf: String(row[iNF]).trim(), nome, posto: iPosto >= 0 ? String(row[iPosto] || '').trim() : '' });
    }
    return map;
  }
  throw new Error('Colunas de NF e Nome não encontradas na planilha.');
}

async function loadMap(src) {
  if (cache.map && cache.src === src && Date.now() - cache.at < CACHE_MS) return cache.map;
  const resp = await fetch(toCsvUrl(src), { redirect: 'follow' });
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (!resp.ok || ct.includes('text/html')) {
    throw new Error('Planilha inacessível (HTTP ' + resp.status + '). Verifique se está compartilhada para leitura com o link.');
  }
  const map = buildMap(parseCsv(await resp.text()));
  cache = { at: Date.now(), map, src };
  return map;
}

function rateLimited(ip) {
  const now = Date.now();
  const e = hits.get(ip);
  if (!e || now - e.start > RATE_WIN) { hits.set(ip, { start: now, n: 1 }); return false; }
  e.n++;
  if (hits.size > 5000) hits.clear();
  return e.n > RATE_MAX;
}

async function readBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return {}; } }
    return req.body || {};
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { return {}; }
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'metodo' });

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '?';
  if (rateLimited(ip)) return send(res, 429, { ok: false, error: 'muitas_tentativas' });

  const src = process.env.PLANILHA_NF_URL;
  if (!src) return send(res, 503, { ok: false, error: 'nao_configurado' });

  const body = await readBody(req);
  const key = normNF(body && body.nf);
  if (!key || key.length > 20) return send(res, 400, { ok: false, error: 'nf_invalido' });

  let map;
  try { map = await loadMap(src); }
  catch (err) {
    console.error('[api/nf]', err.message);
    return send(res, 502, { ok: false, error: 'planilha_indisponivel' });
  }
  const rec = map.get(key);
  if (!rec) return send(res, 404, { ok: false, error: 'nf_nao_encontrado' });
  return send(res, 200, { ok: true, nf: rec.nf, nome: rec.nome, posto: rec.posto });
};
