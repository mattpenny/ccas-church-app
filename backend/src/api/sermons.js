import { cors } from '../utils/cors.js';
import { verifyAuth } from './auth.js';

// 為講道結果補上可用的資源 URL
function mapSermon(s) {
    return {
        ...s,
        series_cover: s.series_cover_url || (s.series_cover_key ? `/api/series/${s.series_id}/cover` : null) || null,
        audio_url: s.audio_key ? `/api/sermons/${s.id}/audio` : null,
        pdf_url: s.pdf_key ? `/api/sermons/${s.id}/pdf` : null
    };
}

export async function getSermons(request, env) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }

    try {
        const url = new URL(request.url);
        const type = url.searchParams.get('type') || 'all';
        const seriesId = url.searchParams.get('series_id') || null; // 'none' = 單次講道
        const limit = parseInt(url.searchParams.get('limit')) || 100;
        const offset = parseInt(url.searchParams.get('offset')) || 0;
        
        const isAuth = await verifyAuth(request, env);
        let query = 'SELECT * FROM sermons';
        let params = [];
        
        if (!isAuth) {
            query += ' WHERE published = 1';
        }
        
        if (seriesId !== null) {
            if (seriesId === 'none') {
                query += isAuth ? ' WHERE series_id IS NULL' : ' AND series_id IS NULL';
            } else {
                query += isAuth ? ' WHERE series_id = ?' : ' AND series_id = ?';
                params.push(seriesId);
            }
        }
        
        if (type !== 'all') {
            query += isAuth ? ' WHERE type = ?' : ' AND type = ?';
            params.push(type);
        }
        
        query += ' ORDER BY date DESC, id DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);
        
        const { results } = await env.DB.prepare(query)
            .bind(...params)
            .all();
        
        return new Response(JSON.stringify({
            success: true,
            data: (results || []).map(mapSermon),
            total: results ? results.length : 0,
            limit,
            offset
        }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({
            success: false,
            error: 'Internal server error'
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

// 重新排序講道（系列內手動排序）：接收 { ids: [6, 5, 7] }，依陣列順序寫入 sort_order = 0, 1, 2...
export async function reorderSermons(request, env) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }
    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({ success: false, error: '未授權' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const data = await request.json();
        const ids = Array.isArray(data.ids)
            ? data.ids.map(Number).filter(n => !isNaN(n))
            : null;

        if (!ids || ids.length === 0) {
            return new Response(JSON.stringify({ success: false, error: '請提供講道 ID 順序陣列' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const stmts = ids.map((id, index) =>
            env.DB.prepare('UPDATE sermons SET sort_order = ? WHERE id = ?').bind(index, id)
        );
        await env.DB.batch(stmts);

        return new Response(JSON.stringify({ success: true, message: '排序更新成功' }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({ success: false, error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

export async function getSermon(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }

    try {
        const { id } = params;
        const { results } = await env.DB.prepare(
            `SELECT s.*, ser.title AS series_title,
                    ser.cover_url AS series_cover_url, ser.cover_key AS series_cover_key
             FROM sermons s LEFT JOIN sermon_series ser ON s.series_id = ser.id
             WHERE s.id = ?`
        ).bind(id).all();
        
        if (!results || results.length === 0) {
            return new Response(JSON.stringify({
                success: false,
                error: 'Sermon not found'
            }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }
        
        return new Response(JSON.stringify({
            success: true,
            data: mapSermon(results[0])
        }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({
            success: false,
            error: 'Internal server error'
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

export async function createSermon(request, env) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }

    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({
            success: false,
            error: 'Unauthorized'
        }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const data = await request.json();
        const required = ['title', 'speaker', 'date'];
        for (const field of required) {
            if (!data[field]) {
                return new Response(JSON.stringify({
                    success: false,
                    error: `Missing required field: ${field}`
                }), {
                    status: 400,
                    headers: { 'Content-Type': 'application/json', ...cors(request) }
                });
            }
        }

        // Handle YouTube video URL / ID extraction
        let youtubeUrl = data.youtube_url || data.video_url || null;
        let videoId = data.video_id || '';

        if (youtubeUrl && !videoId) {
            const match = youtubeUrl.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/);
            if (match) videoId = match[1];
        } else if (videoId && !youtubeUrl) {
            youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
        }

        // video_id has a NOT NULL constraint, so ensure a fallback string exists
        if (!videoId) {
            videoId = 'N/A';
        }

        // 手動排序：新講道加入系列時，自動排在該系列最尾（除非明確指定 sort_order）
        let sortOrder = data.sort_order !== undefined && data.sort_order !== null && data.sort_order !== ''
            ? Number(data.sort_order)
            : null;
        if (sortOrder === null) {
            const seriesIdNum = Number(data.series_id) || null;
            if (seriesIdNum) {
                const maxRow = await env.DB.prepare(
                    'SELECT IFNULL(MAX(sort_order), -1) + 1 AS next_order FROM sermons WHERE series_id = ?'
                ).bind(seriesIdNum).all();
                sortOrder = (maxRow.results && maxRow.results[0]) ? maxRow.results[0].next_order : 0;
            } else {
                sortOrder = 0;
            }
        }

        const result = await env.DB.prepare(`
            INSERT INTO sermons (
                title, title_en, speaker, speaker_en, date, date_short,
                video_id, youtube_url, duration, description, description_en,
                type, thumbnail_url, published, sort_order, series_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
            data.title,
            data.title_en || data.title,
            data.speaker,
            data.speaker_en || data.speaker,
            data.date,
            data.date_short || data.date,
            videoId,
            youtubeUrl,
            data.duration || null,
            data.description || '',
            data.description_en || data.description || '',
            data.type || 'video',
            data.thumbnail_url || (videoId !== 'N/A' ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : null),
            data.published !== undefined ? Number(data.published) : 1,
            sortOrder,
            data.series_id !== undefined ? Number(data.series_id) || null : null
        ).run();

        const { results } = await env.DB.prepare(
            'SELECT * FROM sermons WHERE id = ?'
        ).bind(result.meta.last_row_id).all();

        return new Response(JSON.stringify({
            success: true,
            data: mapSermon(results[0]),
            message: 'Sermon created successfully'
        }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('Create Sermon Error:', error.message);
        return new Response(JSON.stringify({
            success: false,
            error: 'Internal server error'
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

export async function updateSermon(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }

    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({
            success: false,
            error: 'Unauthorized'
        }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const { id } = params;
        const data = await request.json();

        const fields = [];
        const values = [];
        
        const allowedFields = [
            'title', 'title_en', 'speaker', 'speaker_en', 'date', 'date_short',
            'video_id', 'youtube_url', 'duration', 'description', 'description_en',
            'type', 'thumbnail_url', 'published', 'sort_order', 'series_id'
        ];
        
        for (const field of allowedFields) {
            if (data[field] !== undefined) {
                fields.push(`${field} = ?`);
                values.push(data[field]);
            }
        }
        
        if (fields.length === 0) {
            return new Response(JSON.stringify({
                success: false,
                error: 'No fields to update'
            }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        values.push(id);
        const query = `UPDATE sermons SET ${fields.join(', ')} WHERE id = ?`;
        
        await env.DB.prepare(query).bind(...values).run();

        const { results } = await env.DB.prepare(
            'SELECT * FROM sermons WHERE id = ?'
        ).bind(id).all();

        return new Response(JSON.stringify({
            success: true,
            data: mapSermon(results[0]),
            message: 'Sermon updated successfully'
        }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({
            success: false,
            error: 'Internal server error'
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

export async function deleteSermon(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }

    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({
            success: false,
            error: 'Unauthorized'
        }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const { id } = params;

        // 一併刪除 R2 中的音頻與 PDF 檔案
        const { results } = await env.DB.prepare(
            'SELECT audio_key, pdf_key FROM sermons WHERE id = ?'
        ).bind(id).all();

        if (env.R2 && results && results.length > 0) {
            if (results[0].audio_key) {
                await env.R2.delete(results[0].audio_key);
            }
            if (results[0].pdf_key) {
                await env.R2.delete(results[0].pdf_key);
            }
        }

        await env.DB.prepare(
            'DELETE FROM sermons WHERE id = ?'
        ).bind(id).run();

        return new Response(JSON.stringify({
            success: true,
            message: 'Sermon deleted successfully'
        }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({
            success: false,
            error: 'Internal server error'
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}
// ============================================================
// 講道音頻 (MP3) - 上傳 / 播放 / 刪除
// GET 支援 HTTP Range，可拖動播放進度
// ============================================================

const MAX_AUDIO_SIZE = 90 * 1024 * 1024; // 90MB（Workers 請求上限）

export async function uploadSermonAudio(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }
    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({ success: false, error: '未授權' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const { id } = params;
        const { results } = await env.DB.prepare('SELECT * FROM sermons WHERE id = ?').bind(id).all();
        if (!results || results.length === 0) {
            return new Response(JSON.stringify({ success: false, error: '講道不存在' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const formData = await request.formData();
        const audio = formData.get('audio');
        if (!audio) {
            return new Response(JSON.stringify({ success: false, error: '請選擇音頻檔案' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        if (!audio.type.startsWith('audio/') && audio.type !== 'application/octet-stream') {
            return new Response(JSON.stringify({ success: false, error: '不支援的檔案格式，請上傳 MP3 音頻' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        if (audio.size > MAX_AUDIO_SIZE) {
            return new Response(JSON.stringify({ success: false, error: '音頻檔案太大（上限 90MB）' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const audioKey = `sermons/${id}/audio.mp3`;

        if (env.R2) {
            if (results[0].audio_key) {
                await env.R2.delete(results[0].audio_key);
            }
            await env.R2.put(audioKey, audio.stream(), {
                httpMetadata: {
                    contentType: 'audio/mpeg',
                    contentDisposition: `inline; filename="${audio.name}"`
                },
                customMetadata: {
                    'sermon-id': String(id),
                    'sermon-title': results[0].title || '',
                    'speaker': results[0].speaker || ''
                }
            });
        }

        await env.DB.prepare(
            'UPDATE sermons SET audio_key = ?, audio_name = ?, audio_size = ? WHERE id = ?'
        ).bind(audioKey, audio.name, audio.size, id).run();

        const updated = await env.DB.prepare('SELECT * FROM sermons WHERE id = ?').bind(id).all();

        return new Response(JSON.stringify({
            success: true,
            data: mapSermon(updated.results[0]),
            message: '音頻上傳成功'
        }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({ success: false, error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}
export async function getSermonAudio(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }

    try {
        const { id } = params;
        const { results } = await env.DB.prepare(
            'SELECT audio_key, audio_name FROM sermons WHERE id = ?'
        ).bind(id).all();

        if (!results || results.length === 0 || !results[0].audio_key) {
            return new Response(JSON.stringify({ success: false, error: '此講道尚無音頻' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        if (!env.R2) {
            return new Response(JSON.stringify({ success: false, error: 'R2 儲存未設置' }), {
                status: 500,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const audioKey = results[0].audio_key;

        // 先取得檔案總大小（R2 head 不讀取內容，成本低）
        const head = await env.R2.head(audioKey);
        if (!head) {
            return new Response(JSON.stringify({ success: false, error: '音頻檔案不存在' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const size = head.size;
        const commonHeaders = {
            'Content-Type': 'audio/mpeg',
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=3600',
            ...cors(request)
        };

        // 解析 Range 請求（Apple Podcasts / 瀏覽器會用 bytes=0- 先探測是否支援 byte range）
        const rangeHeader = request.headers.get('Range');
        let rangeStart = null;
        let rangeEnd = null;

        if (rangeHeader) {
            const match = /^\s*bytes=(\d*)-(\d*)\s*$/i.exec(rangeHeader);
            if (match) {
                const hasStart = match[1] !== '';
                const hasEnd = match[2] !== '';

                if (hasStart && hasEnd) {
                    // bytes=START-END
                    rangeStart = parseInt(match[1], 10);
                    rangeEnd = Math.min(parseInt(match[2], 10), size - 1);
                } else if (hasStart) {
                    // bytes=START-（最常見：App 只要求起點）
                    rangeStart = parseInt(match[1], 10);
                    rangeEnd = size - 1;
                } else if (hasEnd) {
                    // bytes=-N（最後 N 個位元組）
                    rangeStart = Math.max(0, size - parseInt(match[2], 10));
                    rangeEnd = size - 1;
                }

                // 不合法的範圍（起點超出檔案大小）→ 依 RFC 回傳 416
                if (rangeStart !== null && rangeStart >= size) {
                    return new Response('Range Not Satisfiable', {
                        status: 416,
                        headers: { ...commonHeaders, 'Content-Range': `bytes */${size}` }
                    });
                }
            }
        }

        // --- 回傳 206 Partial Content ---
        if (rangeStart !== null) {
            const length = rangeEnd - rangeStart + 1;
            const chunk = await env.R2.get(audioKey, {
                range: { offset: rangeStart, length }
            });

            if (!chunk) {
                return new Response(JSON.stringify({ success: false, error: '音頻檔案不存在' }), {
                    status: 404,
                    headers: { 'Content-Type': 'application/json', ...cors(request) }
                });
            }

            return new Response(chunk.body, {
                status: 206,
                headers: {
                    ...commonHeaders,
                    'Content-Range': `bytes ${rangeStart}-${rangeEnd}/${size}`,
                    'Content-Length': String(length)
                }
            });
        }

        // --- 一般完整下載（無 Range）---
        const object = await env.R2.get(audioKey);
        if (!object) {
            return new Response(JSON.stringify({ success: false, error: '音頻檔案不存在' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        return new Response(object.body, {
            headers: {
                ...commonHeaders,
                'Content-Length': String(size)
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
export async function deleteSermonAudio(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }
    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({ success: false, error: '未授權' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const { id } = params;
        const { results } = await env.DB.prepare(
            'SELECT audio_key FROM sermons WHERE id = ?'
        ).bind(id).all();

        if (results && results.length > 0 && results[0].audio_key) {
            if (env.R2) {
                await env.R2.delete(results[0].audio_key);
            }
            await env.DB.prepare(
                'UPDATE sermons SET audio_key = NULL, audio_name = NULL, audio_size = NULL WHERE id = ?'
            ).bind(id).run();
        }

        return new Response(JSON.stringify({ success: true, message: '音頻刪除成功' }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({ success: false, error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

// ============================================================
// 講道大綱 PDF - 上傳 / 檢視 / 刪除
// 讓會眾一邊聽道、一邊看 PDF
// ============================================================

const MAX_PDF_SIZE = 20 * 1024 * 1024; // 20MB

export async function uploadSermonPdf(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }
    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({ success: false, error: '未授權' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const { id } = params;
        const { results } = await env.DB.prepare('SELECT * FROM sermons WHERE id = ?').bind(id).all();
        if (!results || results.length === 0) {
            return new Response(JSON.stringify({ success: false, error: '講道不存在' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const formData = await request.formData();
        const pdf = formData.get('pdf');
        if (!pdf) {
            return new Response(JSON.stringify({ success: false, error: '請選擇 PDF 檔案' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        if (pdf.type !== 'application/pdf') {
            return new Response(JSON.stringify({ success: false, error: '請上傳 PDF 檔案' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        if (pdf.size > MAX_PDF_SIZE) {
            return new Response(JSON.stringify({ success: false, error: 'PDF 檔案太大（上限 20MB）' }), {
                status: 400,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const pdfKey = `sermons/${id}/outline.pdf`;

        if (env.R2) {
            if (results[0].pdf_key) {
                await env.R2.delete(results[0].pdf_key);
            }
            await env.R2.put(pdfKey, pdf.stream(), {
                httpMetadata: {
                    contentType: 'application/pdf',
                    contentDisposition: `inline; filename="${pdf.name}"`
                },
                customMetadata: {
                    'sermon-id': String(id),
                    'sermon-title': results[0].title || ''
                }
            });
        }

        await env.DB.prepare(
            'UPDATE sermons SET pdf_key = ?, pdf_name = ?, pdf_size = ? WHERE id = ?'
        ).bind(pdfKey, pdf.name, pdf.size, id).run();

        const updated = await env.DB.prepare('SELECT * FROM sermons WHERE id = ?').bind(id).all();

        return new Response(JSON.stringify({
            success: true,
            data: mapSermon(updated.results[0]),
            message: 'PDF 上傳成功'
        }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({ success: false, error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

export async function getSermonPdf(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }

    try {
        const { id } = params;
        const { results } = await env.DB.prepare(
            'SELECT pdf_key, pdf_name FROM sermons WHERE id = ?'
        ).bind(id).all();

        if (!results || results.length === 0 || !results[0].pdf_key) {
            return new Response(JSON.stringify({ success: false, error: '此講道尚無 PDF' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        if (!env.R2) {
            return new Response(JSON.stringify({ success: false, error: 'R2 儲存未設置' }), {
                status: 500,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const object = await env.R2.get(results[0].pdf_key);
        if (!object) {
            return new Response(JSON.stringify({ success: false, error: 'PDF 檔案不存在' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json', ...cors(request) }
            });
        }

        const headers = {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `inline; filename="${results[0].pdf_name}"`,
            'Cache-Control': 'public, max-age=3600',
            ...cors(request)
        };

        return new Response(object.body, { headers });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({ success: false, error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}

export async function deleteSermonPdf(request, env, params) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { headers: cors(request) });
    }
    if (!(await verifyAuth(request, env))) {
        return new Response(JSON.stringify({ success: false, error: '未授權' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }

    try {
        const { id } = params;
        const { results } = await env.DB.prepare(
            'SELECT pdf_key FROM sermons WHERE id = ?'
        ).bind(id).all();

        if (results && results.length > 0 && results[0].pdf_key) {
            if (env.R2) {
                await env.R2.delete(results[0].pdf_key);
            }
            await env.DB.prepare(
                'UPDATE sermons SET pdf_key = NULL, pdf_name = NULL, pdf_size = NULL WHERE id = ?'
            ).bind(id).run();
        }

        return new Response(JSON.stringify({ success: true, message: 'PDF 刪除成功' }), {
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    } catch (error) {
        console.error('API error:', error && error.message);
        return new Response(JSON.stringify({ success: false, error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...cors(request) }
        });
    }
}
