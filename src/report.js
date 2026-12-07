// Output rendering: aligned table, CSV, Markdown and JSON.
const ANSI = {
  reset: '\u001b[0m',
  dim: '\u001b[2m',
  bold: '\u001b[1m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
};

const COLORS = {
  defasado: ANSI.yellow,
  atualizado: ANSI.green,
  'à frente': ANSI.cyan,
  'sem referência': ANSI.dim,
};

/** Terminal display width (CJK and fullwidth chars count as 2). */
export function displayWidth(str) {
  let width = 0;
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

function truncate(str, max) {
  const text = String(str);
  if (displayWidth(text) <= max) return text;
  let out = '';
  let width = 0;
  for (const ch of text) {
    const w = displayWidth(ch);
    if (width + w > max - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

function pad(str, width) {
  const diff = width - displayWidth(str);
  return diff > 0 ? str + ' '.repeat(diff) : str;
}

function colorize(text, color, enabled) {
  return enabled && color ? `${color}${text}${ANSI.reset}` : text;
}

export function renderTable(rows, { wide = false, color = true } = {}) {
  if (!rows.length) return 'Nenhum pacote para mostrar.';

  const columns = [
    { key: 'pkg', title: 'PACOTE', max: wide ? 60 : 34 },
    { key: 'name', title: 'APP', max: wide ? 34 : 22 },
    { key: 'installed', title: 'INSTALADO', max: 18 },
    { key: 'published', title: 'PUBLICADO', max: 18 },
    { key: 'region', title: 'REGIÃO', max: 7 },
    { key: 'status', title: 'SITUAÇÃO', max: 14 },
    { key: 'note', title: 'NOTA', max: wide ? 28 : 20 },
  ];

  const cells = rows.map((row) => ({
    ...row,
    name: row.name || '—',
    installed: row.installed || '—',
    published: row.published || '—',
    region: row.region || '—',
    note: row.note || '',
  }));

  const widths = columns.map((col) =>
    Math.max(
      displayWidth(col.title),
      ...cells.map((cell) => displayWidth(truncate(cell[col.key] ?? '', col.max))),
    ),
  );

  const header = columns
    .map((col, i) => colorize(pad(col.title, widths[i]), ANSI.bold, color))
    .join('  ');
  const sep = widths.map((w) => '─'.repeat(w)).join('  ');

  const lines = [header, colorize(sep, ANSI.dim, color)];
  for (const cell of cells) {
    const line = columns
      .map((col, i) => {
        const raw = truncate(String(cell[col.key] ?? ''), col.max);
        const tint = col.key === 'status' ? COLORS[cell.status] : null;
        return colorize(pad(raw, widths[i]), tint, color);
      })
      .join('  ')
      .replace(/\s+$/, '');
    lines.push(line);
  }
  return lines.join('\n');
}

function csvEscape(value) {
  const text = value == null ? '' : String(value);
  return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_COLUMNS = ['pkg', 'name', 'installed', 'installedCode', 'published', 'publishedDate', 'region', 'source', 'scope', 'status', 'note', 'url'];

export function renderCsv(rows) {
  const head = CSV_COLUMNS.join(',');
  const body = rows.map((row) => CSV_COLUMNS.map((k) => csvEscape(row[k])).join(',')).join('\n');
  return `${head}\n${body}\n`;
}

export function renderMarkdown(rows, meta = {}) {
  const lines = [];
  const title = meta.title || 'Apps de sistema OPPO/ColorOS';
  lines.push(`# ${title}`, '');
  if (meta.model || meta.coloros) {
    const bits = [meta.model, meta.coloros && `ColorOS ${meta.coloros}`, meta.android && `Android ${meta.android}`, meta.region && `região ${meta.region}`]
      .filter(Boolean)
      .join(' · ');
    lines.push(`**Aparelho:** ${bits}`, '');
  }
  if (meta.generatedAt) lines.push(`Gerado em ${meta.generatedAt}`, '');
  lines.push('| Pacote | App | Instalado | Publicado | Região | Situação | Escopo | Fonte |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of rows) {
    lines.push(
      `| \`${row.pkg}\` | ${row.name || '—'} | ${row.installed || '—'} | ${
        row.published ? `[${row.published}](${row.url || '#'})` : '—'
      } | ${row.region || '—'} | ${row.status}${row.note ? ` (${row.note})` : ''} | ${row.scope || '—'} | ${row.source || '—'} |`,
    );
  }
  const counts = rows.reduce((acc, row) => {
    acc[row.status] = (acc[row.status] || 0) + 1;
    return acc;
  }, {});
  lines.push('', `Totais: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  return lines.join('\n');
}

export function renderJson(rows, meta = {}) {
  const counts = rows.reduce((acc, row) => {
    acc[row.status] = (acc[row.status] || 0) + 1;
    return acc;
  }, {});
  return `${JSON.stringify({ meta: { ...meta, counts }, rows }, null, 2)}\n`;
}
