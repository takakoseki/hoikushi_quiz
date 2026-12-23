// アドホック調査：Search Console・GA4 から指定した切り口のデータを取得し、メールで送る。
//
// 使い方（GitHub Actions「アドホック調査」→ Run workflow）
//   kind   : 調査の種類（下の RECIPES のキー）
//   target : 調査対象（種類ごとに意味が異なる。各レシピのコメント参照）
//   days   : 集計日数（既定90）。終端はデータ確定を待つため3日前
//   limit  : 表の最大行数（既定30）
//
// 運営数値は公開リポジトリに残さない方針のため（CLAUDE.md ルール55）、結果はメールだけで送る。
// 公開リポジトリの Actions ログは誰でも見られるため、ログには数値を一切出さない。
// 新しい切り口が必要になったら RECIPES に関数を1つ追加し、ワークフローの kind の選択肢にも足す。
const { google } = require('googleapis');
const nodemailer = require('nodemailer');

const env = process.env;
const SITE_ORIGIN = 'https://hoikushi-quiz.com';
const KIND = (env.ADHOC_KIND || '').trim();
const TARGET = (env.ADHOC_TARGET || '').trim();
const DAYS = clamp(parseInt(env.ADHOC_DAYS || '90', 10), 1, 480, 90);   // GSC の保持期間は16か月
const LIMIT = clamp(parseInt(env.ADHOC_LIMIT || '30', 10), 1, 200, 30);

function clamp(n, lo, hi, fallback) {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}
function dateStr(daysAgo) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}
// GSC は2〜3日、GA4 は1〜2日データ確定に要するため、3日前を終端にする（週次レポートと同じ）
const END = dateStr(3);
const START = dateStr(3 + DAYS - 1);

// ---- 表示用 ----
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pct = (v) => (v * 100).toFixed(1) + '%';
const pos = (v) => v.toFixed(1) + '位';
const dur = (sec) => { const s = Math.round(sec); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const shortUrl = (u) => u.replace(SITE_ORIGIN, '') || '/';

function table(headers, rows, emptyMsg) {
  const th = headers.map((h) => `<th style="padding:4px 8px;background:#f0f0f0;">${esc(h)}</th>`).join('');
  if (rows.length === 0) {
    // 0件でも表を消さず、該当なしと明示する（ルール43）
    return `<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;"><tr>${th}</tr>`
      + `<tr><td colspan="${headers.length}" style="padding:4px 8px;">${esc(emptyMsg)}</td></tr></table>`;
  }
  const body = rows.map((r) => '<tr>' + r.map((v, i) =>
    `<td style="padding:4px 8px;${i === 0 ? '' : 'text-align:right;'}">${esc(v)}</td>`).join('') + '</tr>').join('');
  return `<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;"><tr>${th}</tr>${body}</table>`;
}
const failed = (what, e) => `<p style="color:#b00;">${esc(what)}を取得できませんでした：${esc(e.message || e)}</p>`;

// 「kodomo-hoken」「/flashcard/kodomo-hoken/」「https://…」「top」のどれでも受け付ける
function toPath(s) {
  s = s.trim();
  if (!s) return null;
  if (/^https?:\/\//.test(s)) return new URL(s).pathname;
  if (s === 'top') return '/flashcard/';
  if (s.startsWith('/')) return s.endsWith('/') || /\.[a-z]+$/.test(s) ? s : s + '/';
  return '/flashcard/' + s.replace(/\/$/, '') + '/';
}

// ---- API ----
async function gscRows(auth, requestBody) {
  const webmasters = google.webmasters({ version: 'v3', auth });
  const res = await webmasters.searchanalytics.query({
    siteUrl: env.GSC_SITE_URL,
    requestBody: { startDate: START, endDate: END, ...requestBody },
  });
  return res.data.rows || [];
}
const gscFilter = (dimension, operator, expression) =>
  ({ dimensionFilterGroups: [{ filters: [{ dimension, operator, expression }] }] });

async function ga4Rows(auth, requestBody) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  const res = await analyticsdata.properties.runReport({
    property: `properties/${env.GA4_PROPERTY_ID}`,
    requestBody: { dateRanges: [{ startDate: START, endDate: END }], ...requestBody },
  });
  return res.data.rows || [];
}

// ---- クイズの利用状況（ga4-quiz）の集計。API を呼ばないので、ダミーのデータで表示を確かめられる ----
const SUBJECT_LABEL = { all: '全科目' };
const QUIZ_MODE_LABEL = { normal: '通常', review: '復習' };
const SCORE_BANDS = ['0-49', '50-79', '80-100'];   // app.js の scoreBand と同じ値
const dimVal = (r, i) => r.dimensionValues[i].value;
const metVal = (r, i) => parseFloat(r.metricValues[i].value);
const share = (n, total) => (total > 0 ? pct(n / total) : '–');

// target を GA4 のランディングページの値の一覧にする（all は絞り込みなし。GA4 の値は末尾に「/」が付かない）
function quizLandingTargets(target) {
  if (!target || target === 'all') return [];
  return target.split(',').map((t) => t.trim()).filter(Boolean)
    .map((t) => (t === '(not set)' ? t : toPath(t).replace(/(.)\/+$/, '$1')));
}

// 入口のページごとに、全セッションと、クイズを始めた・解き終えたセッションの数を並べる。最後に合計の行を足す
function quizLandingTable(allRows, startRows, completeRows, limit) {
  const byPage = (rows) => new Map(rows.map((r) => [dimVal(r, 0), metVal(r, 0)]));
  const starts = byPage(startRows);
  const completes = byPage(completeRows);
  const list = allRows
    .map((r) => ({ page: dimVal(r, 0), all: metVal(r, 0), start: starts.get(dimVal(r, 0)) || 0, complete: completes.get(dimVal(r, 0)) || 0 }))
    .sort((a, b) => b.all - a.all);
  if (list.length === 0) return [];
  const sum = (key) => list.reduce((n, x) => n + x[key], 0);
  const line = (x) => [x.page, x.all, x.start, share(x.start, x.all), x.complete, share(x.complete, x.all)];
  return [...list.slice(0, limit).map(line),
    line({ page: `合計（${list.length}ページ）`, all: sum('all'), start: sum('start'), complete: sum('complete') })];
}

// イベント名 × 科目 × 出題の種類 × 正答率の帯の回数を、科目 × 出題の種類ごとにまとめる
function quizSubjectGroups(rows) {
  const groups = new Map();
  for (const r of rows) {
    const [event, subject, mode, band] = [0, 1, 2, 3].map((i) => dimVal(r, i));
    const key = subject + '|' + mode;
    if (!groups.has(key)) {
      groups.set(key, { subject: SUBJECT_LABEL[subject] || subject, mode: QUIZ_MODE_LABEL[mode] || mode, start: 0, complete: 0, bands: {} });
    }
    const g = groups.get(key);
    if (event === 'quiz_start') g.start += metVal(r, 0);
    if (event === 'quiz_complete') {
      g.complete += metVal(r, 0);
      g.bands[band] = (g.bands[band] || 0) + metVal(r, 0);
    }
  }
  return [...groups.values()].sort((a, b) => b.start - a.start || b.complete - a.complete);
}
const quizCountTable = (groups) => groups.map((g) => [g.subject, g.mode, g.start, g.complete, share(g.complete, g.start)]);
// 帯の割合は、帯が分かっている回数を分母にする（カスタム定義の登録前の分は帯が「(not set)」になるため、別の列に出す）
function quizBandTable(groups) {
  return groups.filter((g) => g.complete > 0).map((g) => {
    const known = SCORE_BANDS.reduce((n, b) => n + (g.bands[b] || 0), 0);
    return [g.subject, g.mode, ...SCORE_BANDS.map((b) => `${g.bands[b] || 0}（${share(g.bands[b] || 0, known)}）`), g.complete - known];
  });
}

// ---- 調査の種類 ----
const RECIPES = {
  // target: ページ（カンマ区切り）。例「kodomo-hoken,shokuji-eiyou」「top」
  // ページごとに、合計・検索語別の成績・URL検査（登録状態と Google が選んだ正規URL）を出す
  'gsc-pages': {
    label: 'ページ別の検索成績とURL検査',
    async run(auth) {
      const paths = TARGET.split(',').map(toPath).filter(Boolean);
      if (paths.length === 0) throw new Error('target にページを指定してください（例: kodomo-hoken,shokuji-eiyou）');
      const searchconsole = google.searchconsole({ version: 'v1', auth });
      let html = '';
      for (const p of paths) {
        const url = SITE_ORIGIN + p;
        html += `<h3>${esc(p)}</h3>`;

        try {
          const [t] = await gscRows(auth, gscFilter('page', 'equals', url));
          html += t
            ? `<p>合計：表示 ${t.impressions} 回／クリック ${t.clicks}／CTR ${pct(t.ctr)}／平均 ${pos(t.position)}</p>`
            : '<p>合計：この期間の表示はありません。</p>';
        } catch (e) { html += failed('合計', e); }

        try {
          const rows = (await gscRows(auth, { dimensions: ['query'], rowLimit: 1000, ...gscFilter('page', 'equals', url) }))
            .sort((a, b) => b.impressions - a.impressions).slice(0, LIMIT);
          html += '<p><strong>検索語別（表示回数の多い順）</strong></p>'
            + table(['検索語', '表示回数', 'クリック', 'CTR', '平均順位'],
              rows.map((r) => [r.keys[0], r.impressions, r.clicks, pct(r.ctr), pos(r.position)]),
              'この期間に表示された検索語はありません。');
        } catch (e) { html += failed('検索語別の成績', e); }

        try {
          const res = await searchconsole.urlInspection.index.inspect({
            requestBody: { inspectionUrl: url, siteUrl: env.GSC_SITE_URL, languageCode: 'ja-JP' },
          });
          const s = (res.data.inspectionResult || {}).indexStatusResult || {};
          const same = s.googleCanonical && s.userCanonical && s.googleCanonical === s.userCanonical;
          html += '<p><strong>URL検査</strong></p>' + table(['項目', '結果'], [
            ['判定', s.verdict || '–'],
            ['登録の状態', s.coverageState || '–'],
            ['Google が選択した正規URL', s.googleCanonical || '–'],
            ['サイトで指定した正規URL', s.userCanonical || '–'],
            ['正規URLの一致', s.googleCanonical ? (same ? '一致' : '⚠️ 不一致') : '–'],
            ['最終クロール', s.lastCrawlTime || '–'],
            ['取得の状態', s.pageFetchState || '–'],
          ], '–');
        } catch (e) { html += failed('URL検査の結果', e); }
      }
      return html;
    },
  },

  // target: 検索語に含まれる文字。例「子どもの保健」
  // その文字を含む検索語ごとに、どのページが何位で表示されているかを出す（ページの取り合いの確認）
  'gsc-query': {
    label: '検索語ごとの表示ページ',
    async run(auth) {
      if (!TARGET) throw new Error('target に検索語に含まれる文字を指定してください（例: 子どもの保健）');
      const rows = (await gscRows(auth, { dimensions: ['query', 'page'], rowLimit: 1000, ...gscFilter('query', 'contains', TARGET) }))
        .sort((a, b) => b.impressions - a.impressions).slice(0, LIMIT);
      return table(['検索語', 'ページ', '表示回数', 'クリック', '平均順位'],
        rows.map((r) => [r.keys[0], shortUrl(r.keys[1]), r.impressions, r.clicks, pos(r.position)]),
        `「${TARGET}」を含む検索語での表示はありません。`);
    },
  },

  // target: GA4 のイベント名。例「promo_view」「affiliate_click」
  // ページ別と、訴求の案件×設置場所別のイベント数を出す
  'ga4-event': {
    label: 'GA4 イベントの内訳',
    async run(auth) {
      if (!TARGET) throw new Error('target にイベント名を指定してください（例: promo_view）');
      const filter = { dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { value: TARGET } } } };
      const order = { orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }], limit: LIMIT };
      let html = '';
      try {
        const rows = await ga4Rows(auth, { dimensions: [{ name: 'pagePath' }], metrics: [{ name: 'eventCount' }], ...filter, ...order });
        html += '<p><strong>ページ別</strong></p>' + table(['ページ', '回数'],
          rows.map((r) => [r.dimensionValues[0].value, r.metricValues[0].value]), `「${TARGET}」の記録はありません。`);
      } catch (e) { html += failed('ページ別の回数', e); }
      try {
        const rows = await ga4Rows(auth, {
          dimensions: [{ name: 'customEvent:promo_id' }, { name: 'customEvent:placement' }],
          metrics: [{ name: 'eventCount' }], ...filter, ...order,
        });
        html += '<p><strong>案件 × 設置場所別</strong>（訴求のイベントのみ意味を持つ）</p>' + table(['案件', '設置場所', '回数'],
          rows.map((r) => [r.dimensionValues[0].value, r.dimensionValues[1].value, r.metricValues[0].value]), '記録はありません。');
      } catch (e) { html += failed('案件×設置場所別の回数', e); }
      return html;
    },
  },

  // target: ページのパスに含まれる文字。例「/flashcard/」「kodomo-hoken」
  // ページごとのセッション・PV・直帰率・滞在時間・エンゲージメント率を出す
  'ga4-pages': {
    label: 'GA4 ページ別の利用状況',
    async run(auth) {
      const rows = await ga4Rows(auth, {
        dimensions: [{ name: 'pagePath' }],
        metrics: [{ name: 'sessions' }, { name: 'screenPageViews' }, { name: 'bounceRate' },
          { name: 'averageSessionDuration' }, { name: 'engagementRate' }],
        dimensionFilter: { filter: { fieldName: 'pagePath', stringFilter: { matchType: 'CONTAINS', value: TARGET || '/' } } },
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: LIMIT,
      });
      return table(['ページ', 'セッション', 'PV', '直帰率', '平均滞在', 'エンゲージメント率'],
        rows.map((r) => {
          const m = r.metricValues.map((v) => parseFloat(v.value));
          return [r.dimensionValues[0].value, m[0], m[1], pct(m[2]), dur(m[3]), pct(m[4])];
        }), `パスに「${TARGET}」を含むページの記録はありません。`);
    },
  },

  // target: ランディングページの値（完全一致）。例「(not set)」「/flashcard/jitsugi」
  // GA4 のランディングページの値は末尾に「/」が付かない（例 /flashcard/jitsugi）ため、末尾の「/」は外して照合する
  // そのページから始まったセッションを、日付・参照元・デバイス・ブラウザ・ホスト名・新規/リピーター別に分け、
  // 全セッションに占める割合と並べて出す。セッション中に記録されたイベントの内訳も出す。
  // ランディングページが「(not set)」のセッション（ページの表示より前に別のイベントで始まったセッション）の正体を切り分けるために使う
  'ga4-landing': {
    label: 'GA4 ランディングページ別の内訳',
    async run(auth) {
      if (!TARGET) throw new Error('target にランディングページを指定してください（例: (not set)）');
      const landing = TARGET.length > 1 && TARGET.startsWith('/') ? TARGET.replace(/\/+$/, '') : TARGET;
      const filter = { dimensionFilter: { filter: { fieldName: 'landingPage', stringFilter: { matchType: 'EXACT', value: landing } } } };
      const num = (r, i) => parseFloat(r.metricValues[i].value);
      const fmtDate = (v) => /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}` : v;
      let html = '';

      try {
        const metrics = [{ name: 'sessions' }, { name: 'engagementRate' }];
        const [[hit], [all]] = await Promise.all([ga4Rows(auth, { metrics, ...filter }), ga4Rows(auth, { metrics })]);
        html += hit
          ? `<p>合計：セッション ${num(hit, 0)}（全セッション ${all ? num(all, 0) : '–'} のうち ${all ? pct(num(hit, 0) / num(all, 0)) : '–'}）／エンゲージメント率 ${pct(num(hit, 1))}（全体 ${all ? pct(num(all, 1)) : '–'}）</p>`
          : `<p>合計：ランディングページが「${esc(landing)}」のセッションはありません。</p>`;
      } catch (e) { html += failed('合計', e); }

      const BREAKDOWNS = [
        ['date', '日付'], ['sessionSourceMedium', '参照元 / メディア'], ['deviceCategory', 'デバイス'],
        ['browser', 'ブラウザ'], ['hostName', 'ホスト名'], ['newVsReturning', '新規 / リピーター'],
      ];
      for (const [dim, label] of BREAKDOWNS) {
        try {
          const req = { dimensions: [{ name: dim }], metrics: [{ name: 'sessions' }, { name: 'engagementRate' }] };
          const order = dim === 'date'
            ? { orderBys: [{ dimension: { dimensionName: 'date' }, desc: true }], limit: LIMIT }
            : { orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: LIMIT };
          const [hit, all] = await Promise.all([
            ga4Rows(auth, { ...req, ...filter, ...order }),
            ga4Rows(auth, { ...req, limit: 1000 }),
          ]);
          const total = new Map(all.map((r) => [r.dimensionValues[0].value, num(r, 0)]));
          html += `<p><strong>${esc(label)}別</strong>（「全セッション」はランディングページを問わない同じ区分のセッション数）</p>`
            + table([label, 'セッション', 'エンゲージメント率', '全セッション', '割合'],
              hit.map((r) => {
                const v = r.dimensionValues[0].value;
                const s = num(r, 0);
                const t = total.get(v) || 0;
                return [dim === 'date' ? fmtDate(v) : v, s, pct(num(r, 1)), t, t ? pct(s / t) : '–'];
              }), `ランディングページが「${landing}」のセッションはありません。`);
        } catch (e) { html += failed(`${label}別の内訳`, e); }
      }

      try {
        const rows = await ga4Rows(auth, {
          dimensions: [{ name: 'eventName' }], metrics: [{ name: 'eventCount' }], ...filter,
          orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }], limit: LIMIT,
        });
        html += '<p><strong>セッション中のイベント</strong>（page_view が少なければ、ページの表示を伴わずに始まったセッション）</p>'
          + table(['イベント名', '回数'], rows.map((r) => [r.dimensionValues[0].value, r.metricValues[0].value]),
            `ランディングページが「${landing}」のセッションにイベントの記録はありません。`);
      } catch (e) { html += failed('イベントの内訳', e); }
      return html;
    },
  },

  // target: 入口のページ（カンマ区切り）。例「hoiku-genri,top」「(not set)」。すべてのページなら「all」
  // クイズの計測（app.js の quiz_start・quiz_complete。2026-12-14 から）を使って、
  // 入口のページごとに、クイズを始めたセッションの数と割合を出す（すべての流入と、検索からの流入）。
  // あわせて、科目 × 出題の種類ごとの回数と、正答率の帯の内訳を出す
  'ga4-quiz': {
    label: 'GA4 クイズの利用状況',
    async run(auth) {
      const landings = quizLandingTargets(TARGET);
      const one = (fieldName, value) => ({ filter: { fieldName, stringFilter: { matchType: 'EXACT', value } } });
      const byLanding = landings.length ? { filter: { fieldName: 'landingPage', inListFilter: { values: landings } } } : null;
      const where = (...conds) => {
        const expressions = conds.filter(Boolean);
        return expressions.length ? { dimensionFilter: { andGroup: { expressions } } } : {};
      };
      let html = '';

      const headers = ['入口のページ', 'セッション', 'クイズを始めた', '割合', '最後まで解いた', '割合'];
      const SCOPES = [['すべての流入', null], ['検索からの流入', one('sessionDefaultChannelGroup', 'Organic Search')]];
      for (const [label, scope] of SCOPES) {
        try {
          const req = { dimensions: [{ name: 'landingPage' }], metrics: [{ name: 'sessions' }], limit: 1000 };
          const [all, starts, completes] = await Promise.all([
            ga4Rows(auth, { ...req, ...where(byLanding, scope) }),
            ga4Rows(auth, { ...req, ...where(byLanding, scope, one('eventName', 'quiz_start')) }),
            ga4Rows(auth, { ...req, ...where(byLanding, scope, one('eventName', 'quiz_complete')) }),
          ]);
          html += `<p><strong>入口のページ別のセッション（${esc(label)}）</strong></p>`
            + table(headers, quizLandingTable(all, starts, completes, LIMIT), 'この条件のセッションはありません。');
        } catch (e) { html += failed(`入口のページ別のセッション（${label}）`, e); }
      }
      html += '<p style="font-size:12px;color:#555;">割合は、どちらも入口のページの全セッションに対するもの。'
        + '入口が (not set) のセッションは、ページの表示がなく、開いたままのタブに戻ったときに数えられたもの。前のセッションで始めたクイズの続きを解き終えることがあるため、「最後まで解いた」が「始めた」を上回ることがある。</p>';

      try {
        const rows = await ga4Rows(auth, {
          dimensions: [{ name: 'eventName' }, { name: 'customEvent:subject' }, { name: 'customEvent:quiz_mode' }, { name: 'customEvent:score_band' }],
          metrics: [{ name: 'eventCount' }], limit: 1000,
          ...where(byLanding, { filter: { fieldName: 'eventName', inListFilter: { values: ['quiz_start', 'quiz_complete'] } } }),
        });
        const groups = quizSubjectGroups(rows);
        html += '<p><strong>科目 × 出題の種類別の回数</strong></p>'
          + table(['科目', '出題の種類', '始めた', '最後まで解いた', '解き終えた割合'], quizCountTable(groups), 'クイズの記録はありません。')
          + '<p><strong>正答率の帯の内訳（最後まで解いた回数）</strong></p>'
          + table(['科目', '出題の種類', '0〜49%', '50〜79%', '80%以上', '帯が不明'], quizBandTable(groups), '最後まで解いた記録はありません。')
          + '<p style="font-size:12px;color:#555;">復習は全科目の間違えた問題から出題するため、科目は「全科目」になる。'
          + 'クイズの計測は 2026-12-14 から。出題の種類と正答率の帯は 2026-12-17 に GA4 のカスタム定義へ登録したため、それより前の分は (not set)・「帯が不明」になる。</p>';
      } catch (e) { html += failed('科目 × 出題の種類別の回数', e); }
      return html;
    },
  },
};

async function main() {
  const recipe = RECIPES[KIND];
  if (!recipe) throw new Error(`kind が不正です: ${KIND}（${Object.keys(RECIPES).join(' / ')}）`);

  const auth = new google.auth.OAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: env.GOOGLE_REFRESH_TOKEN });

  const body = await recipe.run(auth);
  const today = new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' });
  const html = `
<h2>🔎 アドホック調査：${esc(recipe.label)}</h2>
<p style="font-size:13px;color:#555;">種類：${esc(KIND)}／対象：${esc(TARGET || '（指定なし）')}／集計期間：${START} 〜 ${END}（${DAYS}日間）／最大 ${LIMIT} 行</p>
${body}
<hr>
<p style="font-size:12px;color:#666;">この調査結果はメールのみで配信しています（運営数値を公開リポジトリに残さないため）。</p>`;

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 587, secure: false,
    auth: { user: env.NOTIFY_GMAIL_USER, pass: env.NOTIFY_GMAIL_APP_PASSWORD },
  });
  await transporter.sendMail({
    from: env.NOTIFY_GMAIL_USER,
    to: env.NOTIFY_EMAIL_TO,
    subject: `🔎【アドホック調査】${recipe.label}：${TARGET || '指定なし'}（${today}）`,
    html,
  });
  // 数値はログに出さない（公開リポジトリのログは誰でも見られる）
  console.log(`✅ 調査メールを送信しました（${KIND}）`);
}

// 直接実行したときだけ調査を動かす（require して集計の関数をダミーのデータで確かめるときは、メールを送らない）
if (require.main === module) {
  main().catch((err) => {
    console.error('❌ 調査に失敗しました:', err.message);
    process.exit(1);
  });
}

module.exports = { RECIPES, quizLandingTargets, quizLandingTable, quizSubjectGroups, quizCountTable, quizBandTable };
