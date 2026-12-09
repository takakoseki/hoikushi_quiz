'use strict';

const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');
const https = require('https');
const nodemailer = require('nodemailer');

// クロールと登録の状態を調べるページの一覧。sitemap.xml の loc と lastmod（ページを最後に変えた日）を使う。
// lastmod は .github/scripts/sitemap_lastmod.js で各ページの最終変更日に合わせている（CLAUDE.md ルール104・105）
const SITEMAP_PATH = path.join(__dirname, '..', '..', 'sitemap.xml');

const CLIENT_ID       = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET   = process.env.GOOGLE_CLIENT_SECRET;
const REFRESH_TOKEN   = process.env.GOOGLE_REFRESH_TOKEN;
const GSC_SITE_URL    = process.env.GSC_SITE_URL;
const GA4_PROPERTY_ID = process.env.GA4_PROPERTY_ID;
const GITHUB_TOKEN    = process.env.GITHUB_TOKEN;
const [REPO_OWNER, REPO_NAME] = (process.env.GITHUB_REPOSITORY || '/').split('/');

// SEOレポートの数値（セッション・クリック・アフィリエイトのクリック数・流入元など）は、
// 公開リポジトリのIssueに残すと誰でも閲覧できる。運営数値を公開しない方針のため、
// 既定ではIssueを作成せずメール通知のみとする。
// 再びIssueにも残したい場合は、ワークフローの env に CREATE_ISSUE: 'true' を追加する。
const CREATE_ISSUE = process.env.CREATE_ISSUE === 'true';

// ---- 目標値 ----
// アフィリエイト訴求の表示用ラベル（app.js の PROMOS / data-placement と対応）
const PROMO_LABEL = {
  music:  'オルコネ（音楽教室）',
  course: '四谷学院（保育士講座）',
  career: '転職サービス',
  rhythmic: '資格のオトキャン（リトミック講師資格）',
};
const PLACEMENT_LABEL = {
  top:      'トップページ',
  jisshu:   '保育実習理論ページ',
  result:   'クイズ結果画面',
  jitsugi:  '実技試験ページ',
  dokugaku: '独学ガイドページ',
  goukakugo: '合格後ページ',
};

// 科目名 → 科目ページのディレクトリ名。
// 「その科目のクエリを、科目ページとトップページのどちらが受けているか」を
// 判定するために使う（カニバリゼーションの検出）。
const SUBJECT_PAGES = {
  '保育原理':         'hoiku-genri',
  '教育原理':         'kyoiku-genri',
  '社会福祉':         'shakai-fukushi',
  '子ども家庭福祉':   'kodomo-katei-fukushi',
  '社会的養護':       'shakaiteki-yogo',
  '保育の心理学':     'hoiku-shinrigaku',
  '子どもの保健':     'kodomo-hoken',
  '子どもの食と栄養': 'shokuji-eiyou',
  '保育実習理論':     'jisshu-riron',
};

// 科目ページではない独立したテーマページ。
// 「🔀 科目クエリ」は9科目名との一致で抽出するためこれらを拾えない。
// どのクエリで表示されているかを個別に追うために定義する。
const THEME_PAGES = {
  jitsugi:  '実技試験の対策と選び方',
  dokugaku: '独学ガイド',
};

// ---- 目標 ----
// 実績や量（表示回数・クリック数・セッション数）の目標値は、運営数値にあたるため
// 公開リポジトリに書かない（CLAUDE.md ルール55）。ここには順位の基準と期限だけを書き、実績はメールにだけ出す。
// 試験後の閑散期は検索の量が季節で大きく減るため、量ではなく
// 「科目名で検索されたときに、科目ページが上位に出るか」を9科目それぞれで見る。
// 量の目標は、前期試験の日程が公式に発表されてから決める。
const GOAL = {
  label: '閑散期の目標',
  deadline: '2027-02-28',           // この日を過ぎたら「期限切れ」と表示する
  deadlineLabel: '2027年2月28日',
  maxPosition: 5,                   // 科目ページの平均順位（表示回数で重みづけ）がこの順位以内なら達成
  days: 90,                         // 集計日数。閑散期は1週間だと表示が少なすぎるため長めにとる
};

// 科目名と略称。科目ページが表示された検索語のうち、これらを含むものを「科目名の検索」とみなす。
// 検索語は科目ページに表示されたものに絞るため、「保健」のような短い略称でも他科目と混ざらない。
const SUBJECT_ALIASES = {
  '保育原理':         ['保育原理'],
  '教育原理':         ['教育原理'],
  '社会福祉':         ['社会福祉'],
  '子ども家庭福祉':   ['子ども家庭福祉', '家庭福祉'],
  '社会的養護':       ['社会的養護'],
  '保育の心理学':     ['保育の心理学', '心理学'],
  '子どもの保健':     ['子どもの保健', '保健'],
  '子どもの食と栄養': ['子どもの食と栄養', '食と栄養'],
  '保育実習理論':     ['保育実習理論', '実習理論'],
};

// 秒数を m:ss に整形する。先に四捨五入しないと 239.7秒 が「3:60」になる。
function fmtDuration(sec) {
  if (isNaN(sec)) return '–';
  const t = Math.round(sec);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

function dateStr(daysAgo) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().split('T')[0];
}

function diffLabel(current, prev) {
  if (prev === 0 && current === 0) return '–';
  if (prev === 0) return `▲${current}`;
  const diff = current - prev;
  const pct = Math.round(diff / prev * 100);
  if (diff > 0) return `▲${diff} (+${pct}%)`;
  if (diff < 0) return `▼${Math.abs(diff)} (${pct}%)`;
  return `→0 (0%)`;
}

// 前週の値を、同じページの行に添える（ランディングページ別・ページ別閲覧数・GSC のページ別）。
// これらの表は前週の値が載らず、分析のたびに前週のメールと並べて比べていたため（CLAUDE.md ルール125）。
// 前週の表に出ていないページは prev を null にし、表では「–」と出す。
function attachPrev(rows, prevRows, keyOf) {
  const prevMap = new Map(prevRows.map(r => [keyOf(r), r]));
  return rows.map(r => ({ ...r, prev: prevMap.get(keyOf(r)) || null }));
}

const fmtPct = (v) => (v === undefined || v === null || isNaN(v)) ? '–' : (v * 100).toFixed(1) + '%';

// 今週の値に前週の値を添える。列を増やすとスマホで表が横に広がるため、同じセルに入れる。
// HTML は前週を（ ）に入れて小さい字で下の行に、テキストは（ ）で後ろに付ける。
// 列の狭い表（ページ別閲覧数など）で折り返されないよう、前週の値は nowrap にする。
function withPrevHtml(curText, prevRow, fmt) {
  return `${curText}<br><span style="color:#888;font-size:12px;white-space:nowrap;">（${prevRow ? fmt(prevRow) : '–'}）</span>`;
}
function withPrevText(curText, prevRow, fmt) {
  return `${curText}（${prevRow ? fmt(prevRow) : '–'}）`;
}

// 前週の値の注記。前週の取得に失敗したときは「前週にないページ」と区別できるように書く（ルール43）
function prevNote(prevFetched, format) {
  if (!prevFetched) return '前週の値を取得できなかったため、前週はすべて「–」と出ています（前週にページがなかったという意味ではありません）。';
  return (format === 'html' ? '下の小さい字の（ ）内は前週の値。' : '（ ）内は前週の値。') + '前週の表に出ていないページは「–」。';
}

function shortUrl(url) {
  return url.replace(/^https?:\/\/[^/]+/, '') || '/';
}

// 目標の見出し。期限を過ぎたら、古い目標を現在の目標と取り違えないよう「期限切れ」と明示する
function goalHeading() {
  // sv-SE ロケールは YYYY-MM-DD 形式になるため、期限の文字列とそのまま比べられる
  const todayIso = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  const expired = todayIso > GOAL.deadline;
  return `${GOAL.label}（${GOAL.deadlineLabel}まで）${expired ? '【期限切れ：新しい目標を設定してください】' : ''}`;
}

// ---- クロールと登録の状態 ----
// 例題の追加などページを変えても、Google が読み直すまで検索での効果は出ない。
// 2026-11 に、例題を入れた3ページが1か月近く読み直されず、1ページは登録から外れていたことに、
// 効果の確認の日まで気づかなかったため、毎週のレポートで全ページの状態を見る（CLAUDE.md ルール104）。

const isoJst = (d) => new Date(d).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
// 日本時間の「YYYY-MM-DD HH:MM」（変更と同じ日に読まれたページで、時刻を比べられるようにする）
const jstDateTime = (d) => new Date(d).toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 16);
const daysBetween = (fromIso, toIso) => Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86400000);

function readSitemap(file = SITEMAP_PATH) {
  const xml = fs.readFileSync(file, 'utf8');
  return [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].map(([, block]) => ({
    loc: (block.match(/<loc>([^<]+)<\/loc>/) || [])[1],
    lastmod: (block.match(/<lastmod>([^<]+)<\/lastmod>/) || [])[1] || null,
  })).filter(p => p.loc);
}

// 1ページずつ URL検査を行う（URL検査の API は1日あたりの回数に上限があるため、まとめて投げない）
async function fetchCrawlStatus(auth, pages) {
  const searchconsole = google.searchconsole({ version: 'v1', auth });
  const rows = [];
  for (const p of pages) {
    try {
      const res = await searchconsole.urlInspection.index.inspect({
        requestBody: { inspectionUrl: p.loc, siteUrl: GSC_SITE_URL, languageCode: 'ja-JP' },
      });
      const s = (res.data.inspectionResult || {}).indexStatusResult || {};
      rows.push({
        path: shortUrl(p.loc),
        lastmod: p.lastmod,
        lastCrawl: s.lastCrawlTime ? isoJst(s.lastCrawlTime) : null,
        lastCrawlTime: s.lastCrawlTime ? jstDateTime(s.lastCrawlTime) : null,
        verdict: s.verdict || null,
        coverageState: s.coverageState || null,
        canonicalOk: !s.googleCanonical || !s.userCanonical || s.googleCanonical === s.userCanonical,
        error: false,
      });
    } catch (e) {
      console.error(`URL検査に失敗しました: ${shortUrl(p.loc)}: ${e.message}`);
      rows.push({ path: shortUrl(p.loc), lastmod: p.lastmod, error: true });
    }
  }
  return rows;
}

// 状態の判定。level が小さいほど対応が必要（表の並び順にも使う）
function classifyCrawl(row, todayIso) {
  if (row.error) return { level: 3, status: '❔ 取得できず' };
  if (row.verdict !== 'PASS') return { level: 0, status: '🔴 登録されていない' };
  if (!row.canonicalOk) return { level: 1, status: '⚠️ 正規URLが一致しない' };
  if (row.lastmod && (!row.lastCrawl || row.lastCrawl < row.lastmod)) {
    return { level: 1, status: `⚠️ 変更後にまだ読まれていない（変更から${daysBetween(row.lastmod, todayIso)}日）` };
  }
  // sitemap の更新日は日付だけのため、同じ日に読まれたときは、変更の前に読まれたのか後なのかが分からない
  // （2026-12-09、社会福祉ページは 11/29 12:48 に読まれ、ページの変更は同じ日の 18:45 だったが ✅ と出ていた）
  if (row.lastmod && row.lastCrawl === row.lastmod) {
    return { level: 1, status: '⚠️ 変更と同じ日に読まれた（変更の前か後か分からない）' };
  }
  return { level: 2, status: '✅ 変更後に読まれている' };
}

// レポートの欄（メールの HTML と、テキスト版の Markdown）を作る
function buildCrawlSection(rows, todayIso) {
  const items = rows
    .map((r, i) => ({ ...r, ...classifyCrawl(r, todayIso), order: i }))
    .sort((a, b) => a.level - b.level || a.order - b.order);
  const fetched = items.some(r => !r.error);
  const notIndexed = items.filter(r => r.level === 0).length;
  const notCrawled = items.filter(r => r.level === 1).length;
  const failed = items.filter(r => r.error).length;

  const summary = !fetched
    ? 'URL検査の結果を取得できませんでした（すべてのページに問題がないという意味ではありません）。'
    : notIndexed + notCrawled === 0
      ? `いずれのページでも、登録されていないページや、変更後にまだ読まれていないページはありません（${items.length}ページ）。`
      : `${items.length}ページのうち、🔴 登録されていないページが ${notIndexed}件、⚠️ 要確認のページ（変更後にまだ読まれていない・変更と同じ日に読まれた・正規URLが一致しない）が ${notCrawled}件あります。`;
  const failedNote = fetched && failed > 0 ? `URL検査を取得できなかったページが ${failed}件あります。` : '';
  const action = '🔴・⚠️ のページは、Search Console の URL検査で「インデックス登録をリクエスト」を行う。ページを変えたのに読まれていない場合は、sitemap.xml の更新日が変更日になっているかも確かめる。変更と同じ日に読まれたページは、最終クロールの時刻（日本時間）を、ページを変えた時刻（git の記録）と比べ、変更より前なら登録をリクエストする。';
  const alert = fetched && notIndexed + notCrawled > 0
    ? `⚠️ 要確認のページがあります（🔴 ${notIndexed}件・⚠️ ${notCrawled}件）。下の「🔎 クロールと登録の状態」の欄を確かめてください。`
    : '';
  const cell = (v) => v === null || v === undefined ? '–' : v;
  // 変更と同じ日に読まれたページは、最終クロールを時刻つきで出す
  const crawlCell = (r) => (r.lastCrawl && r.lastCrawl === r.lastmod && r.lastCrawlTime) ? r.lastCrawlTime : cell(r.lastCrawl);

  const lines = ['## 🔎 クロールと登録の状態（Search Console の URL検査）', '', summary, ''];
  if (failedNote) lines.push(failedNote, '');
  if (fetched) {
    lines.push('| ページ | 状況 | サイトの更新日 | Google の最終クロール | 登録の状態 |');
    lines.push('|-------|------|-------------|------------------|----------|');
    items.forEach(r => lines.push(`| ${r.path} | ${r.status} | ${cell(r.lastmod)} | ${crawlCell(r)} | ${cell(r.coverageState)} |`));
    lines.push('', `_${action}_`, '');
  }

  const tdl = (v) => `<td style="padding:4px 8px;">${v}</td>`;
  const th = (v) => `<th style="padding:4px 8px;">${v}</th>`;
  const rowBg = (lv) => lv === 0 ? ' style="background:#fdd;"' : lv === 1 ? ' style="background:#ffe;"' : '';
  const html = `
<h3>🔎 クロールと登録の状態（Search Console の URL検査）</h3>
<p style="font-size:13px;${notIndexed + notCrawled > 0 ? 'font-weight:bold;' : ''}">${summary}</p>
${failedNote ? `<p style="font-size:13px;color:#b00;">${failedNote}</p>` : ''}
${fetched ? `
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('ページ')}${th('状況')}${th('サイトの更新日')}${th('Google の最終クロール')}${th('登録の状態')}</tr>
  ${items.map(r => `<tr${rowBg(r.level)}>${tdl(r.path)}${tdl(r.status)}${tdl(cell(r.lastmod))}${tdl(crawlCell(r))}${tdl(cell(r.coverageState))}</tr>`).join('')}
</table>
<p style="font-size:12px;color:#555;">${action}「サイトの更新日」は sitemap.xml の lastmod（ページを最後に変えた日）。Google が最後に読んだ日がこれより前なら、変更後のページはまだ検索に反映されていない。同じ日なら、日付だけでは前後が分からないため、最終クロールを時刻つきで示す。</p>` : ''}`;

  return { html, lines, alert, fetched };
}

async function fetchGSCTotals(auth, startDate, endDate) {
  const webmasters = google.webmasters({ version: 'v3', auth });
  try {
    const res = await webmasters.searchanalytics.query({
      siteUrl: GSC_SITE_URL,
      requestBody: {
        startDate,
        endDate,
        // dimensionsなし = プライバシーフィルタを受けない正確な合計値
      },
    });
    const row = (res.data.rows || [])[0];
    return row
      ? { impressions: row.impressions, clicks: row.clicks, ctr: row.ctr, position: row.position }
      : { impressions: 0, clicks: 0, ctr: 0, position: 0 };
  } catch (e) {
    console.error('GSC totals error:', e.message);
    return { impressions: 0, clicks: 0, ctr: 0, position: 0 };
  }
}

async function fetchGSCByQuery(auth, startDate, endDate) {
  const webmasters = google.webmasters({ version: 'v3', auth });
  try {
    const res = await webmasters.searchanalytics.query({
      siteUrl: GSC_SITE_URL,
      requestBody: {
        startDate,
        endDate,
        dimensions: ['query'],
        rowLimit: 100,
      },
    });
    return res.data.rows || [];
  } catch (e) {
    console.error('GSC query error:', e.message);
    return [];
  }
}

async function fetchGSCByPage(auth, startDate, endDate) {
  const webmasters = google.webmasters({ version: 'v3', auth });
  try {
    const res = await webmasters.searchanalytics.query({
      siteUrl: GSC_SITE_URL,
      requestBody: {
        startDate,
        endDate,
        dimensions: ['page'],
        rowLimit: 25,
      },
    });
    return res.data.rows || [];
  } catch (e) {
    console.error('GSC page error:', e.message);
    return [];
  }
}

// クエリとページの組み合わせを取得する。
// クエリ単体・ページ単体の集計では「どのクエリでどのページが出たか」が分からず、
// 科目ページとトップページの食い合いを判定できないため別途取得する。
async function fetchGSCByQueryPage(auth, startDate, endDate, rowLimit = 250) {
  const webmasters = google.webmasters({ version: 'v3', auth });
  try {
    const res = await webmasters.searchanalytics.query({
      siteUrl: GSC_SITE_URL,
      requestBody: {
        startDate,
        endDate,
        dimensions: ['query', 'page'],
        rowLimit,
      },
    });
    return res.data.rows || [];
  } catch (e) {
    console.error('GSC query x page error:', e.message);
    return [];
  }
}

async function fetchGA4(auth, startDate, endDate) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  try {
    const res = await analyticsdata.properties.runReport({
      property: `properties/${GA4_PROPERTY_ID}`,
      requestBody: {
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: 'sessions' },
          { name: 'screenPageViews' },
          { name: 'bounceRate' },
          { name: 'averageSessionDuration' },
          { name: 'engagementRate' },
        ],
        dimensions: [{ name: 'sessionDefaultChannelGroup' }],
      },
    });
    const channelMap = {
      'Organic Search': '検索',
      'Organic Social': 'SNS',
      'Direct': 'ダイレクト',
      'Referral': '参照',
      'Unassigned': 'その他',
    };
    const rows = (res.data.rows || []).map(r => ({
      channel: channelMap[r.dimensionValues[0].value] || r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
      pageviews: parseInt(r.metricValues[1].value),
      bounceRate: parseFloat(r.metricValues[2].value),
      avgDuration: parseFloat(r.metricValues[3].value),
      engagementRate: parseFloat(r.metricValues[4].value),
    })).sort((a, b) => b.sessions - a.sessions);
    return rows;
  } catch (e) {
    console.error('GA4 error:', e.message);
    return [];
  }
}

async function fetchGA4ByPage(auth, startDate, endDate) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  try {
    const res = await analyticsdata.properties.runReport({
      property: `properties/${GA4_PROPERTY_ID}`,
      requestBody: {
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: 'sessions' },
          { name: 'screenPageViews' },
          { name: 'bounceRate' },
          { name: 'averageSessionDuration' },
          { name: 'engagementRate' },
        ],
        dimensions: [{ name: 'pagePath' }],
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        // 新設ページはセッションが少なく、上位10件では落ちてしまうため広めに取る
        limit: 20,
      },
    });
    return (res.data.rows || []).map(r => ({
      path: r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
      pageviews: parseInt(r.metricValues[1].value),
      bounceRate: parseFloat(r.metricValues[2].value),
      avgDuration: parseFloat(r.metricValues[3].value),
      engagementRate: parseFloat(r.metricValues[4].value),
    }));
  } catch (e) {
    console.error('GA4 page error:', e.message);
    return [];
  }
}

async function fetchGA4ByDevice(auth, startDate, endDate) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  try {
    const res = await analyticsdata.properties.runReport({
      property: `properties/${GA4_PROPERTY_ID}`,
      requestBody: {
        dateRanges: [{ startDate, endDate }],
        metrics: [{ name: 'sessions' }],
        dimensions: [{ name: 'deviceCategory' }],
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      },
    });
    const deviceMap = { mobile: 'スマホ', desktop: 'PC', tablet: 'タブレット' };
    return (res.data.rows || []).map(r => ({
      device: deviceMap[r.dimensionValues[0].value] || r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
    }));
  } catch (e) {
    console.error('GA4 device error:', e.message);
    return [];
  }
}

// アフィリエイト訴求のイベント数を「案件 × 設置場所」で集計する（収益化の唯一の指標）。
//   affiliate_click … リンクのクリック
//   promo_view      … カードが画面に50%以上入った回数（2026-10-26 計測開始）
async function fetchGA4PromoEvents(auth, startDate, endDate, eventName) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  try {
    const res = await analyticsdata.properties.runReport({
      property: `properties/${GA4_PROPERTY_ID}`,
      requestBody: {
        dateRanges: [{ startDate, endDate }],
        metrics: [{ name: 'eventCount' }],
        dimensions: [
          { name: 'customEvent:promo_id' },
          { name: 'customEvent:placement' },
        ],
        dimensionFilter: {
          filter: { fieldName: 'eventName', stringFilter: { value: eventName } },
        },
        orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }],
      },
    });
    return (res.data.rows || []).map(r => ({
      promo: r.dimensionValues[0].value,
      placement: r.dimensionValues[1].value,
      count: parseInt(r.metricValues[0].value),
    }));
  } catch (e) {
    // カスタムディメンション未登録時もここに来る
    console.error(`GA4 ${eventName} error:`, e.message);
    return [];
  }
}

// クリックと表示を設置場所ごとに突き合わせる。
// ASP の表示回数は描画時点で数えられ、見られていないカードも含むため、
// クリック率は「画面に入った回数（promo_view）」を分母にする。
function mergePromoRows(clickRows, viewRows) {
  const map = new Map();
  const row = (r) => {
    const key = r.promo + '|' + r.placement;
    if (!map.has(key)) map.set(key, { promo: r.promo, placement: r.placement, views: 0, clicks: 0 });
    return map.get(key);
  };
  viewRows.forEach(r => { row(r).views += r.count; });
  clickRows.forEach(r => { row(r).clicks += r.count; });
  return [...map.values()].sort((a, b) => b.clicks - a.clicks || b.views - a.views);
}

// 表示が0のとき（計測開始前の期間など）は率を出さない
function promoCtr(clicks, views) {
  return views > 0 ? (clicks / views * 100).toFixed(1) + '%' : '–';
}

// 新規とリピーターの比率（反復利用がこのサイトの強みのため）
async function fetchGA4NewVsReturning(auth, startDate, endDate) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  try {
    const res = await analyticsdata.properties.runReport({
      property: `properties/${GA4_PROPERTY_ID}`,
      requestBody: {
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: 'sessions' },
          { name: 'engagementRate' },
          { name: 'averageSessionDuration' },
        ],
        dimensions: [{ name: 'newVsReturning' }],
      },
    });
    const label = { new: '新規', returning: 'リピーター' };
    return (res.data.rows || []).map(r => ({
      type: label[r.dimensionValues[0].value] || (r.dimensionValues[0].value || '(未設定)'),
      sessions: parseInt(r.metricValues[0].value),
      engagementRate: parseFloat(r.metricValues[1].value),
      avgDuration: parseFloat(r.metricValues[2].value),
    }));
  } catch (e) {
    console.error('GA4 newVsReturning error:', e.message);
    return [];
  }
}

// ランディングページ別（既存のページ別は経由も含むため、着地点が分からない）
async function fetchGA4Landing(auth, startDate, endDate) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  try {
    const res = await analyticsdata.properties.runReport({
      property: `properties/${GA4_PROPERTY_ID}`,
      requestBody: {
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: 'sessions' },
          { name: 'bounceRate' },
          { name: 'engagementRate' },
        ],
        dimensions: [{ name: 'landingPage' }],
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: 20,
      },
    });
    return (res.data.rows || []).map(r => ({
      path: r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
      bounceRate: parseFloat(r.metricValues[1].value),
      engagementRate: parseFloat(r.metricValues[2].value),
    }));
  } catch (e) {
    console.error('GA4 landing error:', e.message);
    return [];
  }
}

// 参照元/メディアの内訳（「その他」チャネルの正体を特定するため）
async function fetchGA4Source(auth, startDate, endDate) {
  const analyticsdata = google.analyticsdata({ version: 'v1beta', auth });
  try {
    const res = await analyticsdata.properties.runReport({
      property: `properties/${GA4_PROPERTY_ID}`,
      requestBody: {
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: 'sessions' },
          { name: 'engagementRate' },
        ],
        dimensions: [
          { name: 'sessionSourceMedium' },
          { name: 'sessionDefaultChannelGroup' },
        ],
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: 15,
      },
    });
    return (res.data.rows || []).map(r => ({
      sourceMedium: r.dimensionValues[0].value,
      channel: r.dimensionValues[1].value,
      sessions: parseInt(r.metricValues[0].value),
      engagementRate: parseFloat(r.metricValues[1].value),
    }));
  } catch (e) {
    console.error('GA4 source error:', e.message);
    return [];
  }
}

function createIssue(title, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ title, body });
    const req = https.request({
      hostname: 'api.github.com',
      path: `/repos/${REPO_OWNER}/${REPO_NAME}/issues`,
      method: 'POST',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'hoikushi-quiz-seo-bot',
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        if (res.statusCode === 201) resolve();
        else reject(new Error(`GitHub API ${res.statusCode}: ${body}`));
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function sendEmail(reportData, issueBody) {
  const { today, curr, prev, ga4Rows, ga4PageRows, ga4DeviceRows, topPages, lowCtr, opportunity, goals,
          affiliateRows, prevAffiliateRows, newReturnRows, landingRows, sourceRows,
          subjectQueryRows, competingQueries, themeQueryRows, crawl, prevFetched } = reportData;

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    auth: {
      user: process.env.NOTIFY_GMAIL_USER,
      pass: process.env.NOTIFY_GMAIL_APP_PASSWORD,
    },
  });

  const td = (v) => `<td style="padding:4px 8px;text-align:right;">${v}</td>`;
  const th = (v) => `<th style="padding:4px 8px;">${v}</th>`;
  const tdl = (v) => `<td style="padding:4px 8px;">${v}</td>`;

  const summaryHtml = `
    <tr>${tdl('表示回数（GSC）')}${td(curr.impressions)}${td(prev.impressions)}${td(diffLabel(curr.impressions, prev.impressions))}</tr>
    <tr>${tdl('クリック数（GSC）')}${td(curr.clicks)}${td(prev.clicks)}${td(diffLabel(curr.clicks, prev.clicks))}</tr>
    <tr>${tdl('平均CTR')}${td(curr.ctr + '%')}${td(prev.ctr + '%')}${td('–')}</tr>
    <tr>${tdl('平均順位')}${td(curr.position + '位')}${td(prev.position + '位')}${td('–')}</tr>
    <tr style="background:#f0f8ff;">${tdl('セッション（GA4）')}${td(curr.sessions)}${td(prev.sessions)}${td(diffLabel(curr.sessions, prev.sessions))}</tr>
    <tr style="background:#f0f8ff;">${tdl('ページビュー（GA4）')}${td(curr.pageviews)}${td(prev.pageviews)}${td(diffLabel(curr.pageviews, prev.pageviews))}</tr>`;

  const affTotalMail = affiliateRows.reduce((s, r) => s + r.clicks, 0);
  const prevAffTotalMail = prevAffiliateRows.reduce((s, r) => s + r.clicks, 0);
  const viewTotalMail = affiliateRows.reduce((s, r) => s + r.views, 0);
  const prevViewTotalMail = prevAffiliateRows.reduce((s, r) => s + r.views, 0);
  const affiliateHtml = affiliateRows.length > 0
    ? affiliateRows.map(r =>
        `<tr>${tdl(PROMO_LABEL[r.promo] || r.promo)}${tdl(PLACEMENT_LABEL[r.placement] || r.placement)}${td(r.views)}${td(r.clicks)}${td(promoCtr(r.clicks, r.views))}</tr>`).join('')
    : `<tr><td colspan="5" style="padding:4px 8px;">表示・クリックともなし（カスタムディメンション未登録の場合もここに表示されます）</td></tr>`;

  const newReturnHtml = newReturnRows.length > 0
    ? newReturnRows.map(r => {
        const dur = isNaN(r.avgDuration) ? '–' : fmtDuration(r.avgDuration);
        return `<tr>${tdl(r.type)}${td(r.sessions)}${td((r.engagementRate * 100).toFixed(1) + '%')}${td(dur)}</tr>`;
      }).join('')
    : `<tr><td colspan="4" style="padding:4px 8px;">データなし</td></tr>`;

  const sourceHtml = sourceRows.length > 0
    ? sourceRows.map(r =>
        `<tr>${tdl(r.sourceMedium)}${tdl(r.channel)}${td(r.sessions)}${td((r.engagementRate * 100).toFixed(1) + '%')}</tr>`).join('')
    : `<tr><td colspan="4" style="padding:4px 8px;">データなし</td></tr>`;

  const landingHtml = landingRows.length > 0
    ? landingRows.map(r =>
        `<tr>${tdl(r.path)}${td(withPrevHtml(r.sessions, r.prev, p => p.sessions))}${td(fmtPct(r.bounceRate))}${td(withPrevHtml(fmtPct(r.engagementRate), r.prev, p => fmtPct(p.engagementRate)))}</tr>`).join('')
    : `<tr><td colspan="4" style="padding:4px 8px;">データなし</td></tr>`;

  const channelHtml = ga4Rows.length > 0
    ? ga4Rows.map(r => {
        const pvPerSession = r.sessions > 0 ? (r.pageviews / r.sessions).toFixed(2) : '–';
        const dur = isNaN(r.avgDuration) ? '–' : fmtDuration(r.avgDuration);
        return `<tr>${tdl(r.channel)}${td(r.sessions)}${td(pvPerSession)}${td(isNaN(r.bounceRate) ? '–' : (r.bounceRate * 100).toFixed(1) + '%')}${td(dur)}${td(isNaN(r.engagementRate) ? '–' : (r.engagementRate * 100).toFixed(1) + '%')}</tr>`;
      }).join('')
    : `<tr><td colspan="6" style="padding:4px 8px;">データなし</td></tr>`;

  const deviceHtml = ga4DeviceRows.length > 0
    ? ga4DeviceRows.map(r => `<tr>${tdl(r.device)}${td(r.sessions)}</tr>`).join('')
    : `<tr><td colspan="2" style="padding:4px 8px;">データなし</td></tr>`;

  const ga4PageHtml = ga4PageRows.length > 0
    ? ga4PageRows.map(r => {
        const pvPerSession = r.sessions > 0 ? (r.pageviews / r.sessions).toFixed(2) : '–';
        const dur = isNaN(r.avgDuration) ? '–' : fmtDuration(r.avgDuration);
        return `<tr>${tdl(r.path)}${td(withPrevHtml(r.sessions, r.prev, p => p.sessions))}${td(r.pageviews)}${td(pvPerSession)}${td(fmtPct(r.bounceRate))}${td(dur)}${td(withPrevHtml(fmtPct(r.engagementRate), r.prev, p => fmtPct(p.engagementRate)))}</tr>`;
      }).join('')
    : `<tr><td colspan="7" style="padding:4px 8px;">データなし</td></tr>`;

  const pageHtml = topPages.length > 0
    ? topPages.map(r => `<tr>${tdl(shortUrl(r.keys[0]))}${td(withPrevHtml(r.clicks, r.prev, p => p.clicks))}${td(withPrevHtml(r.impressions, r.prev, p => p.impressions))}${td((r.ctr*100).toFixed(1)+'%')}${td(withPrevHtml(r.position.toFixed(1)+'位', r.prev, p => p.position.toFixed(1)))}</tr>`).join('')
    : `<tr><td colspan="5" style="padding:4px 8px;">データなし</td></tr>`;

  const lowCtrHtml = lowCtr.map(r =>
    `<tr>${tdl(r.keys[0])}${td(r.impressions)}${td((r.ctr*100).toFixed(1)+'%')}${td(r.position.toFixed(1)+'位')}</tr>`
  ).join('');

  const opportunityHtml = opportunity.map(r =>
    `<tr>${tdl(r.keys[0])}${td(r.position.toFixed(1)+'位')}${td(r.impressions)}</tr>`
  ).join('');

  const goalRowsHtml = goals.rows.map(r =>
    `<tr>${tdl(r.subject)}${td(r.impressions)}${td(r.clicks)}${td(r.position === null ? '–' : r.position.toFixed(1) + '位')}${tdl(r.status)}</tr>`
  ).join('');

  const subjectQueryHtml = subjectQueryRows.map(r =>
    `<tr>${tdl(r.query)}${tdl(r.subject)}${tdl(r.path)}${tdl(r.owner)}${td(r.impressions)}${td(r.clicks)}${td(r.position.toFixed(1)+'位')}</tr>`
  ).join('');

  const themeQueryHtml = themeQueryRows.map(r =>
    `<tr>${tdl(r.label)}${tdl(r.query)}${td(r.impressions)}${td(r.clicks)}${td(r.position.toFixed(1)+'位')}</tr>`
  ).join('');

  const competingHtml = competingQueries.map(q =>
    q.pages.map((p, i) =>
      `<tr>${tdl(i === 0 ? q.query : '')}${tdl(p.path)}${td(p.impressions)}${td(p.position.toFixed(1)+'位')}</tr>`
    ).join('')
  ).join('');

  const html = `
<h2>📊 週次SEOレポート（${today}）</h2>
${crawl.alert ? `<p style="font-size:14px;font-weight:bold;color:#b00;">${crawl.alert}</p>` : ''}

<h3>📈 今週 vs 先週</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('指標')}${th('今週')}${th('先週')}${th('前週比')}</tr>
  ${summaryHtml}
</table>

<h3>💰 アフィリエイトのクリック（GA4）</h3>
<p style="font-size:15px;"><strong>合計 ${affTotalMail} クリック</strong>（先週 ${prevAffTotalMail}）<br>
表示 ${viewTotalMail} 回（先週 ${prevViewTotalMail}）／クリック率 ${promoCtr(affTotalMail, viewTotalMail)}（先週 ${promoCtr(prevAffTotalMail, prevViewTotalMail)}）</p>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('案件')}${th('設置場所')}${th('表示')}${th('クリック')}${th('クリック率')}</tr>
  ${affiliateHtml}
</table>
<p style="font-size:12px;color:#666;">表示＝カードが画面に半分以上入った回数（promo_view、2026-10-26計測開始）。クリック率＝クリック÷表示。A8の表示回数はページ読み込み時点で数えるため、これより多くなる。</p>

<h3>🔁 新規とリピーター（GA4）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('区分')}${th('セッション')}${th('エンゲージメント率')}${th('平均滞在時間')}</tr>
  ${newReturnHtml}
</table>

<h3>📱 流入元内訳（GA4）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('チャネル')}${th('セッション')}${th('PV/セッション')}${th('直帰率')}${th('平均滞在時間')}${th('エンゲージメント率')}</tr>
  ${channelHtml}
</table>

<h3>🔍 参照元/メディアの内訳（GA4）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('参照元 / メディア')}${th('チャネル')}${th('セッション')}${th('エンゲージメント率')}</tr>
  ${sourceHtml}
</table>

<h3>🛬 ランディングページ別（GA4）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('着地ページ')}${th('セッション')}${th('直帰率')}${th('エンゲージメント率')}</tr>
  ${landingHtml}
</table>
<p style="font-size:12px;color:#666;">${prevNote(prevFetched.landing, 'html')}</p>

<h3>💻 デバイス別内訳（GA4）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('デバイス')}${th('セッション')}</tr>
  ${deviceHtml}
</table>

<h3>📄 ページ別閲覧数（GA4）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('ページ')}${th('セッション')}${th('PV')}${th('PV/セッション')}${th('直帰率')}${th('平均滞在時間')}${th('エンゲージメント率')}</tr>
  ${ga4PageHtml}
</table>
<p style="font-size:12px;color:#666;">${prevNote(prevFetched.ga4Page, 'html')}</p>

<h3>📄 ページ別パフォーマンス（GSC）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('ページ')}${th('クリック')}${th('表示')}${th('CTR')}${th('順位')}</tr>
  ${pageHtml}
</table>
<p style="font-size:12px;color:#666;">${prevNote(prevFetched.gscPage, 'html')}</p>

${subjectQueryRows.length > 0 ? `
<h3>🔀 科目クエリをどのページが受けているか（GSC）</h3>
<p style="font-size:13px;">「⚠️ トップページ」が多い場合、科目ページがトップページに食われています。</p>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('クエリ')}${th('科目')}${th('表示中のページ')}${th('判定')}${th('表示')}${th('クリック')}${th('順位')}</tr>
  ${subjectQueryHtml}
</table>` : ''}

<h3>🧭 テーマページがどのクエリで表示されているか（GSC）</h3>
${themeQueryRows.length > 0 ? `
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('ページ')}${th('クエリ')}${th('表示')}${th('クリック')}${th('順位')}</tr>
  ${themeQueryHtml}
</table>` : '<p style="font-size:13px;color:#666;">実技・独学ページはいずれのクエリでも表示されていません。狙ったクエリで圏外の可能性があります。</p>'}

${competingQueries.length > 0 ? `
<h3>⚔️ 複数ページが同じクエリを取り合っているもの（GSC）</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('クエリ')}${th('ページ')}${th('表示')}${th('順位')}</tr>
  ${competingHtml}
</table>` : ''}

${lowCtr.length > 0 ? `
<h3>🔴 要対応：CTRが低いクエリ</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#fdd;">${th('クエリ')}${th('表示')}${th('CTR')}${th('順位')}</tr>
  ${lowCtrHtml}
</table>` : ''}

${opportunity.length > 0 ? `
<h3>🟡 チャンス：順位5〜20位のクエリ</h3>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#ffe;">${th('クエリ')}${th('順位')}${th('表示')}</tr>
  ${opportunityHtml}
</table>` : ''}

${crawl.html}

<h3>🎯 ${goals.heading}</h3>
<p style="font-size:13px;">試験後は検索の量が季節で大きく減るため、閑散期は量ではなく「科目名で検索されたときに、科目ページが上位に出るか」を目標にしています。量の目標は、前期試験の日程が公式に発表されてから決めます。</p>
${goals.fetched ? `
<p style="font-size:13px;font-weight:bold;">目標：9科目すべてで${GOAL.maxPosition}位以内　→　現在 ${goals.achievedCount} / ${goals.total} 科目（直近${GOAL.days}日）</p>
<table border="1" cellspacing="0" style="border-collapse:collapse;font-size:14px;">
  <tr style="background:#f0f0f0;">${th('科目')}${th('科目名を含む検索での表示')}${th('クリック')}${th('科目ページの平均順位')}${th('状況')}</tr>
  ${goalRowsHtml}
</table>
<p style="font-size:12px;color:#555;">「科目名を含む検索」は、その科目ページが表示された検索語のうち、科目名（「食と栄養」「心理学」「実習理論」などの略称を含む）を含むものだけを数えています。平均順位は表示回数で重みづけ。🟢 ${GOAL.maxPosition}位以内／🟡 ${GOAL.maxPosition}位超／🔴 なし＝科目名の検索で表示されていない（検索の少ない語は Search Console が集計に出さないため）</p>` : `
<p style="font-size:13px;color:#b00;">目標の集計に使う Search Console のデータを取得できませんでした（全科目が表示なしという意味ではありません）。</p>`}

<hr>
<p style="font-size:12px;color:#666;">本レポートはメールのみで配信しています（運営数値を公開リポジトリに残さないため）。</p>
`;

  await transporter.sendMail({
    from: process.env.NOTIFY_GMAIL_USER,
    to: process.env.NOTIFY_EMAIL_TO,
    subject: `📊【週次SEOレポート】${today}`,
    html,
    text: issueBody,
  });
}

async function main() {
  const auth = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET);
  auth.setCredentials({ refresh_token: REFRESH_TOKEN });

  // 水曜に実行し、終端を3日前（日曜）とすることで月曜〜日曜の1週間を切り出す。
  // GA4は24〜48時間、GSCは2〜3日データ確定に時間がかかるため、
  // 前日までを集計対象にすると暫定値で判断してしまう（ルール25）。
  const endDate       = dateStr(3);
  const startDate     = dateStr(9);
  const prevEndDate   = dateStr(10);
  const prevStartDate = dateStr(16);
  const today = new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' });

  const [
    gscTotals, prevGscTotals,
    gscRows, ga4Rows, prevGscRows, prevGa4Rows, gscPageRows, ga4PageRowsRaw, ga4DeviceRows,
    affClickRows, prevAffClickRows, promoViewRows, prevPromoViewRows,
    newReturnRows, prevNewReturnRows, landingRowsRaw, sourceRows,
    gscQueryPageRows, goalQueryPageRows,
    prevLandingRows, prevGa4PageRows, prevGscPageRows,
  ] = await Promise.all([
    fetchGSCTotals(auth, startDate, endDate),
    fetchGSCTotals(auth, prevStartDate, prevEndDate),
    fetchGSCByQuery(auth, startDate, endDate),
    fetchGA4(auth, startDate, endDate),
    fetchGSCByQuery(auth, prevStartDate, prevEndDate),
    fetchGA4(auth, prevStartDate, prevEndDate),
    fetchGSCByPage(auth, startDate, endDate),
    fetchGA4ByPage(auth, startDate, endDate),
    fetchGA4ByDevice(auth, startDate, endDate),
    fetchGA4PromoEvents(auth, startDate, endDate, 'affiliate_click'),
    fetchGA4PromoEvents(auth, prevStartDate, prevEndDate, 'affiliate_click'),
    fetchGA4PromoEvents(auth, startDate, endDate, 'promo_view'),
    fetchGA4PromoEvents(auth, prevStartDate, prevEndDate, 'promo_view'),
    fetchGA4NewVsReturning(auth, startDate, endDate),
    fetchGA4NewVsReturning(auth, prevStartDate, prevEndDate),
    fetchGA4Landing(auth, startDate, endDate),
    fetchGA4Source(auth, startDate, endDate),
    fetchGSCByQueryPage(auth, startDate, endDate),
    // 目標（科目名の検索での科目ページの順位）用。閑散期でも表示が足りるよう長い期間で集計する
    fetchGSCByQueryPage(auth, dateStr(3 + GOAL.days - 1), endDate, 25000),
    // 前週の値（ランディングページ別・ページ別閲覧数・GSC のページ別の表に添える）
    fetchGA4Landing(auth, prevStartDate, prevEndDate),
    fetchGA4ByPage(auth, prevStartDate, prevEndDate),
    fetchGSCByPage(auth, prevStartDate, prevEndDate),
  ]);

  const landingRows = attachPrev(landingRowsRaw, prevLandingRows, r => r.path);
  const ga4PageRows = attachPrev(ga4PageRowsRaw, prevGa4PageRows, r => r.path);
  // 前週の取得に失敗したとき（空の配列）は、注記で「前週にページがなかった」と区別する
  const prevFetched = {
    landing: prevLandingRows.length > 0,
    ga4Page: prevGa4PageRows.length > 0,
    gscPage: prevGscPageRows.length > 0,
  };

  // クロールと登録の状態（sitemap.xml の全ページ）。sitemap を読めなかったときは「取得できず」と出す
  let sitemapPages = [];
  try { sitemapPages = readSitemap(); } catch (e) { console.error(`sitemap.xml を読めませんでした: ${e.message}`); }
  const crawl = buildCrawlSection(await fetchCrawlStatus(auth, sitemapPages), isoJst(Date.now()));

  // 訴求ごとの表示・クリック・クリック率
  const affiliateRows     = mergePromoRows(affClickRows, promoViewRows);
  const prevAffiliateRows = mergePromoRows(prevAffClickRows, prevPromoViewRows);

  // 今週 GSC 集計（合計値はdimensionsなしの正確な値を使用）
  const totalImpressions = gscTotals.impressions;
  const totalClicks      = gscTotals.clicks;
  const avgCtr = totalImpressions > 0
    ? (totalClicks / totalImpressions * 100).toFixed(1) : '0.0';
  const avgPosition = gscTotals.position > 0 ? gscTotals.position.toFixed(1) : '-';

  // 先週 GSC 集計
  const prevImpressions = prevGscTotals.impressions;
  const prevClicks      = prevGscTotals.clicks;
  const prevCtr = prevImpressions > 0
    ? (prevClicks / prevImpressions * 100).toFixed(1) : '0.0';
  const prevPosition = prevGscTotals.position > 0 ? prevGscTotals.position.toFixed(1) : '-';

  // 今週・先週 GA4 集計
  const totalSessions  = ga4Rows.reduce((s, r) => s + r.sessions, 0);
  const totalPageviews = ga4Rows.reduce((s, r) => s + r.pageviews, 0);
  const prevSessions   = prevGa4Rows.reduce((s, r) => s + r.sessions, 0);
  const prevPageviews  = prevGa4Rows.reduce((s, r) => s + r.pageviews, 0);

  const curr = { impressions: totalImpressions, clicks: totalClicks, ctr: avgCtr, position: avgPosition, sessions: totalSessions, pageviews: totalPageviews };
  const prev = { impressions: prevImpressions, clicks: prevClicks, ctr: prevCtr, position: prevPosition, sessions: prevSessions, pageviews: prevPageviews };

  // ページ別（クリック数順、同数なら表示回数順）
  // 上位10件で切ると、クリックがまだ0の新設ページが必ず落ちて効果測定ができない。
  // サイトのページ数（十数ページ）が収まる件数にしている。
  const topPages = attachPrev([...gscPageRows]
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
    .slice(0, 20), prevGscPageRows, r => r.keys[0]);

  // 分析：CTR低いクエリ（10回以上・CTR3%未満）
  const lowCtr = gscRows
    .filter(r => r.impressions >= 10 && r.ctr < 0.03)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 5);

  // 分析：チャンスクエリ（順位5～20位）
  const opportunity = gscRows
    .filter(r => r.position >= 5 && r.position <= 20)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);

  // 分析：好調クエリ（クリック数上位）
  const topQueries = [...gscRows]
    .sort((a, b) => b.clicks - a.clicks)
    .slice(0, 5);

  // 分析：科目クエリをどのページが受けているか
  // GSCのクエリは「保育の心理学 一 問 一答」のように空白が混じるため、
  // 空白を除いてから科目名を照合する。長い科目名から順に試し、
  // 「社会福祉」が「子ども家庭福祉」に誤って一致しないようにする。
  const stripSpace = s => s.replace(/[\s　]/g, '');
  const subjectNames = Object.keys(SUBJECT_PAGES)
    .sort((a, b) => b.length - a.length);

  const subjectQueryRows = gscQueryPageRows
    .map(r => {
      const [query, page] = r.keys;
      const subject = subjectNames.find(s => stripSpace(query).includes(stripSpace(s)));
      if (!subject) return null;
      const path = shortUrl(page);
      const owner = path.includes(`/${SUBJECT_PAGES[subject]}/`)
        ? '✅ 科目ページ'
        : /^\/flashcard\/?$/.test(path) ? '⚠️ トップページ' : '― 他ページ';
      return { query, subject, path, owner, impressions: r.impressions, clicks: r.clicks, position: r.position };
    })
    .filter(Boolean)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 20);

  // 分析：1つのクエリを複数ページが取り合っているもの（食い合いの直接的な証拠）
  const byQuery = new Map();
  gscQueryPageRows.forEach(r => {
    const [query, page] = r.keys;
    if (!byQuery.has(query)) byQuery.set(query, []);
    byQuery.get(query).push({ path: shortUrl(page), impressions: r.impressions, position: r.position });
  });
  const competingQueries = [...byQuery.entries()]
    .filter(([, pages]) => pages.length >= 2)
    .map(([query, pages]) => ({
      query,
      pages: pages.sort((a, b) => b.impressions - a.impressions),
      impressions: pages.reduce((s, p) => s + p.impressions, 0),
    }))
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);

  // 分析：テーマページ（実技・独学）がどのクエリで表示されているか
  // 順位は良いのに表示回数が伸びない場合、本命クエリで圏外なのか
  // そもそも別のクエリで拾われているのかを切り分けるために出す。
  const themeQueryRows = gscQueryPageRows
    .map(r => {
      const [query, page] = r.keys;
      const path = shortUrl(page);
      const key = Object.keys(THEME_PAGES).find(k => path.indexOf('/' + k + '/') !== -1);
      if (!key) return null;
      return { label: THEME_PAGES[key], query, impressions: r.impressions, clicks: r.clicks, position: r.position };
    })
    .filter(Boolean)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 20);

  // 目標：科目名で検索されたときに、科目ページが何位に出ているか（9科目それぞれ）
  // 科目ページに表示された検索語のうち、科目名（略称を含む）を含むものだけを集め、
  // 表示回数で重みづけした平均順位を出す。Search Console は検索の少ない語を集計に出さないため、
  // 表示が少ない科目は「科目名の検索で表示されていない」と出る。
  const goalRows = Object.entries(SUBJECT_PAGES).map(([subject, dir]) => {
    const aliases = (SUBJECT_ALIASES[subject] || [subject]).map(stripSpace);
    let impressions = 0, clicks = 0, weighted = 0;
    goalQueryPageRows.forEach(r => {
      const [query, page] = r.keys;
      if (!shortUrl(page).includes(`/${dir}/`)) return;
      const q = stripSpace(query);
      if (!aliases.some(a => q.includes(a))) return;
      impressions += r.impressions;
      clicks += r.clicks;
      weighted += r.position * r.impressions;
    });
    const position = impressions > 0 ? weighted / impressions : null;
    const achieved = position !== null && position <= GOAL.maxPosition;
    const status = position === null ? '🔴 なし' : achieved ? '🟢 達成' : `🟡 ${GOAL.maxPosition}位超`;
    return { subject, impressions, clicks, position, achieved, status };
  }).sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
  const goals = {
    heading: goalHeading(),
    rows: goalRows,
    achievedCount: goalRows.filter(r => r.achieved).length,
    total: goalRows.length,
    // 集計の取得に失敗した場合は、全科目「なし」と区別できるように明示する
    fetched: goalQueryPageRows.length > 0,
  };

  // Issue 本文
  const lines = [
    `## 📊 週次SEOレポート（${today}）`,
    `集計期間：${startDate} 〜 ${endDate}`,
    '',
    ...(crawl.alert ? [crawl.alert, ''] : []),
    '## 📈 今週 vs 先週',
    '',
    '| 指標 | 今週 | 先週 | 前週比 |',
    '|------|------|------|--------|',
    `| 表示回数（GSC） | ${curr.impressions} | ${prev.impressions} | ${diffLabel(curr.impressions, prev.impressions)} |`,
    `| クリック数（GSC） | ${curr.clicks} | ${prev.clicks} | ${diffLabel(curr.clicks, prev.clicks)} |`,
    `| 平均CTR | ${curr.ctr}% | ${prev.ctr}% | – |`,
    `| 平均順位 | ${curr.position}位 | ${prev.position}位 | – |`,
    `| セッション（GA4） | ${curr.sessions} | ${prev.sessions} | ${diffLabel(curr.sessions, prev.sessions)} |`,
    `| ページビュー（GA4） | ${curr.pageviews} | ${prev.pageviews} | ${diffLabel(curr.pageviews, prev.pageviews)} |`,
    '',
  ];

  // ---- 収益化：アフィリエイトのクリック実績 ----
  lines.push('### 💰 アフィリエイトのクリック（GA4）');
  const affTotal = affiliateRows.reduce((s, r) => s + r.clicks, 0);
  const prevAffTotal = prevAffiliateRows.reduce((s, r) => s + r.clicks, 0);
  const viewTotal = affiliateRows.reduce((s, r) => s + r.views, 0);
  const prevViewTotal = prevAffiliateRows.reduce((s, r) => s + r.views, 0);
  lines.push(`**合計 ${affTotal} クリック**（先週 ${prevAffTotal}）${diffLabel(affTotal, prevAffTotal)}`);
  lines.push(`表示 ${viewTotal} 回（先週 ${prevViewTotal}）／クリック率 ${promoCtr(affTotal, viewTotal)}（先週 ${promoCtr(prevAffTotal, prevViewTotal)}）`, '');
  if (affiliateRows.length > 0) {
    lines.push('| 案件 | 設置場所 | 表示 | クリック | クリック率 |');
    lines.push('|-----|---------|-----|--------|----------|');
    affiliateRows.forEach(r => lines.push(`| ${PROMO_LABEL[r.promo] || r.promo} | ${PLACEMENT_LABEL[r.placement] || r.placement} | ${r.views} | ${r.clicks} | ${promoCtr(r.clicks, r.views)} |`));
  } else {
    lines.push('_表示・クリックともなし。カスタムディメンション（promo_id / placement）が未登録の場合もここに表示されます。_');
  }
  lines.push('', '_表示＝カードが画面に半分以上入った回数（promo_view、2026-10-26計測開始）。クリック率＝クリック÷表示。A8の表示回数はページ読み込み時点で数えるため、これより多くなる。_');
  lines.push('');

  // ---- 新規とリピーターの比率 ----
  if (newReturnRows.length > 0) {
    lines.push('### 🔁 新規とリピーター（GA4）');
    lines.push('| 区分 | セッション | 先週 | エンゲージメント率 | 平均滞在時間 |');
    lines.push('|-----|-----------|------|-----------------|-------------|');
    newReturnRows.forEach(r => {
      const p = prevNewReturnRows.find(x => x.type === r.type);
      const dur = isNaN(r.avgDuration) ? '–' : fmtDuration(r.avgDuration);
      lines.push(`| ${r.type} | ${r.sessions} | ${p ? p.sessions : '–'} | ${(r.engagementRate * 100).toFixed(1)}% | ${dur} |`);
    });
    lines.push('');
  }

  lines.push('### 📱 流入元内訳（GA4）');
  lines.push('| チャネル | セッション | PV/セッション | 直帰率 | 平均滞在時間 | エンゲージメント率 |');
  lines.push('|---------|-----------|--------------|--------|-------------|-----------------|');
  if (ga4Rows.length > 0) {
    ga4Rows.forEach(r => {
      const pvPerSession = r.sessions > 0 ? (r.pageviews / r.sessions).toFixed(2) : '–';
      const dur = isNaN(r.avgDuration) ? '–' : fmtDuration(r.avgDuration);
      lines.push(`| ${r.channel} | ${r.sessions} | ${pvPerSession} | ${isNaN(r.bounceRate) ? '–' : (r.bounceRate * 100).toFixed(1) + '%'} | ${dur} | ${isNaN(r.engagementRate) ? '–' : (r.engagementRate * 100).toFixed(1) + '%'} |`);
    });
  } else {
    lines.push('| データなし | – | – | – | – | – |');
  }
  lines.push('');

  // ---- 参照元/メディアの内訳（「その他」チャネルの正体を特定するため） ----
  if (sourceRows.length > 0) {
    lines.push('### 🔍 参照元/メディアの内訳（GA4）');
    lines.push('| 参照元 / メディア | チャネル | セッション | エンゲージメント率 |');
    lines.push('|-----------------|---------|-----------|-----------------|');
    sourceRows.forEach(r => lines.push(
      `| ${r.sourceMedium} | ${r.channel} | ${r.sessions} | ${(r.engagementRate * 100).toFixed(1)}% |`));
    lines.push('');
  }

  // ---- ランディングページ別（着地点。既存のページ別は経由も含む） ----
  if (landingRows.length > 0) {
    lines.push('### 🛬 ランディングページ別（GA4）');
    lines.push('| 着地ページ | セッション（前週） | 直帰率 | エンゲージメント率（前週） |');
    lines.push('|-----------|-----------|--------|-----------------|');
    landingRows.forEach(r => lines.push(
      `| ${r.path} | ${withPrevText(r.sessions, r.prev, p => p.sessions)} | ${fmtPct(r.bounceRate)} | ${withPrevText(fmtPct(r.engagementRate), r.prev, p => fmtPct(p.engagementRate))} |`));
    lines.push('', `_${prevNote(prevFetched.landing, 'text')}_`, '');
  }

  if (ga4DeviceRows.length > 0) {
    lines.push('### 📱 デバイス別内訳（GA4）');
    lines.push('| デバイス | セッション |');
    lines.push('|---------|-----------|');
    ga4DeviceRows.forEach(r => lines.push(`| ${r.device} | ${r.sessions} |`));
    lines.push('');
  }

  if (ga4PageRows.length > 0) {
    lines.push('### 📄 ページ別閲覧数（GA4）');
    lines.push('| ページ | セッション（前週） | PV | PV/セッション | 直帰率 | 平均滞在時間 | エンゲージメント率（前週） |');
    lines.push('|-------|-----------|-----|--------------|--------|-------------|-----------------|');
    ga4PageRows.forEach(r => {
      const pvPerSession = r.sessions > 0 ? (r.pageviews / r.sessions).toFixed(2) : '–';
      const dur = isNaN(r.avgDuration) ? '–' : fmtDuration(r.avgDuration);
      lines.push(`| ${r.path} | ${withPrevText(r.sessions, r.prev, p => p.sessions)} | ${r.pageviews} | ${pvPerSession} | ${fmtPct(r.bounceRate)} | ${dur} | ${withPrevText(fmtPct(r.engagementRate), r.prev, p => fmtPct(p.engagementRate))} |`);
    });
    lines.push('', `_${prevNote(prevFetched.ga4Page, 'text')}_`, '');
  }

  if (topPages.length > 0) {
    lines.push('---', '');
    lines.push('## 📄 ページ別パフォーマンス（GSC）', '');
    lines.push('| ページ | クリック（前週） | 表示回数（前週） | CTR | 順位（前週） |');
    lines.push('|-------|--------|---------|-----|-----|');
    topPages.forEach(r => lines.push(
      `| ${shortUrl(r.keys[0])} | ${withPrevText(r.clicks, r.prev, p => p.clicks)} | ${withPrevText(r.impressions, r.prev, p => p.impressions)} | ${(r.ctr*100).toFixed(1)}% | ${withPrevText(r.position.toFixed(1) + '位', r.prev, p => p.position.toFixed(1) + '位')} |`
    ));
    lines.push('', `_${prevNote(prevFetched.gscPage, 'text')}_`, '');
  }

  if (subjectQueryRows.length > 0) {
    lines.push('---', '');
    lines.push('## 🔀 科目クエリをどのページが受けているか（GSC）');
    lines.push('「⚠️ トップページ」が多い場合、科目ページがトップページに食われています。'
             + '内部リンクや title の差別化で科目ページに寄せる余地があります。', '');
    lines.push('| クエリ | 科目 | 表示中のページ | 判定 | 表示回数 | クリック | 順位 |');
    lines.push('|-------|-----|--------------|-----|---------|--------|-----|');
    subjectQueryRows.forEach(r => lines.push(
      `| ${r.query} | ${r.subject} | ${r.path} | ${r.owner} | ${r.impressions} | ${r.clicks} | ${r.position.toFixed(1)}位 |`
    ));
    lines.push('');
  }

  if (themeQueryRows.length > 0) {
    lines.push('---', '');
    lines.push('## 🧭 テーマページがどのクエリで表示されているか（GSC）');
    lines.push('実技・独学ページは科目名を含まないため「🔀 科目クエリ」では拾えません。'
             + '順位が良いのに表示回数が伸びない場合、狙ったクエリで圏外になっている可能性があります。', '');
    lines.push('| ページ | クエリ | 表示回数 | クリック | 順位 |');
    lines.push('|-------|-------|---------|--------|-----|');
    themeQueryRows.forEach(r => lines.push(
      `| ${r.label} | ${r.query} | ${r.impressions} | ${r.clicks} | ${r.position.toFixed(1)}位 |`
    ));
    lines.push('');
  } else {
    lines.push('---', '');
    lines.push('## 🧭 テーマページがどのクエリで表示されているか（GSC）', '');
    lines.push('_実技・独学ページはいずれのクエリでも表示されていません。'
             + '狙ったクエリで圏外の可能性があります。_', '');
  }

  if (competingQueries.length > 0) {
    lines.push('---', '');
    lines.push('## ⚔️ 複数ページが同じクエリを取り合っているもの（GSC）');
    lines.push('同一クエリに複数ページが表示されている状態です。'
             + '評価が分散するため、どちらを主役にするか決めて整理する候補になります。', '');
    lines.push('| クエリ | ページ | 表示回数 | 順位 |');
    lines.push('|-------|-------|---------|-----|');
    competingQueries.forEach(q => {
      q.pages.forEach((p, i) => lines.push(
        `| ${i === 0 ? q.query : ''} | ${p.path} | ${p.impressions} | ${p.position.toFixed(1)}位 |`
      ));
    });
    lines.push('');
  }

  if (lowCtr.length > 0) {
    lines.push('---', '');
    lines.push('## 🔴 要対応：表示されているがクリックされていないクエリ');
    lines.push('title・descriptionを改善してCTRを上げましょう。', '');
    lines.push('| クエリ | 表示回数 | クリック | CTR | 順位 |');
    lines.push('|-------|---------|--------|-----|-----|');
    lowCtr.forEach(r => lines.push(
      `| ${r.keys[0]} | ${r.impressions} | ${r.clicks} | ${(r.ctr*100).toFixed(1)}% | ${r.position.toFixed(1)}位 |`
    ));
    lines.push('');
  }

  if (opportunity.length > 0) {
    lines.push('---', '');
    lines.push('## 🟡 チャンス：順位5～20位のクエリ');
    lines.push('Xでの発信強化や問題の充実で上位表示が狙えます。', '');
    lines.push('| クエリ | 順位 | 表示回数 | クリック |');
    lines.push('|-------|-----|---------|--------|');
    opportunity.forEach(r => lines.push(
      `| ${r.keys[0]} | ${r.position.toFixed(1)}位 | ${r.impressions} | ${r.clicks} |`
    ));
    lines.push('');
  }

  if (topQueries.length > 0) {
    lines.push('---', '');
    lines.push('## 🟢 好調：クリック数トップクエリ', '');
    lines.push('| クエリ | クリック | 表示回数 | CTR | 順位 |');
    lines.push('|-------|--------|---------|-----|-----|');
    topQueries.forEach(r => lines.push(
      `| ${r.keys[0]} | ${r.clicks} | ${r.impressions} | ${(r.ctr*100).toFixed(1)}% | ${r.position.toFixed(1)}位 |`
    ));
    lines.push('');
  }

  lines.push('---', '');
  lines.push(...crawl.lines);

  lines.push('---', '');
  lines.push(`## 🎯 ${goals.heading}`, '');
  if (goals.fetched) {
    lines.push(`目標：9科目すべてで${GOAL.maxPosition}位以内　→　現在 ${goals.achievedCount} / ${goals.total} 科目（直近${GOAL.days}日）`, '');
    lines.push('| 科目 | 科目名を含む検索での表示 | クリック | 科目ページの平均順位 | 状況 |');
    lines.push('|------|------|------|------|------|');
    goals.rows.forEach(r => lines.push(
      `| ${r.subject} | ${r.impressions} | ${r.clicks} | ${r.position === null ? '–' : r.position.toFixed(1) + '位'} | ${r.status} |`));
  } else {
    lines.push('目標の集計に使う Search Console のデータを取得できませんでした（全科目が表示なしという意味ではありません）。');
  }
  lines.push('');

  lines.push('---', '');
  lines.push('## ✅ 今週の対応チェックリスト');
  lines.push('- [ ] 🔴 CTRが低いクエリのtitle/descriptionを見直す');
  lines.push('- [ ] 🟡 チャンスクエリをXで重点的に発信する');
  lines.push('- [ ] 流入元を確認し、弱いチャネルへの施策を検討する');
  lines.push('- [ ] 📄 ページ別パフォーマンスで科目ページの効果を確認する');
  lines.push('- [ ] 🔎 登録されていない・変更後にまだ読まれていない・変更と同じ日に読まれたページがあれば、Search Console で登録をリクエストする（同じ日のページは、先にページを変えた時刻と比べる）');

  const issueBody = lines.join('\n');
  if (CREATE_ISSUE) {
    await createIssue(`[SEOレポート] ${today}`, issueBody);
    console.log('✅ SEOレポートIssue作成完了');
  } else {
    console.log('ℹ️ Issueの作成をスキップしました（運営数値を公開しないため）。メールのみ送信します。');
  }

  await sendEmail({ today, curr, prev, ga4Rows, ga4PageRows, ga4DeviceRows, topPages, lowCtr, opportunity, goals,
                    affiliateRows, prevAffiliateRows, newReturnRows, landingRows, sourceRows,
                    subjectQueryRows, competingQueries, themeQueryRows, crawl, prevFetched }, issueBody);
  console.log('✅ SEOレポートメール送信完了');
}

// 欄の見本をダミーデータで作って確かめられるよう、直接実行したときだけ main を動かす
if (require.main === module) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { readSitemap, classifyCrawl, buildCrawlSection, attachPrev, withPrevText, prevNote };
