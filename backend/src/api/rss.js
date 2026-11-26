import { cors } from '../utils/cors.js';

function esc(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function toRfc822(dateStr) {
    if (!dateStr) return new Date().toUTCString();
    const d = new Date(dateStr);
    return isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}

// 檢查 iTunes owner email 是否為有效格式（Apple/Spotify 對無效 email 會警告）
function isValidEmail(email) {
    return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

// iTunes duration 需符合 H:MM:SS / HH:MM:SS / MM:SS；不合規就省略，避免空標籤警告
function itunesDuration(value) {
    const v = String(value || '').trim();
    if (!v) return '';
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(v)) return v;
    const m = v.match(/^(\d{1,2})\s*[分:]\s*(\d{1,2})\s*(?:秒)?$/);
    if (m) return `${m[1]}:${m[2].padStart(2, '0')}`;
    return '';
}

// Apple/Spotify 對 <description>/<itunes:summary> 上限約 4000 字元
function clampText(value, max = 4000) {
    const s = String(value || '').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// 產生 Podcast RSS 2.0 + iTunes namespace 的 XML
// 只包含有 MP3 音頻的已發布講道
// params.seriesId：若指定，只輸出該系列的講道（獨立 Podcast Feed，供各系列分開提交到播客平台）

export async function getRssFeed(request, env, params = {}) {
    try {
        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: cors(request) });
        }

        const url = new URL(request.url);
        const base = `${url.protocol}//${url.host}`;
        const seriesId = params.seriesId ? Number(params.seriesId) : null;

        const { results: settingRows } = await env.DB.prepare('SELECT key, value FROM settings').all();
        const settings = {};
        (settingRows || []).forEach(s => { settings[s.key] = s.value; });

        const siteTitle = settings.site_title || 'CCAC Granada Hills';
        const podcastDescDefault = settings.podcast_description || settings.site_description || 'CCAC Granada Hills 基督教會講道音頻 Podcast';
        const podcastAuthor = settings.podcast_author || 'CCAC Granada Hills';
        const podcastImage = settings.podcast_image_url || '';
        // 不再內建個人 email 作為後備值；請於後台設定 podcast_email
        // （未設定時 feed 不會輸出 <itunes:owner>，亦不會洩漏任何個人資料）
        const podcastEmail = settings.podcast_email || '';
        const channelLink = settings.website_url || 'https://ccacgranadahills.org';

        // 系列封面網址：Apple Podcasts 抓取節目封面時需要帶副檔名的圖片網址
        // （無副檔名的 /api/series/<id>/cover 會被 Apple 忽略，封面顯示不出来），
        // 因此一律產生帶副檔名的絕對網址，副檔名取自 R2 封面檔名。
        const artworkFor = (sid, coverUrlValue, coverKeyValue) => {
            if (coverKeyValue) {
                const m = String(coverKeyValue).match(/\.(jpe?g|png)$/i);
                return `${base}/api/series/${sid}/cover.${m ? m[1].toLowerCase() : 'jpg'}`;
            }
            if (coverUrlValue) {
                const u = String(coverUrlValue).trim();
                if (!u) return '';
                const abs = /^https?:\/\//i.test(u) ? u : `${base}${u.startsWith('/') ? u : `/${u}`}`;
                const cm = abs.match(/\/api\/series\/(\d+)\/cover$/);
                if (cm) return `${base}/api/series/${cm[1]}/cover.jpg`;
                return abs;
            }
            return '';
        };

        // --- 若為系列 Feed，先讀取系列資訊 ---
        let series = null;
        if (seriesId) {
            const { results: seriesRows } = await env.DB.prepare(
                'SELECT * FROM sermon_series WHERE id = ?'
            ).bind(seriesId).all();
            series = (seriesRows || [])[0] || null;
            if (!series) {
                return new Response('Series not found', {
                    status: 404,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...cors(request) }
                });
            }
        }

        let podcastTitle = settings.podcast_title || `${siteTitle} 講道`;
        let podcastDesc = podcastDescDefault;
        let channelImage = podcastImage;
        if (series) {
            // 系列 Feed 標題：一律使用系列名稱。每個系列在播客平台是獨立節目，
            // 名稱不可共用；不再讀取 podcast_series_title 全域設定
            // （該舊設定曾令所有系列共用同一個節目名稱）。
            podcastTitle = series.title || series.title_en;
            podcastDesc = series.description || series.description_en || `${series.title} 系列講道 - ${siteTitle}`;
            const seriesArtwork = artworkFor(series.id, series.cover_url, series.cover_key);
            if (seriesArtwork) {
                channelImage = seriesArtwork;
            }
        }
        const feedPath = seriesId ? `/feed/series/${seriesId}.xml` : '/feed.xml';

        // Podcast Namespace (PSP-1) 要求的永久唯一識別碼 <podcast:guid>。
        // 優先使用後台設定值，確保重新部署／換網域後仍保持不變（避免平台上重複建立節目）。
        // 未設定時，以 feed 本身的 URL 產生一組穩定 GUID。
        const podcastGuid = String(settings.podcast_guid || '').trim()
            || `ccac-podcast-${seriesId ? `series-${seriesId}` : 'all'}-${new URL(`${base}${feedPath}`).host.replace(/[^a-z0-9]/gi, '-').toLowerCase()}`;

        let sql = `
            SELECT s.*,
                   ser.title AS series_title,
                   ser.cover_url AS series_cover_url,
                   ser.cover_key AS series_cover_key
            FROM sermons s
            LEFT JOIN sermon_series ser ON s.series_id = ser.id
            WHERE s.published = 1 AND s.audio_key IS NOT NULL AND s.audio_key <> ''
        `;
        const binds = [];
        if (seriesId) {
            sql += ' AND s.series_id = ?';
            binds.push(seriesId);
        }
        sql += seriesId
            ? ' ORDER BY s.sort_order ASC, s.date DESC, s.id DESC'
            : ' ORDER BY s.date DESC, s.id DESC';

        const { results: sermons } = await env.DB.prepare(sql).bind(...binds).all();

        // 系列 Feed 的頻道作者（Apple 顯示為 Artist）：使用該系列講道中最常見的講員，
        // 而非全域 podcast_author（教會名稱）。總 Feed 則維持教會名稱不變。
        let channelAuthor = podcastAuthor;
        if (series) {
            const speakerCounts = {};
            (sermons || []).forEach(s => {
                const sp = String(s.speaker || '').trim();
                if (sp) speakerCounts[sp] = (speakerCounts[sp] || 0) + 1;
            });
            const topSpeaker = Object.keys(speakerCounts)
                .sort((a, b) => speakerCounts[b] - speakerCounts[a])[0];
            if (topSpeaker) channelAuthor = topSpeaker;
        }

        const items = (sermons || []).map(s => {
            const audioUrl = `${base}/api/sermons/${s.id}/audio.mp3`;
            const hasVideo = s.video_id && s.video_id !== 'N/A' && s.video_id !== 'dQw4w9WgXcQ';
            const link = hasVideo && s.youtube_url ? s.youtube_url : audioUrl;
            // 單集封面：優先使用該集的系列封面，其次講道縮圖，最後才退回節目封面
            // （系列封面已統一處理成 3000x3000 方形，符合 Apple 對單集封面的要求）
            const episodeImage = artworkFor(s.series_id, s.series_cover_url, s.series_cover_key)
                || s.thumbnail_url
                || channelImage
                || '';
            const description = clampText(s.description || (s.series_title
                ? `${s.series_title.replace(/系列$/, '')}系列講道`
                : ''));
            const duration = itunesDuration(s.duration);

            return `
    <item>
      <title>${esc(s.title)}</title>
      <link>${esc(link)}</link>
      <guid isPermaLink="false">${esc(`${base}${feedPath}#${s.id}`)}</guid>
      <pubDate>${toRfc822(s.date)}</pubDate>
      <description>${esc(description)}</description>
      <enclosure url="${esc(audioUrl)}" length="${s.audio_size || 0}" type="audio/mpeg"/>
      <itunes:author>${esc(s.speaker)}</itunes:author>
      <itunes:subtitle>${esc(s.series_title || '')}</itunes:subtitle>
      <itunes:summary>${esc(description)}</itunes:summary>
      ${duration ? `<itunes:duration>${duration}</itunes:duration>` : ''}
      <itunes:episode>${s.sort_order !== null && s.sort_order !== undefined ? Number(s.sort_order) + 1 : s.id}</itunes:episode>
      <itunes:explicit>false</itunes:explicit>
      ${episodeImage ? `<itunes:image href="${esc(episodeImage)}"/>` : ''}
    </item>`;
        }).join('\n');

        // 頻道層級封面：優先使用設定值，其次系列封面，再其次講道縮圖
        // （iTunes/Apple 要求節目封面必填，缺封面會被退件，因此盡量找出一張可用圖片）
        const fallbackArtwork = (sermons || []).map(s =>
            artworkFor(s.series_id, s.series_cover_url, s.series_cover_key)
            || s.thumbnail_url
            || ''
        ).find(u => u) || '';
        const channelArtwork = channelImage || fallbackArtwork;

        // 只有當 name 與有效 email 都存在時才輸出 <itunes:owner>（Apple/Spotify 會驗證 email）
        const ownerBlock = (isValidEmail(podcastEmail) && String(podcastAuthor || '').trim())
            ? `\n    <itunes:owner>\n      <itunes:name>${esc(podcastAuthor)}</itunes:name>\n      <itunes:email>${esc(podcastEmail.trim())}</itunes:email>\n    </itunes:owner>`
            : '';

        const podcastDescClamped = clampText(podcastDesc);

        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>${esc(podcastTitle)}</title>
    <link>${esc(channelLink)}</link>
    <description>${esc(podcastDescClamped)}</description>
    <language>zh-tw</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <atom:link href="${esc(`${base}${feedPath}`)}" rel="self" type="application/rss+xml"/>
    <itunes:author>${esc(channelAuthor)}</itunes:author>
    <itunes:summary>${esc(podcastDescClamped)}</itunes:summary>
    ${ownerBlock}
    <itunes:category text="Religion &amp; Spirituality">
      <itunes:category text="Christianity"/>
    </itunes:category>
    <itunes:explicit>false</itunes:explicit>
    <podcast:guid>${esc(podcastGuid)}</podcast:guid>
    ${channelArtwork ? `\n    <itunes:image href="${esc(channelArtwork)}"/>
    <image>
      <url>${esc(channelArtwork)}</url>
      <title>${esc(podcastTitle)}</title>
      <link>${esc(channelLink)}</link>
    </image>` : ''}
${items}
  </channel>
</rss>`;

        return new Response(xml, {
            headers: {
                'Content-Type': 'application/rss+xml; charset=utf-8',
                'Cache-Control': 'public, max-age=600',
                ...cors(request)
            }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({ success: false, error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}