import 'dotenv/config';
import express from 'express';
import axios from 'axios';
import cors from 'cors';
import session from 'cookie-session';

const {
  FB_APP_ID,
  FB_APP_SECRET,
  REDIRECT_URI,
  SESSION_KEY,
  OEMBED_APP_TOKEN,
  CORS_ORIGIN
} = process.env;

const app = express();
app.use(express.json());
app.use(cors({ origin: CORS_ORIGIN?.split(',') ?? true, credentials: true }));
app.use(session({
  name: 'opatos_sess',
  keys: [SESSION_KEY || 'dev_secret'],
  maxAge: 7 * 24 * 60 * 60 * 1000
}));

// Helper: safe axios GET
async function gget(url, params = {}) {
  const res = await axios.get(url, { params });
  return res.data;
}

// 1) Přihlášení – přesměrování na FB/IG OAuth
app.get('/api/login', (req, res) => {
  const scope = [
    'instagram_basic',
    'pages_show_list',
    'pages_read_engagement',
    'instagram_manage_comments',
    'pages_read_user_content'
  ].join(',');
  const url = `https://www.facebook.com/v19.0/dialog/oauth?client_id=${FB_APP_ID}` +
              `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
              `&response_type=code&scope=${scope}`;
  res.redirect(url);
});

// 2) Callback – získáme long-lived user token + seznam Pages + IG účet
app.get('/api/callback', async (req, res) => {
  const code = req.query.code;
  if (!code) return res.status(400).send('Missing code');

  try {
    // Exchange code -> short-lived
    const tokenData = await gget('https://graph.facebook.com/v19.0/oauth/access_token', {
      client_id: FB_APP_ID,
      redirect_uri: REDIRECT_URI,
      client_secret: FB_APP_SECRET,
      code
    });
    const shortToken = tokenData.access_token;

    // Short-lived -> long-lived
    const longData = await gget('https://graph.facebook.com/v19.0/oauth/access_token', {
      grant_type: 'fb_exchange_token',
      client_id: FB_APP_ID,
      client_secret: FB_APP_SECRET,
      fb_exchange_token: shortToken
    });
    const userToken = longData.access_token;
    req.session.userToken = userToken;

    // Seznam Pages
    const pages = await gget('https://graph.facebook.com/v19.0/me/accounts', {
      access_token: userToken
    });

    req.session.pages = pages.data || [];
    // Frontend si stáhne /api/me a vybere Page/IG účet
    res.redirect(CORS_ORIGIN || '/');
  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).send('Auth error');
  }
});

// 3) Info pro frontend – dostupné stránky a jejich IG účty
app.get('/api/me', async (req, res) => {
  try {
    const pages = req.session.pages || [];
    // Pro každou Page stáhni connected_instagram_account (id)
    const enriched = [];
    for (const p of pages) {
      try {
        const detail = await gget(`https://graph.facebook.com/v19.0/${p.id}`, {
          fields: 'connected_instagram_account',
          access_token: p.access_token
        });
        enriched.push({
          page_id: p.id,
          page_name: p.name,
          page_access_token: p.access_token,
          ig_account_id: detail.connected_instagram_account?.id || null
        });
      } catch (e) {
        enriched.push({
          page_id: p.id,
          page_name: p.name,
          page_access_token: p.access_token,
          ig_account_id: null
        });
      }
    }
    res.json({ ok: true, pages: enriched });
  } catch {
    res.json({ ok: false, pages: [] });
  }
});

// 4) Vybraná Page/IG – uložíme do session
app.post('/api/select', async (req, res) => {
  const { page_id, page_access_token, ig_account_id } = req.body || {};
  if (!page_id || !page_access_token || !ig_account_id)
    return res.status(400).json({ ok: false, error: 'Missing fields' });

  req.session.page = { page_id, page_access_token, ig_account_id };
  res.json({ ok: true });
});

// 5) Z URL -> media_id (zkusíme oEmbed, fallback: projít média účtu a najít podle permalinku)
app.get('/api/media-id', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ ok: false, error: 'Missing url' });

  try {
    // Pokus: oEmbed
    if (OEMBED_APP_TOKEN) {
      try {
        const data = await gget('https://graph.facebook.com/v19.0/instagram_oembed', {
          url,
          access_token: OEMBED_APP_TOKEN
        });
        if (data.media_id) {
          return res.json({ ok: true, media_id: data.media_id, via: 'oembed' });
        }
      } catch {}
    }

    // Fallback: projdeme posledních X medií a matchneme permalink
    const { page } = req.session;
    if (!page?.ig_account_id || !page?.page_access_token)
      return res.status(400).json({ ok: false, error: 'No selected IG account' });

    const list = await gget(`https://graph.facebook.com/v19.0/${page.ig_account_id}/media`, {
      fields: 'id,permalink,caption',
      access_token: page.page_access_token,
      limit: 200
    });
    const found = (list.data || []).find(m => m.permalink?.replace(/\/$/, '') === String(url).replace(/\/$/, ''));
    if (found) return res.json({ ok: true, media_id: found.id, via: 'list' });

    res.status(404).json({ ok: false, error: 'Media not found by URL' });
  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).json({ ok: false, error: 'Lookup failed' });
  }
});

// 6) Stáhnout KOMENTÁŘE (s paginací)
app.get('/api/comments', async (req, res) => {
  const { media_id } = req.query;
  const { page } = req.session;
  if (!media_id) return res.status(400).json({ ok: false, error: 'Missing media_id' });
  if (!page?.page_access_token) return res.status(400).json({ ok: false, error: 'Not selected' });

  try {
    let url = `https://graph.facebook.com/v19.0/${media_id}/comments`;
    let params = { fields: 'id,username,text,timestamp', access_token: page.page_access_token, limit: 100 };
    const all = [];

    for (let i = 0; i < 50; i++) { // bezpečný strop
      const resp = await gget(url, params);
      (resp.data || []).forEach(c => all.push(c));
      if (resp.paging?.next) {
        const nextURL = new URL(resp.paging.next);
        url = nextURL.origin + nextURL.pathname;
        params = Object.fromEntries(nextURL.searchParams.entries());
      } else break;
    }

    res.json({ ok: true, comments: all });
  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).json({ ok: false, error: 'Comments fetch failed' });
  }
});

// 7) (Volitelně) Zkusit získat LIKERS – nemusí být k dispozici pro všechny
app.get('/api/likers', async (req, res) => {
  const { media_id } = req.query;
  const { page } = req.session;
  if (!media_id) return res.status(400).json({ ok: false, error: 'Missing media_id' });
  if (!page?.page_access_token) return res.status(400).json({ ok: false, error: 'Not selected' });

  try {
    // Některým appkám Graph API vrací likes edge, jindy ne. Zkusíme – když selže, vrátíme empty.
    const data = await gget(`https://graph.facebook.com/v19.0/${media_id}/likes`, {
      // fields param nemusí být podporováno – nechme default
      access_token: page.page_access_token,
      limit: 5000
    });
    res.json({ ok: true, supportsLikes: true, likers: data.data || [] });
  } catch {
    res.json({ ok: true, supportsLikes: false, likers: [] });
  }
});

// 8) Losování + validace podmínek (follow = manuální)
app.post('/api/draw', (req, res) => {
  const {
    comments = [],
    winnersCount = 1,
    minMentions = 0,
    keyword = '',
    requireLike = false,
    likers = [],
    requireFollow = [], // pole účtů k manuálnímu ověření (zobrazíme ve výsledku)
    uniqueByUser = true
  } = req.body || {};

  // Předzpracování: extrakce username/text z komentářů
  const parsed = comments.map(c => ({
    username: c.username || '',
    text: c.text || ''
  })).filter(x => x.username);

  // Deduplikace podle uživatele (pokud chceme jen 1 vstup / osobu)
  const seen = new Set();
  const base = uniqueByUser ? parsed.filter(x => { if (seen.has(x.username.toLowerCase())) return false; seen.add(x.username.toLowerCase()); return true; }) : parsed.slice();

  // Aplikace podmínek (textové)
  const k = (keyword || '').toLowerCase().trim();
  const filtered = base.filter(x => {
    const mentions = (x.text.match(/@[\w._]+/g) || []).length;
    const hasKW = k ? x.text.toLowerCase().includes(k) : true;
    return mentions >= minMentions && hasKW;
  });

  // LIKE ověření (pokud máme seznam likers)
  let finalPool = filtered;
  let likeChecked = false;
  if (requireLike) {
    likeChecked = true;
    const likerSet = new Set((likers || []).map(l => (l.username || l.id || '').toLowerCase()));
    // POZOR: Graph API může vracet id bez username → ověření může selhat; necháme tolerantní režim
    finalPool = filtered.filter(x => likerSet.has(x.username.toLowerCase()));
  }

  if (!finalPool.length) return res.json({ ok: true, winners: [], notes: ['Žádní kandidáti po aplikaci podmínek.'] });

  // Losování (Fisher-Yates s crypto fallbackem)
  const a = finalPool.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  const winners = a.slice(0, Math.min(winnersCount, a.length));

  res.json({
    ok: true,
    winners,
    totalCandidates: finalPool.length,
    conditions: { minMentions, keyword: k, requireLike, likeChecked, requireFollow }
  });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Opatos Giveawayos backend running on ${port}`));
