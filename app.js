// ============================================================
// Party Room Salary Calculator
// ============================================================

// --- Default Settings ---
const DEFAULT_SETTINGS = {
    rates: {
        normalBefore: 55,
        normalAfter: 70,
        bossBefore: 60,
        bossAfter: 70
    },
    transport: 30,
    bonus: { tier10: 500, tier5: 200 },
    bosses: ['Leonard', 'Gordon', 'Viann', 'Vivian'],
    fulltime: []
};

// --- State ---
let settings = loadSettings();
let entries = [];       // parsed shift entries
let adjustments = [];   // manual training/others adjustments
let lastResults = null;

// ============================================================
// Settings persistence
// ============================================================
function loadSettings() {
    try {
        const saved = localStorage.getItem('salary-settings');
        if (saved) {
            const s = JSON.parse(saved);
            // Migrate: ensure geminiKey exists
            if (!s.geminiKey) s.geminiKey = '';
            if (!s.sheetsToken) s.sheetsToken = '';
            return s;
        }
    } catch (e) {}
    const s = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    s.geminiKey = '';
    s.sheetsToken = '';
    return s;
}

function saveSettings() {
    settings.rates.normalBefore = num('rate-normal-before');
    settings.rates.normalAfter = num('rate-normal-after');
    settings.rates.bossBefore = num('rate-boss-before');
    settings.rates.bossAfter = num('rate-boss-after');
    settings.transport = num('transport-allowance');
    settings.bonus.tier10 = num('bonus-10');
    settings.bonus.tier5 = num('bonus-5');
    settings.geminiKey = el('gemini-api-key').value.trim();
    settings.sheetsToken = el('sheets-token').value.trim();
    localStorage.setItem('salary-settings', JSON.stringify(settings));
    updateParseMode();
    alert('設定已儲存 ✓');
}

function populateSettings() {
    el('rate-normal-before').value = settings.rates.normalBefore;
    el('rate-normal-after').value = settings.rates.normalAfter;
    el('rate-boss-before').value = settings.rates.bossBefore;
    el('rate-boss-after').value = settings.rates.bossAfter;
    el('transport-allowance').value = settings.transport;
    el('bonus-10').value = settings.bonus.tier10;
    el('bonus-5').value = settings.bonus.tier5;
    el('gemini-api-key').value = settings.geminiKey || '';
    el('sheets-token').value = settings.sheetsToken || '';
    renderBossList();
    updateParseMode();
}

function updateParseMode() {
    const label = el('parse-mode-label');
    if (settings.geminiKey) {
        label.textContent = '🤖 AI 模式：用 Gemini 智能解析';
        label.style.color = '#4ade80';
    } else {
        label.textContent = '📝 傳統模式：regex 格式解析';
        label.style.color = '';
    }
}

// ============================================================
// WhatsApp Message Parser — LLM (Gemini) + Fallback Regex
// ============================================================
async function parseWithGemini(text) {
    const apiKey = settings.geminiKey;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;

    const prompt = `你係一個 WhatsApp 報更訊息解析器。從以下訊息中抽取所有員工嘅返工記錄。

規則：
- 抽取每條記錄嘅：人名(name)、日期(date, YYYY-MM-DD格式)、返工時間(timeIn, HH:MM 24小時制)、收工時間(timeOut, HH:MM 24小時制)
- 如果有分店資料就加 branch
- 日期可能係各種格式（2026.4.3, 09/04/2026, 4月3日 等）
- 時間可能係 1700-0000, 17:00-00:00, 5pm-12am 等格式
- 一個人可能有多日記錄
- 忽略 WhatsApp 系統訊息（時間戳、已讀等）

只輸出 JSON array，唔好有其他文字：
[{"name":"人名","date":"YYYY-MM-DD","timeIn":"HH:MM","timeOut":"HH:MM","branch":"分店名或null"}]

WhatsApp 訊息：
${text}`;

    const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 4096 }
        })
    });

    if (!resp.ok) {
        const err = await resp.text();
        throw new Error(`Gemini API error: ${resp.status} — ${err}`);
    }

    const data = await resp.json();
    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '';

    // Extract JSON from response (may be wrapped in ```json ... ```)
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Gemini 回傳格式唔啱');

    const parsed = JSON.parse(jsonMatch[0]);

    return parsed.map(item => {
        const d = new Date(item.date);
        const [inH, inM] = item.timeIn.split(':').map(Number);
        const [outH, outM] = item.timeOut.split(':').map(Number);
        return {
            id: crypto.randomUUID(),
            name: normalizeName(item.name),
            date: d,
            dateStr: formatDate(d),
            branch: item.branch || null,
            timeIn: inH * 60 + inM,
            timeOut: outH * 60 + outM,
            timeInStr: `${pad2(inH)}:${pad2(inM)}`,
            timeOutStr: `${pad2(outH)}:${pad2(outM)}`
        };
    });
}

function parseWhatsAppMessages(text) {
    const results = [];
    const raw = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
        .replace(/(\d)\s*[：∶]\s*(\d)/g, '$1:$2')   // 2026-12-01：全形冒號時間（18：30）→ 半形
        .replace(/[－—–～〜]/g, '-')                    // 全形／長破折號
        .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)); // 全形數字

    // Strategy 0: WhatsApp 逐則訊息（[16/7 00:53] 阿邊個: 姓名：X / 地點：Y / 時間：… / 日期：…）
    const wa = parseWhatsAppBlocks(raw);
    if (wa.length > 0) return wa;

    // Strategy 1: Try labeled format (分店/名字/時間 style)
    const labeled = parseLabeledFormat(raw);
    if (labeled.length > 0) return labeled;

    // Strategy 2: Try simple 3-line blocks (Name / Date / Time)
    const simple = parseSimpleBlocks(raw);
    if (simple.length > 0) return simple;

    // Strategy 3: Scan every line looking for dates, names, times
    return parseFlexible(raw);
}

// --- Strategy 0: WhatsApp 逐則訊息 ---
// [16/7 00:53] Gordon and: 姓名：Gordon
// 地點：FF
// 時間：17:00-0000
// 日期：7月8日
// 欄位次序唔重要，一則訊息 = 一更。
const WA_PREFIX = [
    // [16/7 00:53] 阿邊個:  /  [16/7/2026, 00:53:12] 阿邊個:
    /^\[\s*\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?[,\s]+\d{1,2}:\d{2}(?::\d{2})?\s*(?:[apAP]\.?[mM]\.?)?\s*\]\s*[^:：]{1,40}[:：]\s*/,
    // 16/7/2026, 00:53 - 阿邊個:
    /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:[apAP]\.?[mM]\.?)?\s*-\s*[^:：]{1,40}[:：]\s*/
];

function stripWhatsAppPrefix(line) {
    for (const re of WA_PREFIX) {
        const m = line.match(re);
        if (m) return { stripped: line.slice(m[0].length), isNew: true };
    }
    return { stripped: line, isNew: false };
}

function parseWhatsAppBlocks(raw) {
    const lines = raw.split('\n');
    const blocks = [];
    let current = null;

    for (const line of lines) {
        const { stripped, isNew } = stripWhatsAppPrefix(line.trim());
        if (isNew) {
            if (current) blocks.push(current);
            current = [];
        }
        if (current && stripped.trim()) current.push(stripped.trim());
    }
    if (current) blocks.push(current);

    const results = [];
    for (const block of blocks) {
        const body = block.join('\n');

        const nameM = body.match(/(?:姓名|名字|員工|员工|name)\s*[：:]\s*(.+)/i);
        const timeM = body.match(/(?:時間|时间|time)\s*\d?\s*[：:]?\s*([\d:.]{3,}\s*(?:[-–—~]|至|to)\s*[\d:.]{3,})/i);
        const dateM = body.match(/(?:日期|date)\s*[：:]\s*(.+)/i);
        const branchM = body.match(/(?:地點|地点|分店|店鋪|店舖|branch|店)\s*[：:]\s*(.+)/i);

        if (!nameM || !timeM) continue;

        const times = parseTimeRange(timeM[1]);
        if (!times) continue;

        // 日期：有標籤就用標籤，冇就掃 block 入面任何一行當日期
        let date = dateM ? parseDate(dateM[1]) : null;
        if (!date) {
            for (const l of block) {
                const d = parseDate(l);
                if (d) { date = d; break; }
            }
        }
        if (!date) continue;

        results.push({
            id: crypto.randomUUID(),
            name: normalizeName(nameM[1]),
            date,
            dateStr: formatDate(date),
            branch: branchM ? branchM[1].trim() : null,
            ...times
        });
    }

    return results;
}

// 冇寫年份嘅日期（例：7月8日）→ 用「選擇月份」嗰個年份
function getDefaultYear() {
    try {
        const v = el('salary-month') && el('salary-month').value;
        if (v) {
            const y = parseInt(v.split('-')[0]);
            if (y > 1900) return y;
        }
    } catch (e) { /* 非瀏覽器環境 */ }
    return new Date().getFullYear();
}

// --- Strategy 1: Labeled format ---
// 2026.4.3
// 分店：FF
// 名字：Yo
// 時間1700-0000
function parseLabeledFormat(raw) {
    const results = [];
    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);

    let currentDate = null;
    let currentName = null;
    let currentBranch = null;

    for (const line of lines) {
        // Try date
        const date = parseDate(line);
        if (date) {
            currentDate = date;
            continue;
        }

        // Try labeled name: 名字：Yo, 名字:Yo, Name: Yo
        const nameMatch = line.match(/^(?:名字|姓名|name|員工)\s*[：:]\s*(.+)$/i);
        if (nameMatch) {
            currentName = normalizeName(nameMatch[1]);
            continue;
        }

        // Try labeled branch: 分店：FF
        const branchMatch = line.match(/^(?:地點|地点|分店|店鋪|店舖|branch|店)\s*[：:]\s*(.+)$/i);
        if (branchMatch) {
            currentBranch = branchMatch[1].trim();
            continue;
        }

        // Try labeled time: 時間1700-0000, 時間：1700-0000
        const timeMatch = line.match(/^(?:時間|time)\s*[：:]?\s*(.+)$/i);
        if (timeMatch) {
            const times = parseTimeRange(timeMatch[1]);
            if (times && currentDate && currentName) {
                results.push({
                    id: crypto.randomUUID(),
                    name: currentName,
                    date: currentDate,
                    dateStr: formatDate(currentDate),
                    branch: currentBranch,
                    ...times
                });
                // Don't reset date — multiple entries may share same date
                currentName = null;
                currentBranch = null;
                continue;
            }
        }

        // Try bare time range (no label)
        const times = parseTimeRange(line);
        if (times && currentDate && currentName) {
            results.push({
                id: crypto.randomUUID(),
                name: currentName,
                date: currentDate,
                dateStr: formatDate(currentDate),
                branch: currentBranch,
                ...times
            });
            currentName = null;
            currentBranch = null;
            continue;
        }
    }

    return results;
}

// --- Strategy 2: Simple 3-line blocks (Name / Date / Time) ---
function parseSimpleBlocks(raw) {
    const results = [];
    const blocks = raw.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);

    for (const block of blocks) {
        const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length < 3) continue;

        const name = normalizeName(lines[0]);
        if (!name || /^\d/.test(name)) continue;

        const date = parseDate(lines[1]);
        if (!date) continue;

        const times = parseTimeRange(lines[2]);
        if (!times) continue;

        results.push({
            id: crypto.randomUUID(),
            name,
            date,
            dateStr: formatDate(date),
            ...times
        });
    }

    return results;
}

// --- Strategy 3: Flexible line-by-line scan ---
function parseFlexible(raw) {
    const results = [];
    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);

    let currentDate = null;
    let currentName = null;

    for (const line of lines) {
        // Skip WhatsApp metadata lines (timestamps, system messages)
        if (line.match(/^\[?\d{1,2}[/:]\d{2}[/:]\d{2,4}[\],]/)) continue;
        if (line.match(/^\d{1,2}:\d{2}\s*(am|pm)/i)) continue;

        // Try date
        const date = parseDate(line);
        if (date) { currentDate = date; continue; }

        // Try time range
        const times = parseTimeRange(line);
        if (times) {
            if (currentDate && currentName) {
                results.push({
                    id: crypto.randomUUID(),
                    name: currentName,
                    date: currentDate,
                    dateStr: formatDate(currentDate),
                    ...times
                });
                currentName = null;
            }
            continue;
        }

        // Try labeled fields
        const nameMatch = line.match(/^(?:名字|姓名|name|員工)\s*[：:]\s*(.+)$/i);
        if (nameMatch) { currentName = normalizeName(nameMatch[1]); continue; }

        const timeMatch = line.match(/^(?:時間|time)\s*[：:]?\s*(.+)$/i);
        if (timeMatch) {
            const t = parseTimeRange(timeMatch[1]);
            if (t && currentDate && currentName) {
                results.push({
                    id: crypto.randomUUID(),
                    name: currentName,
                    date: currentDate,
                    dateStr: formatDate(currentDate),
                    ...t
                });
                currentName = null;
            }
            continue;
        }

        // If line is short and looks like a name (no numbers, no special chars)
        if (line.length <= 20 && /^[\u4e00-\u9fff\u3400-\u4dbfa-zA-Z\s]+$/.test(line)) {
            currentName = normalizeName(line);
        }
    }

    return results;
}

function normalizeName(raw) {
    // Capitalize first letter
    const s = raw.trim();
    if (!s) return null;
    return s.charAt(0).toUpperCase() + s.slice(1);
}

function parseDate(str) {
    // Support: 2026-04-09, 2026.4.3, 09/04/2026, 9/4/2026, 09-04-2026, 2026/04/09,
    //          7月8日, 2026年7月8日, 8/7（冇年份 → 用選擇月份嗰年）
    str = String(str).trim().replace(/^(?:日期|date)\s*[：:]\s*/i, '').trim();

    // ISO format: 2026-04-09, 2026/04/09, 2026.4.3
    let m = str.match(/^(\d{4})[-/.。](\d{1,2})[-/.。](\d{1,2})$/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]);

    // DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
    m = str.match(/^(\d{1,2})[-/.。](\d{1,2})[-/.。](\d{4})$/);
    if (m) return new Date(+m[3], +m[2] - 1, +m[1]);

    // DD/MM/YY, DD-MM-YY, DD.MM.YY
    m = str.match(/^(\d{1,2})[-/.。](\d{1,2})[-/.。](\d{2})$/);
    if (m) return new Date(2000 + +m[3], +m[2] - 1, +m[1]);

    // 2026年7月8日 / 2026年7月8號
    m = str.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日號号]?$/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]);

    // 7月8日 / 7月8號（冇年份）
    m = str.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*[日號号]?$/);
    if (m) return new Date(getDefaultYear(), +m[1] - 1, +m[2]);

    // DD/MM（冇年份，香港習慣日先月後）
    m = str.match(/^(\d{1,2})[-/.](\d{1,2})$/);
    if (m) {
        const d = +m[1], mo = +m[2];
        if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return new Date(getDefaultYear(), mo - 1, d);
    }

    return null;
}

// 單邊時間：1700 / 700 / 17:00 / 17.00 / 24:00 → {h, m}
function parseClock(t) {
    t = String(t).trim().replace(/[.：]/g, ':');

    let h, mm;
    let m = t.match(/^(\d{1,2}):(\d{2})$/);
    if (m) {
        h = +m[1]; mm = +m[2];
    } else {
        m = t.match(/^(\d{3,4})$/);
        if (!m) return null;
        const p = m[1].padStart(4, '0');
        h = +p.slice(0, 2); mm = +p.slice(2);
    }

    if (h === 24 && mm === 0) h = 0;   // 24:00 = 00:00（通宵更靠日期分辨）
    if (h > 23 || mm > 59) return null;
    return { h, m: mm };
}

function parseTimeRange(str) {
    str = String(str).trim().replace(/\s+/g, '');
    // Support: 1700-0000, 17:00-00:00, 17:00-0000, 1700至0000, 1700to0000
    const parts = str.split(/(?:[-–—~]|至|to)/i);
    if (parts.length !== 2) return null;

    const a = parseClock(parts[0]);
    const b = parseClock(parts[1]);
    if (!a || !b) return null;

    const inH = a.h, inM = a.m, outH = b.h, outM = b.m;

    return {
        timeIn: inH * 60 + inM,   // minutes from midnight
        timeOut: outH * 60 + outM,
        timeInStr: `${pad2(inH)}:${pad2(inM)}`,
        timeOutStr: `${pad2(outH)}:${pad2(outM)}`
    };
}

// ============================================================
// Salary Calculation Engine
// ============================================================
function calculateSalary() {
    const MIDNIGHT = 24 * 60; // 1440 mins

    // Group entries by person
    const byPerson = {};
    for (const e of entries) {
        if (!byPerson[e.name]) byPerson[e.name] = [];
        byPerson[e.name].push(e);
    }

    // Group adjustments by person
    const adjByPerson = {};
    for (const a of adjustments) {
        if (!adjByPerson[a.name]) adjByPerson[a.name] = [];
        adjByPerson[a.name].push(a);
    }

    const results = {};

    for (const [name, shifts] of Object.entries(byPerson)) {
        const isBoss = settings.bosses.some(b => b.toLowerCase() === name.toLowerCase());
        const rateBefore = isBoss ? settings.rates.bossBefore : settings.rates.normalBefore;
        const rateAfter = isBoss ? settings.rates.bossAfter : settings.rates.normalAfter;

        let totalPay = 0;
        const shiftDetails = [];

        for (const shift of shifts) {
            let beforeMins = 0;
            let afterMins = 0;

            const tIn = shift.timeIn;
            const tOut = shift.timeOut;

            if (tOut > tIn) {
                // Same day shift (e.g. 1100-1900)
                // Everything is before midnight
                beforeMins = tOut - tIn;
                afterMins = 0;
            } else {
                // Crosses midnight (e.g. 1800-0300)
                // Before midnight: timeIn to 24:00
                beforeMins = MIDNIGHT - tIn;
                // After midnight: 00:00 to timeOut
                afterMins = tOut;
            }

            const beforePay = (beforeMins / 60) * rateBefore;
            const afterPay = (afterMins / 60) * rateAfter;
            const crossesMidnight = tOut <= tIn && tOut > 0;
            const transportPay = crossesMidnight ? settings.transport : 0;
            const shiftPay = beforePay + afterPay + transportPay;

            totalPay += shiftPay;

            shiftDetails.push({
                date: shift.dateStr,
                timeIn: shift.timeInStr,
                timeOut: shift.timeOutStr,
                beforeMins,
                afterMins,
                beforePay: round2(beforePay),
                afterPay: round2(afterPay),
                transport: transportPay,
                total: round2(shiftPay)
            });
        }

        // Sort shifts by date
        shiftDetails.sort((a, b) => a.date.localeCompare(b.date));

        // Attendance bonus
        const shiftCount = shifts.length;
        let bonus = 0;
        if (shiftCount >= 10) bonus = settings.bonus.tier10;
        else if (shiftCount >= 5) bonus = settings.bonus.tier5;

        // Adjustments (training, others)
        const personAdj = adjByPerson[name] || [];
        let adjTotal = 0;
        for (const a of personAdj) adjTotal += a.amount;

        const grandTotal = round2(totalPay + bonus + adjTotal);

        results[name] = {
            name,
            isBoss,
            shifts: shiftDetails,
            shiftCount,
            shiftPay: round2(totalPay),
            bonus,
            adjustments: personAdj,
            adjTotal: round2(adjTotal),
            total: grandTotal
        };
    }

    // People with adjustments but no shifts
    for (const [name, adjs] of Object.entries(adjByPerson)) {
        if (!results[name]) {
            let adjTotal = 0;
            for (const a of adjs) adjTotal += a.amount;
            const isBoss = settings.bosses.some(b => b.toLowerCase() === name.toLowerCase());
            results[name] = {
                name,
                isBoss,
                shifts: [],
                shiftCount: 0,
                shiftPay: 0,
                bonus: 0,
                adjustments: adjs,
                adjTotal: round2(adjTotal),
                total: round2(adjTotal)
            };
        }
    }

    return results;
}

// ============================================================
// Render Functions
// ============================================================
function renderEntries() {
    const container = el('entries-list');
    if (entries.length === 0) {
        container.innerHTML = '<p class="empty-state">未有記錄</p>';
        el('parsed-preview').style.display = 'none';
        return;
    }

    el('parsed-preview').style.display = 'block';
    el('entry-count').textContent = entries.length;

    // Update manual-add name dropdowns
    updateNameDropdowns();

    container.innerHTML = entries.map(e => `
        <div class="entry-item">
            <span class="entry-name">${esc(e.name)}</span>
            <span class="entry-detail">${e.dateStr}</span>
            <span class="entry-detail">${e.timeInStr}–${e.timeOutStr}</span>
            <button class="entry-delete" data-id="${e.id}">✕</button>
        </div>
    `).join('');

    // Delete buttons
    container.querySelectorAll('.entry-delete').forEach(btn => {
        btn.addEventListener('click', () => {
            entries = entries.filter(e => e.id !== btn.dataset.id);
            renderEntries();
        });
    });
}

function renderAdjustments() {
    const container = el('adj-list');
    if (adjustments.length === 0) {
        container.innerHTML = '';
        return;
    }
    container.innerHTML = adjustments.map((a, i) => `
        <div class="adj-item">
            <span>${esc(a.name)} — ${a.type} $${a.amount} ${a.note ? '(' + esc(a.note) + ')' : ''}</span>
            <button class="entry-delete" data-idx="${i}">✕</button>
        </div>
    `).join('');

    container.querySelectorAll('.entry-delete').forEach(btn => {
        btn.addEventListener('click', () => {
            adjustments.splice(+btn.dataset.idx, 1);
            renderAdjustments();
        });
    });
}

function renderResults(results) {
    const container = el('results-container');
    const people = Object.values(results);

    if (people.length === 0) {
        container.innerHTML = '<p class="empty-state">冇計算結果</p>';
        return;
    }

    // Grand total (part-time only)
    let partTimeTotal = 0;
    for (const p of people) partTimeTotal += p.total;

    const grandTotal = partTimeTotal;
    const month = el('salary-month').value;
    const monthLabel = month ? formatMonthLabel(month) : '未選月份';

    let html = `
        <div class="result-summary">
            <div class="total-label">總薪金支出</div>
            <div class="total-amount">$${grandTotal.toLocaleString(undefined, {minimumFractionDigits: 2})}</div>
            <div class="total-month">${monthLabel}</div>
            <div style="margin-top:8px;font-size:0.8em;opacity:0.7">
                兼職合計: $${partTimeTotal.toLocaleString(undefined, {minimumFractionDigits: 2})}
            </div>
        </div>
    `;

    // Sort: bosses first, then by total descending
    people.sort((a, b) => {
        if (a.isBoss !== b.isBoss) return a.isBoss ? -1 : 1;
        return b.total - a.total;
    });

    // Part-time section
    html += `<h3 style="margin:16px 0 8px;font-size:0.95em">🕐 兼職人員</h3>`;

    for (const p of people) {
        const bossTag = p.isBoss ? '<span class="boss-tag">👑 老闆</span>' : '';

        let detailHTML = '';
        for (const s of p.shifts) {
            detailHTML += `
                <div class="detail-row">
                    <span class="detail-date">${s.date}</span>
                    <span class="detail-time">${s.timeIn}–${s.timeOut}</span>
                    <span class="detail-amount">$${s.total.toFixed(2)}</span>
                </div>
            `;
        }

        // Subtotals
        detailHTML += `<div class="detail-row subtotal"><span>更期薪金（${p.shiftCount}次）</span><span>$${p.shiftPay.toFixed(2)}</span></div>`;

        if (p.bonus > 0) {
            detailHTML += `<div class="detail-row"><span>🎁 勤工獎（${p.shiftCount}次）</span><span style="color:var(--yellow)">+$${p.bonus.toFixed(2)}</span></div>`;
        }

        if (p.adjustments.length) {
            for (const a of p.adjustments) {
                const icon = a.type === 'training' ? '📚' : '📝';
                detailHTML += `<div class="detail-row"><span>${icon} ${a.type} ${a.note ? '(' + esc(a.note) + ')' : ''}</span><span>$${a.amount.toFixed(2)}</span></div>`;
            }
        }

        html += `
            <div class="person-card">
                <div class="person-header" data-toggle>
                    <span class="person-name">${esc(p.name)} ${bossTag}</span>
                    <span class="person-total">$${p.total.toLocaleString(undefined, {minimumFractionDigits: 2})}</span>
                </div>
                <div class="person-detail">${detailHTML}</div>
            </div>
        `;
    }

    // Export buttons
    html += `
        <div class="export-row">
            <button class="btn btn-primary" id="btn-copy-sheets">📊 匯入 Sheets</button>
            <button class="btn btn-export" id="btn-export-csv">📄 Export CSV</button>
            <button class="btn btn-outline" id="btn-copy-summary">📋 複製摘要</button>
        </div>
    `;

    container.innerHTML = html;

    // Toggle person details
    container.querySelectorAll('[data-toggle]').forEach(header => {
        header.addEventListener('click', () => {
            const detail = header.nextElementSibling;
            detail.classList.toggle('open');
        });
    });

    // Export handlers
    el('btn-copy-sheets').addEventListener('click', () => copyToSheets(results));
    el('btn-export-csv').addEventListener('click', () => exportCSV(results));
    el('btn-copy-summary').addEventListener('click', () => copySummary(results));

    // Switch to results tab
    switchTab('results');
}

// ============================================================
// Export Functions
// ============================================================
function exportCSV(results) {
    const month = el('salary-month').value || 'unknown';
    let csv = 'Name,Date,Time In,Time Out,Before 00:00 ($),After 00:00 ($),Transport ($),Shift Total ($)\n';

    for (const p of Object.values(results)) {
        for (const s of p.shifts) {
            csv += `${p.name},${s.date},${s.timeIn},${s.timeOut},${s.beforePay.toFixed(2)},${s.afterPay.toFixed(2)},${s.transport.toFixed(2)},${s.total.toFixed(2)}\n`;
        }
        // Summary row
        csv += `${p.name},TOTAL,Shifts: ${p.shiftCount},,Shift Pay:,${p.shiftPay.toFixed(2)},Bonus:,${p.bonus.toFixed(2)}\n`;
        if (p.adjTotal !== 0) {
            csv += `${p.name},ADJ,,,,,Adjustments:,${p.adjTotal.toFixed(2)}\n`;
        }
        csv += `${p.name},GRAND TOTAL,,,,,,${p.total.toFixed(2)}\n\n`;
    }

    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `salary_${month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
}

function copyToSheets(results) {
    const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbxYZuT9n40ivHTL4jIxHxekqps7YZC_MTOOIM6XJnb3BLleMKvqUNQZ5owJ2Qsluic5/exec';

    // 通行碼存喺 localStorage，唔會出現喺呢個公開檔入面
    if (!settings.sheetsToken) {
        alert('⚠️ 未設定通行碼\n\n去「設定」→「匯入 Sheets 通行碼」填咗佢先，先至匯入到 Google Sheets。');
        return;
    }

    const month = el('salary-month').value;
    const monthLabel = month ? formatMonthLabel(month) : '未命名';

    // 準備兼職資料
    const parttime = Object.values(results).map(p => ({
        name: p.name,
        shiftCount: p.shiftCount,
        bonus: p.bonus,
        adjTotal: p.adjTotal,
        shifts: p.shifts.map(s => ({
            date: s.date,
            timeIn: s.timeIn,
            timeOut: s.timeOut,
            beforePay: s.beforePay,
            afterPay: s.afterPay,
            transport: s.transport
        }))
    }));

    const payload = {
        token: settings.sheetsToken,
        month: monthLabel,
        parttime: parttime,
        fulltime: []
    };

    const btn = el('btn-copy-sheets');
    btn.textContent = '⏳ 匯入中...';
    btn.disabled = true;

    fetch(APPS_SCRIPT_URL, {
        method: 'POST',
        body: JSON.stringify(payload)
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            alert('✅ 已匯入 Google Sheets！\n\n新 sheet：' + data.sheet);
        } else if (data.error === 'unauthorized') {
            alert('🔐 通行碼唔啱\n\n去「設定」→「匯入 Sheets 通行碼」核對返。');
        } else {
            alert('❌ 匯入失敗：' + data.error);
        }
    })
    .catch(err => {
        alert('❌ 網絡錯誤：' + err.message);
    })
    .finally(() => {
        btn.textContent = '📊 匯入 Sheets';
        btn.disabled = false;
    });
}

function copySummary(results) {
    const month = el('salary-month').value;
    const monthLabel = month ? formatMonthLabel(month) : '';
    let text = `💰 ${monthLabel} 薪金摘要\n${'─'.repeat(25)}\n\n`;

    text += '🕐 兼職：\n';
    let ptTotal = 0;
    for (const p of Object.values(results)) {
        text += `  ${p.name}: $${p.total.toLocaleString(undefined, {minimumFractionDigits: 2})}（${p.shiftCount}更）\n`;
        ptTotal += p.total;
    }

    text += `\n${'─'.repeat(25)}\n`;
    text += `合計: $${ptTotal.toLocaleString(undefined, {minimumFractionDigits: 2})}\n`;

    navigator.clipboard.writeText(text).then(() => {
        alert('已複製到剪貼簿 ✓');
    });
}

// ============================================================
// Settings UI: Boss list, Fulltime list
// ============================================================
function renderBossList() {
    const container = el('boss-list');
    container.innerHTML = settings.bosses.map((name, i) => `
        <div class="list-item">
            <span>👑 ${esc(name)}</span>
            <button data-idx="${i}" class="boss-remove">✕</button>
        </div>
    `).join('');

    container.querySelectorAll('.boss-remove').forEach(btn => {
        btn.addEventListener('click', () => {
            settings.bosses.splice(+btn.dataset.idx, 1);
            renderBossList();
        });
    });
}


// ============================================================
// Name dropdowns
// ============================================================
function updateNameDropdowns() {
    const names = [...new Set(entries.map(e => e.name))];
    const allNames = [...new Set([...names, ...settings.bosses])];
    allNames.sort();

    for (const id of ['manual-name', 'adj-name']) {
        const select = el(id);
        const current = select.value;
        select.innerHTML = '<option value="">人名</option>' +
            allNames.map(n => `<option value="${esc(n)}" ${n === current ? 'selected' : ''}>${esc(n)}</option>`).join('');
    }
}

// ============================================================
// Tabs
// ============================================================
function switchTab(tabName) {
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tabName));
    document.querySelectorAll('.tab-content').forEach(t => t.classList.toggle('active', t.id === `tab-${tabName}`));
}

// ============================================================
// Helpers
// ============================================================
function el(id) { return document.getElementById(id); }
function num(id) { return parseFloat(el(id).value) || 0; }
function pad2(n) { return String(n).padStart(2, '0'); }
function round2(n) { return Math.round(n * 100) / 100; }
function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }

function formatDate(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatMonthLabel(monthStr) {
    const [y, m] = monthStr.split('-');
    return `${y}年${parseInt(m)}月`;
}

// ============================================================
// Event Listeners
// ============================================================
document.addEventListener('DOMContentLoaded', () => {
    // Set default month to current
    const now = new Date();
    el('salary-month').value = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;

    populateSettings();

    // Tab switching
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });

    // Parse button
    el('btn-parse').addEventListener('click', async () => {
        const text = el('whatsapp-input').value.trim();
        if (!text) { alert('請先貼上報更訊息'); return; }

        const btn = el('btn-parse');

        if (settings.geminiKey) {
            // AI mode
            btn.disabled = true;
            btn.textContent = '🤖 AI 解析中...';
            try {
                const parsed = await parseWithGemini(text);
                if (parsed.length === 0) {
                    alert('AI 解析唔到任何報更記錄');
                    return;
                }
                entries = [...entries, ...parsed];
                renderEntries();
                el('whatsapp-input').value = '';
            } catch (e) {
                alert('AI 解析失敗：' + e.message + '\n\n改用傳統模式重試...');
                // Fallback to regex
                const parsed = parseWhatsAppMessages(text);
                if (parsed.length > 0) {
                    entries = [...entries, ...parsed];
                    renderEntries();
                    el('whatsapp-input').value = '';
                } else {
                    alert('傳統模式都解析唔到，請檢查格式');
                }
            } finally {
                btn.disabled = false;
                btn.textContent = '📥 解析報更';
            }
        } else {
            // Regex mode
            const parsed = parseWhatsAppMessages(text);
            if (parsed.length === 0) {
                alert('解析唔到任何報更記錄，請檢查格式：\n\n姓名：阿邊個\n地點：FF\n時間：17:00-0000\n日期：7月8日\n\n（WhatsApp 直接複製貼上都得）\n仲係唔得就去設定加 Gemini API Key 用 AI 解析');
                return;
            }
            entries = [...entries, ...parsed];
            renderEntries();
            el('whatsapp-input').value = '';
        }
    });

    // Manual add entry
    el('btn-manual-add').addEventListener('click', () => {
        const name = el('manual-name').value;
        const date = el('manual-date').value;
        const tIn = el('manual-timein').value.trim();
        const tOut = el('manual-timeout').value.trim();
        if (!name || !date || !tIn || !tOut) { alert('請填晒所有欄位'); return; }
        const times = parseTimeRange(`${tIn}-${tOut}`);
        if (!times) { alert('時間格式唔啱，用 4 位數字，例如 1700'); return; }
        const d = new Date(date);
        entries.push({
            id: crypto.randomUUID(),
            name: normalizeName(name),
            date: d,
            dateStr: formatDate(d),
            ...times
        });
        renderEntries();
        el('manual-timein').value = '';
        el('manual-timeout').value = '';
    });

    // Manual add adjustment
    el('btn-adj-add').addEventListener('click', () => {
        const name = el('adj-name').value;
        const type = el('adj-type').value;
        const amount = parseFloat(el('adj-amount').value);
        const note = el('adj-note').value.trim();
        if (!name || !amount) { alert('請填人名同金額'); return; }
        adjustments.push({ name: normalizeName(name), type, amount, note });
        renderAdjustments();
        el('adj-amount').value = '';
        el('adj-note').value = '';
    });

    // Calculate
    el('btn-calculate').addEventListener('click', () => {
        if (entries.length === 0) { alert('未有報更記錄'); return; }
        lastResults = calculateSalary();
        renderResults(lastResults);
    });

    // Settings: add boss
    el('btn-add-boss').addEventListener('click', () => {
        const name = el('new-boss-name').value.trim();
        if (!name) return;
        settings.bosses.push(normalizeName(name));
        el('new-boss-name').value = '';
        renderBossList();
    });


    // Save settings
    el('btn-save-settings').addEventListener('click', saveSettings);
});

// ============================================================
// Service Worker Registration
// ============================================================
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
}
