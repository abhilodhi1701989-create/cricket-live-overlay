const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dns = require('dns').promises;

let MsEdgeTTS, OUTPUT_FORMAT;
try {
    ({ MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts'));
    console.log('✅ Microsoft Neural TTS (msedge-tts) loaded successfully!');
} catch (e) {
    console.log('⚠️ msedge-tts not installed! Run: npm install msedge-tts');
}

let sharp = null;
try {
    sharp = require('sharp');
    console.log('✅ Sharp Image Engine loaded (30% Real + 70% Cartoon Avatar active)!');
} catch (e) {
    console.log('ℹ️ sharp not installed (optional: npm install sharp for server-side cartoon rendering)');
}

const app = express();
app.use(cors());
app.use(express.json());

const AVATAR_DIR = path.join(__dirname, 'public', 'avatars');
fs.mkdirSync(AVATAR_DIR, { recursive: true });
app.use('/avatars', express.static(AVATAR_DIR));

// Global Player Name -> faceImageId Cache (Populated from Cricbuzz Squads & Match JSON)
const playerPhotoCache = {};

const TEAM_FLAGS = {
    'INDIA': 'in', 'IND': 'in', 'INDIA WOMEN': 'in', 'INDW': 'in',
    'NEW ZEALAND': 'nz', 'NZ': 'nz', 'NEW ZEALAND WOMEN': 'nz', 'NZW': 'nz',
    'AUSTRALIA': 'au', 'AUS': 'au', 'AUSTRALIA WOMEN': 'au', 'AUSW': 'au',
    'ENGLAND': 'gb-eng', 'ENG': 'gb-eng', 'ENGLAND WOMEN': 'gb-eng', 'ENGW': 'gb-eng',
    'SOUTH AFRICA': 'za', 'SA': 'za', 'RSA': 'za',
    'PAKISTAN': 'pk', 'PAK': 'pk',
    'SRI LANKA': 'lk', 'SL': 'lk',
    'BANGLADESH': 'bd', 'BAN': 'bd',
    'AFGHANISTAN': 'af', 'AFG': 'af',
    'WEST INDIES': 'jm', 'WI': 'jm',
    'IRELAND': 'ie', 'IRE': 'ie',
    'ZIMBABWE': 'zw', 'ZIM': 'zw',
    'NETHERLANDS': 'nl', 'NED': 'nl',
    'SCOTLAND': 'gb-sct', 'SCO': 'gb-sct',
    'USA': 'us', 'UNITED STATES': 'us',
    'NEPAL': 'np', 'NEP': 'np',
    'UAE': 'ae', 'OMAN': 'om', 'NAMIBIA': 'na', 'CANADA': 'ca'
};

function getTeamFlagUrl(teamName) {
    if (!teamName) return '';
    const clean = teamName.trim().toUpperCase();
    if (TEAM_FLAGS[clean]) return `https://flagcdn.com/w160/${TEAM_FLAGS[clean]}.png`;
    for (const [key, code] of Object.entries(TEAM_FLAGS)) {
        if (clean.includes(key) && key.length >= 3) return `https://flagcdn.com/w160/${code}.png`;
    }
    return '';
}

function normalizePlayerKey(name) {
    return (name || '').toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
}

function registerPlayerPhoto(name, faceImageId) {
    const idNum = Number(faceImageId);
    if (!name || !idNum || idNum === 0 || idNum === 174146) return;
    const key = normalizePlayerKey(name);
    if (key) playerPhotoCache[key] = idNum;
}

function lookupPlayerFaceId(name, directId) {
    const directNum = Number(directId);
    if (directNum && directNum !== 0 && directNum !== 174146) {
        registerPlayerPhoto(name, directNum);
        return directNum;
    }
    const key = normalizePlayerKey(name);
    if (playerPhotoCache[key]) return playerPhotoCache[key];

    const parts = key.split(' ');
    const lastName = parts[parts.length - 1];
    if (lastName && lastName.length >= 4) {
        for (const [cachedName, id] of Object.entries(playerPhotoCache)) {
            if (cachedName.endsWith(lastName)) return id;
        }
    }
    return 0;
}

function getLocalAvatarEndpoint(name, faceImageId) {
    const resolvedId = lookupPlayerFaceId(name, faceImageId);
    return `/api/avatar?name=${encodeURIComponent(name || 'Player')}&imgId=${resolvedId}`;
}

function extractMatchId(url) {
    const match = (url || '').match(/\/(\d+)\//);
    return match ? match[1] : null;
}

function cleanCommText(raw) {
    if (!raw) return '';
    return raw
        .replace(/\\u003c[^\\]*\\u003e/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/B\d+\$|I\d+\$/g, '')
        .replace(/\\"/g, '"')
        .replace(/\\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// =========================================================================
// CLOUD-PROOF HINDI / HINGLISH BROADCAST COMMENTARY ENGINE
// =========================================================================
function polishHindiBroadcast(hi) {
    return hi
        .replace(/चार रन!/g, 'शानदार चौका! चार रन!')
        .replace(/छह रन!/g, 'गगनचुंबी छक्का! छह रन!')
        .replace(/आउट!/g, 'बड़ा विकेट! आउट!')
        .replace(/\bFOUR\b/gi, 'शानदार चौका! चार रन!')
        .replace(/\bSIX\b/gi, 'ज़बरदस्त छक्का! छह रन!')
        .replace(/\bOUT\b/gi, 'बड़ा विकेट! आउट!')
        .replace(/\bno run\b/gi, 'डॉट बॉल, कोई रन नहीं')
        .replace(/\b1 run\b/gi, 'एक रन')
        .replace(/\b2 runs\b/gi, 'दो रन')
        .replace(/\b3 runs\b/gi, 'तीन रन')
        .replace(/\bwide\b/gi, 'वाइड बॉल')
        .replace(/\bno ball\b/gi, 'नो बॉल')
        .replace(/\s+/g, ' ')
        .trim();
}

function smartCricketHinglishBuilder(enText) {
    let bowler = '';
    let batter = '';
    let body = enText.trim();

    const headerMatch = body.match(/^([A-Za-z\s'.-]+?)\s+to\s+([A-Za-z\s'.-]+?),\s*(.+)$/i);
    if (headerMatch) {
        bowler = headerMatch[1].trim();
        batter = headerMatch[2].trim();
        body = headerMatch[3].trim();
    }

    let outcomePrefix = '';
    if (/^FOUR\b/i.test(body)) {
        outcomePrefix = 'शानदार चौका! ';
        body = body.replace(/^FOUR[!,.]?\s*/i, '');
    } else if (/^SIX\b/i.test(body)) {
        outcomePrefix = 'ज़बरदस्त छक्का! ';
        body = body.replace(/^SIX[!,.]?\s*/i, '');
    } else if (/^OUT\b/i.test(body)) {
        outcomePrefix = 'बड़ा विकेट! आउट! ';
        body = body.replace(/^OUT[!,.]?\s*/i, '');
    } else if (/^no run\b/i.test(body)) {
        outcomePrefix = 'डॉट बॉल, कोई रन नहीं। ';
        body = body.replace(/^no run[!,.]?\s*/i, '');
    } else if (/^1 run\b/i.test(body)) {
        outcomePrefix = 'एक रन लिया। ';
        body = body.replace(/^1 run[!,.]?\s*/i, '');
    } else if (/^2 runs\b/i.test(body)) {
        outcomePrefix = 'तेज़ी से दो रन पूरे किए। ';
        body = body.replace(/^2 runs[!,.]?\s*/i, '');
    } else if (/^3 runs\b/i.test(body)) {
        outcomePrefix = 'तीन रन दौड़कर पूरे किए। ';
        body = body.replace(/^3 runs[!,.]?\s*/i, '');
    } else if (/^wide\b/i.test(body)) {
        outcomePrefix = 'वाइड बॉल, अतिरिक्त रन। ';
        body = body.replace(/^wide[!,.]?\s*/i, '');
    }

    const phraseMap = [
        [/caught by\s+([A-Za-z\s'.-]+)/gi, '$1 के हाथों कैच आउट'],
        [/clean bowled|bowled him/gi, 'सीधा स्टंप्स पर और क्लीन बोल्ड'],
        [/lbw/gi, 'एलबीडब्ल्यू की ज़ोरदार अपील और आउट'],
        [/run out/gi, 'रन आउट हो गए'],
        [/stumped/gi, 'विकेटकीपर ने शानदार स्टंपिंग की'],
        [/full toss/gi, 'फुल टॉस गेंद'],
        [/yorker/gi, 'सटीक यॉर्कर गेंद'],
        [/bouncer|short ball|short of a length/gi, 'शॉर्ट पिच गेंद'],
        [/good length|on a length/gi, 'गुड लेंथ पर डाली गई गेंद'],
        [/fuller delivery|pitched up|full delivery/gi, 'आगे की तरफ डाली गई गेंद'],
        [/outside off/gi, 'ऑफ स्टंप के बाहर'],
        [/on the pads|on leg stump|down the leg side/gi, 'पैड्स पर डाली गई गेंद'],
        [/on middle and leg/gi, 'मिडिल और लेग स्टंप की लाइन में'],
        [/driven through covers|drives through covers|through the covers/gi, 'कवर्स की दिशा में शानदार ड्राइव खेला'],
        [/through mid-wicket|pulled to mid-wicket|flicked to mid-wicket/gi, 'मिड-विकेट की तरफ ज़ोरदार शॉट'],
        [/over long-on|towards long-on|to long-on/gi, 'लॉन्ग-ऑन की दिशा में खेला'],
        [/over long-off|towards long-off|to long-off/gi, 'लॉन्ग-ऑफ की तरफ शॉट खेला'],
        [/square leg/gi, 'स्क्वायर लेग की तरफ'],
        [/fine leg/gi, 'फाइन लेग की दिशा में'],
        [/third man/gi, 'थर्ड मैन की तरफ'],
        [/point/gi, 'पॉइंट की दिशा में'],
        [/mid-on/gi, 'मिड-ऑन की तरफ'],
        [/mid-off/gi, 'मिड-ऑफ की तरफ'],
        [/defended|blocks it|solid defense/gi, 'अच्छे से डिफेंड किया'],
        [/beats the outside edge|beaten/gi, 'बल्ले का बाहरी किनारा चूक गई गेंद'],
        [/inside edge/gi, 'बल्ले का अंदरूनी किनारा लगा'],
        [/outside edge/gi, 'बल्ले का बाहरी किनारा लगा'],
        [/in the air/gi, 'गेंद हवा में गई'],
        [/into the gap/gi, 'गैप में खेल दिया'],
        [/straight to the fielder/gi, 'सीधा फील्डर के हाथों में खेला'],
        [/single/gi, 'सिंगल'],
        [/boundary/gi, 'बाउंड्री']
    ];

    let translatedBody = body;
    for (const [pattern, replacement] of phraseMap) {
        translatedBody = translatedBody.replace(pattern, replacement);
    }

    const englishWords = (translatedBody.match(/[a-zA-Z]{4,}/g) || []).length;
    if (englishWords > 5 && outcomePrefix) {
        translatedBody = '';
    }

    if (bowler && batter) {
        return `${bowler} की गेंद ${batter} को, ${outcomePrefix}${translatedBody}`.replace(/\s+/g, ' ').trim();
    }
    return `${outcomePrefix}${translatedBody}`.replace(/\s+/g, ' ').trim();
}

async function translateToBroadcastHindi(enText) {
    if (!enText) return '';
    let trimmed = enText.trim();
    if (trimmed.length > 220) {
        const cut = trimmed.slice(0, 220);
        const lastDot = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'));
        trimmed = lastDot > 70 ? cut.slice(0, lastDot + 1) : cut;
    }

    let prefixHi = '';
    let textToTranslate = trimmed;
    const matchHeader = trimmed.match(/^([A-Za-z\s'.-]+?)\s+to\s+([A-Za-z\s'.-]+?),\s*(.+)$/i);
    if (matchHeader) {
        prefixHi = `${matchHeader[1].trim()} की गेंद ${matchHeader[2].trim()} को, `;
        textToTranslate = matchHeader[3].trim();
    }

    try {
        const url1 = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=hi&dt=t&q=${encodeURIComponent(textToTranslate)}`;
        const res1 = await axios.get(url1, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36' },
            timeout: 4500
        });
        if (res1.data && Array.isArray(res1.data[0])) {
            const hi = res1.data[0].map(part => part[0]).join('').trim();
            if (hi && /[\u0900-\u097F]/.test(hi)) {
                return polishHindiBroadcast(prefixHi + hi);
            }
        }
    } catch (e) {}

    try {
        const url2 = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=hi&q=${encodeURIComponent(textToTranslate)}`;
        const res2 = await axios.get(url2, { timeout: 4500 });
        const hi2 = Array.isArray(res2.data) ? (Array.isArray(res2.data[0]) ? res2.data[0][0] : res2.data[0]) : '';
        if (hi2 && /[\u0900-\u097F]/.test(hi2)) {
            return polishHindiBroadcast(prefixHi + hi2);
        }
    } catch (e) {}

    try {
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(textToTranslate)}&langpair=en|hi`;
        const mmRes = await axios.get(mmUrl, { timeout: 4500 });
        const translated = mmRes.data?.responseData?.translatedText;
        if (translated && /[\u0900-\u097F]/.test(translated) && !/MYMEMORY WARNING/i.test(translated)) {
            return polishHindiBroadcast(prefixHi + translated);
        }
    } catch (e) {}

    return smartCricketHinglishBuilder(trimmed);
}

function extractJsonObject(rawHtml, keyName) {
    if (!rawHtml) return null;
    const unescaped = rawHtml.split('\\"').join('"');
    const searchKey = `"${keyName}":`;
    let searchPos = 0;

    while (true) {
        const idx = unescaped.indexOf(searchKey, searchPos);
        if (idx === -1) return null;
        const startBrace = unescaped.indexOf('{', idx + searchKey.length);
        if (startBrace === -1) return null;

        let depth = 0;
        for (let i = startBrace; i < unescaped.length; i++) {
            if (unescaped[i] === '{') depth++;
            else if (unescaped[i] === '}') depth--;
            if (depth === 0) {
                try {
                    const parsed = JSON.parse(unescaped.slice(startBrace, i + 1));
                    if (parsed && Object.keys(parsed).length > 0) return parsed;
                } catch (e) {}
                break;
            }
        }
        searchPos = idx + searchKey.length;
    }
}

function harvestPlayerPhotosFromPayload(apiJson, combinedHtml) {
    if (apiJson && apiJson.matchHeader) {
        const t1Players = apiJson.matchHeader.team1?.playerDetails || [];
        const t2Players = apiJson.matchHeader.team2?.playerDetails || [];
        [...t1Players, ...t2Players].forEach(p => {
            if (p && (p.fullName || p.name) && p.faceImageId) {
                registerPlayerPhoto(p.fullName || p.name, p.faceImageId);
            }
        });
    }

    if (combinedHtml) {
        const unescaped = combinedHtml.split('\\"').join('"');
        const pRegex = /"(?:fullName|name|batName|bowlName)"\s*:\s*"([^"]+)"[^}]{0,250}?"faceImageId"\s*:\s*(\d+)/g;
        let m;
        while ((m = pRegex.exec(unescaped)) !== null) {
            registerPlayerPhoto(m[1], m[2]);
        }
    }
}

function extractRealCricbuzzLines(apiJson, desktopHtml, mobileHtml) {
    const extracted = [];
    const seen = new Set();

    if (apiJson && Array.isArray(apiJson.commentaryList)) {
        for (const item of apiJson.commentaryList) {
            if (!item || !item.commText) continue;
            let text = cleanCommText(item.commText);
            if (item.commentaryFormats && item.commentaryFormats.bold) {
                const bIds = item.commentaryFormats.bold.formatId || [];
                const bVals = item.commentaryFormats.bold.formatValue || [];
                bIds.forEach((fid, idx) => {
                    if (bVals[idx]) text = text.replace(fid, bVals[idx]);
                });
            }
            if (text.length > 10 && !/has been suspended|live updates/i.test(text)) {
                const key = String(item.timestamp || item.ballNbr || text.slice(0, 60));
                if (!seen.has(key)) {
                    seen.add(key);
                    extracted.push({ key, en: text, event: (item.event || '').toUpperCase() });
                }
            }
        }
    }

    const combined = (desktopHtml || '') + '\n' + (mobileHtml || '');
    const unescaped = combined.split('\\"').join('"');
    const regex = /"commText"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let match;

    while ((match = regex.exec(unescaped)) !== null) {
        let rawText = match[1];
        const nearbyChunk = unescaped.slice(match.index, match.index + 900);
        const boldMatch = nearbyChunk.match(/"formatValue"\s*:\s*\[([^\]]+)\]/);
        if (boldMatch) {
            const vals = boldMatch[1].split(',').map(s => s.replace(/^"|"$/g, '').trim());
            vals.forEach((val, idx) => {
                rawText = rawText.replace(`B${idx}$`, val);
            });
        }

        const clean = cleanCommText(rawText);
        if (clean.length > 12 && !/has been suspended|commentary will begin/i.test(clean)) {
            const key = clean.slice(0, 60);
            if (!seen.has(key)) {
                seen.add(key);
                const evMatch = nearbyChunk.match(/"event"\s*:\s*"([^"]+)"/);
                extracted.push({ key, en: clean, event: evMatch ? evMatch[1].toUpperCase() : '' });
            }
        }
        if (extracted.length >= 8) break;
    }

    return extracted;
}

function parseOverByOver(recentRaw, currentOversStr) {
    if (!recentRaw) return [];
    const cleaned = recentRaw.replace(/\.\.\./g, '').trim();
    const parts = cleaned.split('|').map(s => s.trim()).filter(Boolean);
    const overNum = parseInt((currentOversStr || '0').replace(/[^\d.]/g, '').split('.')[0], 10) || 0;

    return parts.slice(-2).map((chunk, idx, arr) => {
        const balls = chunk.split(/\s+/).filter(Boolean);
        let total = 0;
        balls.forEach(b => {
            const u = b.toUpperCase();
            if (u === 'W') return;
            const num = parseInt(u.replace(/[^\d]/g, ''), 10);
            if (!isNaN(num)) total += num;
            if (u.includes('WD') || u.includes('NB')) total += 1;
        });
        const labelNum = Math.max(1, overNum - (arr.length - 1 - idx));
        return { overLabel: `OVER ${labelNum}`, balls, total };
    });
}

function oversToBalls(ovStr) {
    const parts = String(ovStr || '0').replace(/[^\d.]/g, '').split('.');
    const completedOvers = parseInt(parts[0], 10) || 0;
    const balls = parseInt(parts[1], 10) || 0;
    return completedOvers * 6 + balls;
}

function createDefaultMatchState(slotId, url) {
    return {
        slotId,
        url,
        title: 'Loading Match...',
        series: 'LIVE CRICKET BROADCAST',
        battingTeam: 'BATTING',
        battingFlag: '',
        score: '0-0',
        overs: '0.0',
        bowlingTeam: 'BOWLING',
        bowlingFlag: '',
        bowlingScore: 'BOWLING',
        bowlingSub: 'IN THE FIELD',
        crr: '0.00',
        rrr: '',
        oversRem: 'N/A',
        partnership: '0 (0)',
        partnershipRuns: 0,
        partnershipBalls: 0,
        targetRuns: 0,
        runsNeeded: 0,
        ballsRemaining: 0,
        targetText: 'LIVE MATCH IN PROGRESS',
        lastWicket: 'NONE YET',
        dismissedBatter: null,
        nextBatsman: 'TBA',
        winProb: { team1: 'BAT', p1: 50, draw: 0, team2: 'BWL', p2: 50 },
        status: 'LIVE',
        fullStatus: 'Connecting to live feed...',
        batters: [
            { name: 'Waiting...', photo: getLocalAvatarEndpoint('Batter', 0), runs: '0', balls: '0', fours: '0', sixes: '0', sr: '0.00', onStrike: true, isOut: false },
            { name: 'Waiting...', photo: getLocalAvatarEndpoint('Batter', 0), runs: '0', balls: '0', fours: '0', sixes: '0', sr: '0.00', onStrike: false, isOut: false }
        ],
        bowler: { name: 'Waiting...', photo: getLocalAvatarEndpoint('Bowler', 0), overs: '0.0', maidens: '0', runs: '0', wickets: '0', eco: '0.00' },
        recentBalls: [],
        overGroups: [],
        latestBallEvent: '',
        ballSequenceId: 0,
        commentaryListHi: ['Cricbuzz live commentary feed se connect ho rahe hain...'],
        commentaryListEn: ['Connecting to Cricbuzz live commentary feed...'],
        seenCommKeys: {},
        controls: {
            voiceOn: true,
            lang: 'HI',
            testAudioSeq: 0,
            testShotSeq: 0
        },
        lastUpdated: new Date().toLocaleTimeString()
    };
}

const matchesMap = {
    match1: createDefaultMatchState(
        'match1',
        'https://www.cricbuzz.com/live-cricket-scores/162961/mlsw-vs-mlrw-37th-match-womens-big-bash-league-2026'
    )
};

async function fetchMatchForSlot(slotId) {
    const state = matchesMap[slotId];
    if (!state || !state.url) return;
    const matchId = extractMatchId(state.url);

    try {
        const mobileUrl = state.url.replace('www.cricbuzz.com', 'm.cricbuzz.com');
        const requests = [
            axios.get(state.url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
                    'Accept-Language': 'en-US,en;q=0.9'
                },
                timeout: 6000
            }),
            axios.get(mobileUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36'
                },
                timeout: 6000
            })
        ];

        if (matchId) {
            requests.push(
                axios.get(`https://www.cricbuzz.com/api/cricket-match/commentary/${matchId}`, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
                        'Referer': state.url,
                        'Accept': 'application/json, text/plain, */*'
                    },
                    timeout: 5000
                })
            );
        }

        const results = await Promise.allSettled(requests);
        const desktopHtml = results[0].status === 'fulfilled' ? results[0].value.data : '';
        const mobileHtml = results[1].status === 'fulfilled' ? results[1].value.data : '';
        const apiJson = (results[2] && results[2].status === 'fulfilled' && typeof results[2].value.data === 'object')
            ? results[2].value.data
            : null;

        const combinedHtml = desktopHtml + '\n' + mobileHtml;
        if (!combinedHtml.trim() && !apiJson) return;

        harvestPlayerPhotosFromPayload(apiJson, combinedHtml);

        const $ = cheerio.load(desktopHtml || mobileHtml || '<html></html>');
        const bodyText = $('body').text();
        const pageTitle = $('title').text();

        const mh = apiJson && apiJson.matchHeader;
        let fullTitle = (mh && mh.team1 && mh.team2)
            ? `${mh.team1.name} vs ${mh.team2.name}`
            : $('h1').first().text().split('-')[0].trim();

        let series = (mh && mh.seriesName)
            || $('.cb-nav-subhdr a').first().text().trim()
            || 'LIVE CRICKET BROADCAST';

        const miniscore = (apiJson && apiJson.miniscore) || extractJsonObject(combinedHtml, 'miniscore');

        let battingTeam = '';
        let bowlingTeam = '';
        let score = state.score;
        let overs = state.overs;
        let bowlingScore = 'BOWLING';
        let bowlingSub = 'IN THE FIELD';

        if (miniscore && miniscore.batTeam && miniscore.batTeam.teamScore !== undefined) {
            battingTeam = (miniscore.batTeam.teamName || miniscore.batTeam.teamSName || '').trim().toUpperCase();
            score = `${miniscore.batTeam.teamScore}-${miniscore.batTeam.teamWkts ?? 0}`;
            overs = `${miniscore.overs ?? '0.0'}`;
        } else {
            const scoreMatch = pageTitle.match(/([A-Z0-9]{2,8})\s+(\d+[\/-]\d+)(?:\s*\((\d+(?:\.\d+)?)\))?/)
                            || bodyText.match(/([A-Z0-9]{2,8})\s+(\d+[\/-]\d+)(?:\s*\((\d+(?:\.\d+)?)\))?/);
            if (scoreMatch) {
                const candidate = scoreMatch[1].toUpperCase();
                if (candidate !== 'TEAM' && candidate !== 'LIVE') battingTeam = candidate;
                score = scoreMatch[2].replace('/', '-');
                overs = scoreMatch[3] || '0.0';
            }
        }

        let teamA = '', teamAShort = '', teamB = '', teamBShort = '';
        if (mh && mh.team1 && mh.team2) {
            teamA = (mh.team1.name || '').trim().toUpperCase();
            teamAShort = (mh.team1.shortName || '').trim().toUpperCase();
            teamB = (mh.team2.name || '').trim().toUpperCase();
            teamBShort = (mh.team2.shortName || '').trim().toUpperCase();
        } else if (fullTitle.toLowerCase().includes(' vs ')) {
            const parts = fullTitle.split(',')[0].split(/\s+vs\s+/i).map(t => t.trim().toUpperCase());
            if (parts.length >= 2) {
                teamA = parts[0];
                teamAShort = parts[0].slice(0, 3);
                teamB = parts[1];
                teamBShort = parts[1].slice(0, 3);
            }
        }

        const fullStatus = (miniscore && miniscore.status)
                        || (mh && mh.status)
                        || $('.cb-min-stts').text().trim()
                        || 'Live Match in Progress';

        const innList = (miniscore && miniscore.matchScoreDetails && Array.isArray(miniscore.matchScoreDetails.inningsScoreList))
            ? miniscore.matchScoreDetails.inningsScoreList
            : [];

        if (innList.length > 0) {
            const currInn = innList[innList.length - 1];
            if (!battingTeam && currInn) {
                battingTeam = (currInn.batTeamName || currInn.batTeamShortName || '').trim().toUpperCase();
            }
            const oppInn = innList.find(i => {
                const n = (i.batTeamName || '').trim().toUpperCase();
                const s = (i.batTeamShortName || '').trim().toUpperCase();
                return n && n !== battingTeam && s !== battingTeam;
            });
            if (oppInn) {
                bowlingTeam = (oppInn.batTeamName || oppInn.batTeamShortName || '').trim().toUpperCase();
                if (oppInn.score !== undefined) {
                    bowlingScore = `${oppInn.score}/${oppInn.wickets ?? 0}`;
                    bowlingSub = 'BOWLING';
                }
            }
        }

        if (!battingTeam && teamA && teamB) {
            const bowlOpt = fullStatus.match(/^([A-Za-z0-9\s]+?)\s+opt to bowl/i);
            const batOpt = fullStatus.match(/^([A-Za-z0-9\s]+?)\s+opt to bat/i);
            if (bowlOpt) {
                const bTeam = bowlOpt[1].trim().toUpperCase();
                if (teamA.includes(bTeam) || bTeam.includes(teamA)) {
                    bowlingTeam = teamA;
                    battingTeam = teamB;
                } else {
                    bowlingTeam = teamB;
                    battingTeam = teamA;
                }
            } else if (batOpt) {
                const bTeam = batOpt[1].trim().toUpperCase();
                if (teamA.includes(bTeam) || bTeam.includes(teamA)) {
                    battingTeam = teamA;
                    bowlingTeam = teamB;
                } else {
                    battingTeam = teamB;
                    bowlingTeam = teamA;
                }
            }
        }

        if (teamA && teamB) {
            if (battingTeam && (battingTeam === teamA || battingTeam === teamAShort || teamA.includes(battingTeam))) {
                battingTeam = teamA;
                bowlingTeam = teamB;
            } else if (battingTeam && (battingTeam === teamB || battingTeam === teamBShort || teamB.includes(battingTeam))) {
                battingTeam = teamB;
                bowlingTeam = teamA;
            } else if (bowlingTeam && (bowlingTeam === teamA || bowlingTeam === teamAShort || teamA.includes(bowlingTeam))) {
                bowlingTeam = teamA;
                battingTeam = teamB;
            } else if (bowlingTeam && (bowlingTeam === teamB || bowlingTeam === teamBShort || teamB.includes(bowlingTeam))) {
                bowlingTeam = teamB;
                battingTeam = teamA;
            } else {
                battingTeam = teamA;
                bowlingTeam = teamB;
            }
        }

        if (!battingTeam) battingTeam = state.battingTeam || 'BATTING';
        if (!bowlingTeam) bowlingTeam = state.bowlingTeam || 'BOWLING';

        if (miniscore && miniscore.bowlTeam && miniscore.bowlTeam.teamScore !== undefined) {
            bowlingScore = `${miniscore.bowlTeam.teamScore}/${miniscore.bowlTeam.teamWkts ?? 0}`;
            bowlingSub = 'BOWLING';
        }

        let centerBadge = 'LIVE';
        const upStatus = fullStatus.toUpperCase();
        if (upStatus.includes('STUMPS')) centerBadge = 'STUMPS';
        else if (upStatus.includes('LUNCH')) centerBadge = 'LUNCH';
        else if (upStatus.includes('TEA')) centerBadge = 'TEA BREAK';
        else if (upStatus.includes('INNINGS BREAK')) centerBadge = 'BREAK';
        else if (upStatus.includes('RAIN') || upStatus.includes('DELAY')) centerBadge = 'DELAYED';
        else if (upStatus.includes('WON')) centerBadge = 'RESULT';

        const striker = (miniscore && miniscore.batsmanStriker) || extractJsonObject(combinedHtml, 'batsmanStriker');
        const nonStriker = (miniscore && miniscore.batsmanNonStriker) || extractJsonObject(combinedHtml, 'batsmanNonStriker');
        const bowlerObj = (miniscore && miniscore.bowlerStriker) || extractJsonObject(combinedHtml, 'bowlerStriker');

        let rawBatters = [];
        if (striker && (striker.batName || striker.name)) {
            const sName = (striker.batName || striker.name).replace('*', '').trim();
            const sRuns = Number(striker.batRuns ?? striker.runs ?? 0);
            const sBalls = Number(striker.batBalls ?? striker.balls ?? 0);
            const sSr = Number(striker.batStrikeRate ?? striker.sr ?? 0) || (sBalls > 0 ? (sRuns / sBalls) * 100 : 0);
            rawBatters.push({
                name: sName,
                photo: getLocalAvatarEndpoint(sName, striker.faceImageId || striker.imgId),
                runs: sRuns,
                balls: sBalls,
                fours: striker.batFours ?? striker.fours ?? 0,
                sixes: striker.batSixes ?? striker.sixes ?? 0,
                sr: sSr.toFixed(2),
                onStrike: true,
                isOut: false
            });
        }
        if (nonStriker && (nonStriker.batName || nonStriker.name)) {
            const nsName = (nonStriker.batName || nonStriker.name).replace('*', '').trim();
            const nsRuns = Number(nonStriker.batRuns ?? nonStriker.runs ?? 0);
            const nsBalls = Number(nonStriker.batBalls ?? nonStriker.balls ?? 0);
            const nsSr = Number(nonStriker.batStrikeRate ?? nonStriker.sr ?? 0) || (nsBalls > 0 ? (nsRuns / nsBalls) * 100 : 0);
            rawBatters.push({
                name: nsName,
                photo: getLocalAvatarEndpoint(nsName, nonStriker.faceImageId || nonStriker.imgId),
                runs: nsRuns,
                balls: nsBalls,
                fours: nonStriker.batFours ?? nonStriker.fours ?? 0,
                sixes: nonStriker.batSixes ?? nonStriker.sixes ?? 0,
                sr: nsSr.toFixed(2),
                onStrike: false,
                isOut: false
            });
        }

        let lastWicket = (miniscore && miniscore.lastWicket) ? miniscore.lastWicket.toUpperCase() : 'NONE YET';
        let dismissedBatter = state.dismissedBatter;

        if (rawBatters.length > 0) {
            const isDuplicate = rawBatters.length === 2 && rawBatters[0].name.toLowerCase() === rawBatters[1].name.toLowerCase();
            if (isDuplicate || rawBatters.length === 1) {
                const surviving = rawBatters[0];
                const prevOther = (state.batters || []).find(
                    pb => pb.name && pb.name !== 'Waiting...' && pb.name.toLowerCase() !== surviving.name.toLowerCase()
                );
                const lwNameMatch = lastWicket !== 'NONE YET' ? lastWicket.match(/^([A-Z\s'.-]+?)\s+\d+/i) : null;
                const outName = prevOther ? prevOther.name : (lwNameMatch ? lwNameMatch[1].trim() : 'OUT BATTER');

                const outCard = prevOther
                    ? { ...prevOther, onStrike: false, isOut: true }
                    : { name: outName, photo: getLocalAvatarEndpoint(outName, 0), runs: '-', balls: '-', fours: '-', sixes: '-', sr: 'OUT', onStrike: false, isOut: true };

                dismissedBatter = outCard;
                rawBatters = [
                    { ...surviving, onStrike: true, isOut: false },
                    outCard
                ];
            } else if (rawBatters.length === 2) {
                dismissedBatter = null;
            }
        }

        let bowler = state.bowler;
        if (bowlerObj && (bowlerObj.bowlName || bowlerObj.name)) {
            const bwName = (bowlerObj.bowlName || bowlerObj.name).trim();
            const bwRuns = Number(bowlerObj.bowlRuns ?? bowlerObj.runs ?? 0);
            const bwOvsStr = String(bowlerObj.bowlOvs ?? bowlerObj.overs ?? '0.0');
            const ovParts = bwOvsStr.split('.');
            const legalBalls = (parseInt(ovParts[0], 10) || 0) * 6 + (parseInt(ovParts[1], 10) || 0);
            const bwEco = Number(bowlerObj.bowlEcon ?? bowlerObj.eco ?? 0) || (legalBalls > 0 ? (bwRuns / (legalBalls / 6)) : 0);
            bowler = {
                name: bwName,
                photo: getLocalAvatarEndpoint(bwName, bowlerObj.faceImageId || bowlerObj.imgId),
                overs: bwOvsStr,
                maidens: bowlerObj.bowlMaidens ?? bowlerObj.maidens ?? 0,
                runs: bwRuns,
                wickets: bowlerObj.bowlWkts ?? bowlerObj.wickets ?? 0,
                eco: bwEco.toFixed(2)
            };
        }

        const crr = Number((miniscore && miniscore.currentRunRate) || 0).toFixed(2);
        const rrr = (miniscore && miniscore.requiredRunRate > 0) ? Number(miniscore.requiredRunRate).toFixed(2) : '';

        let partnership = state.partnership;
        let partnershipRuns = state.partnershipRuns;
        let partnershipBalls = state.partnershipBalls;
        if (miniscore && miniscore.partnerShip) {
            partnershipRuns = miniscore.partnerShip.runs ?? 0;
            partnershipBalls = miniscore.partnerShip.balls ?? 0;
            partnership = `${partnershipRuns} (${partnershipBalls})`;
        }

        let oversRem = (miniscore && miniscore.remOvers) ? String(miniscore.remOvers) : 'N/A';
        let targetRuns = Number((miniscore && miniscore.target) || 0);
        if (!targetRuns && bowlingScore.includes('/')) {
            const oppRuns = parseInt(bowlingScore.split('/')[0], 10);
            if (!isNaN(oppRuns) && oppRuns > 0 && innList.length >= 2) {
                targetRuns = oppRuns + 1;
            }
        }

        let runsNeeded = 0;
        let ballsRemaining = oversRem !== 'N/A' ? oversToBalls(oversRem) : 0;

        const needStatusMatch = fullStatus.match(/need\s+(\d+)\s+runs?\s+(?:in|from)\s+(\d+)\s+balls?/i);
        if (needStatusMatch) {
            runsNeeded = parseInt(needStatusMatch[1], 10) || 0;
            ballsRemaining = parseInt(needStatusMatch[2], 10) || ballsRemaining;
        } else if (targetRuns > 0) {
            const currRunsNum = parseInt(score.split('-')[0], 10) || 0;
            runsNeeded = Math.max(0, targetRuns - currRunsNum);
            if (!ballsRemaining) {
                const matchFormat = (mh && mh.matchFormat) || '';
                const maxOvers = matchFormat === 'T20' ? 20 : (matchFormat === 'ODI' ? 50 : 0);
                if (maxOvers > 0) {
                    ballsRemaining = Math.max(0, maxOvers * 6 - oversToBalls(overs));
                }
            }
        }

        let targetText = fullStatus.toUpperCase();
        if (runsNeeded > 0 && ballsRemaining > 0) {
            targetText = `TARGET: ${targetRuns || ''} • ${battingTeam.slice(0, 3)} NEED ${runsNeeded} RUNS IN ${ballsRemaining} BALLS`;
        } else if (targetRuns > 0) {
            targetText = `TARGET: ${targetRuns} • ${battingTeam.slice(0, 3)} NEED ${runsNeeded} RUNS`;
        }

        let nextBatsman = 'TBA';
        const nextMatch = bodyText.match(/Next Batter:\s*([^\n|]+)/i);
        if (nextMatch) nextBatsman = nextMatch[1].trim().toUpperCase();

        let winProb = {
            team1: bowlingTeam.slice(0, 3) || 'BWL',
            p1: 50,
            draw: 0,
            team2: battingTeam.slice(0, 3) || 'BAT',
            p2: 50
        };
        if (apiJson && apiJson.winProbability) {
            const wp = apiJson.winProbability;
            winProb = {
                team1: (wp.team1ShortName || bowlingTeam.slice(0, 3)).toUpperCase(),
                p1: Math.round(wp.team1WinProb || 50),
                draw: Math.round(wp.drawProb || 0),
                team2: (wp.team2ShortName || battingTeam.slice(0, 3)).toUpperCase(),
                p2: Math.round(wp.team2WinProb || 50)
            };
        }

        let recentBalls = state.recentBalls;
        const recentRaw = (miniscore && miniscore.recentOvsStats) || $('.cb-min-rcnt').text().replace('Recent:', '');
        let overGroups = state.overGroups;

        if (recentRaw) {
            const parsed = recentRaw.replace(/\.\.\./g, '').trim().split(/\s+/).filter(b => b && b !== '|').slice(-12);
            if (parsed.length > 0) recentBalls = parsed;
            const groups = parseOverByOver(recentRaw, overs);
            if (groups.length > 0) overGroups = groups;
        }

        const realLines = extractRealCricbuzzLines(apiJson, desktopHtml, mobileHtml);
        if (realLines.length > 0) {
            const latestNew = realLines.slice(0, 2).reverse();
            for (const item of latestNew) {
                if (!state.seenCommKeys[item.key]) {
                    state.seenCommKeys[item.key] = true;
                    const hiTranslated = await translateToBroadcastHindi(item.en);

                    state.commentaryListHi = [
                        hiTranslated,
                        ...state.commentaryListHi.filter(x => !x.includes('connect ho rahe'))
                    ].slice(0, 4);

                    state.commentaryListEn = [
                        item.en,
                        ...state.commentaryListEn.filter(x => !x.includes('Connecting to Cricbuzz'))
                    ].slice(0, 4);

                    state.latestBallEvent = item.event || (recentBalls[recentBalls.length - 1] || '');
                    state.ballSequenceId += 1;
                }
            }
        }

        matchesMap[slotId] = {
            ...state,
            title: fullTitle || state.title,
            series,
            battingTeam,
            battingFlag: getTeamFlagUrl(battingTeam),
            score,
            overs,
            bowlingTeam,
            bowlingFlag: getTeamFlagUrl(bowlingTeam),
            bowlingScore,
            bowlingSub,
            crr,
            rrr,
            oversRem,
            partnership,
            partnershipRuns,
            partnershipBalls,
            targetRuns,
            runsNeeded,
            ballsRemaining,
            targetText,
            lastWicket,
            dismissedBatter,
            nextBatsman,
            winProb,
            status: centerBadge,
            fullStatus,
            batters: rawBatters.length > 0 ? rawBatters : state.batters,
            bowler,
            recentBalls,
            overGroups,
            lastUpdated: new Date().toLocaleTimeString()
        };

        console.log(`⚡ [${slotId.toUpperCase()}] ${battingTeam} ${score} (${overs})`);
    } catch (err) {
        console.log(`❌ [${slotId}] Fetch Error:`, err.message);
    }
}

async function startPollingLoop() {
    const slotIds = Object.keys(matchesMap);
    await Promise.allSettled(slotIds.map(id => fetchMatchForSlot(id)));
    setTimeout(startPollingLoop, 2500);
}

// =========================================================================
// 30% REAL + 70% CARTOON AVATAR PROXY & GENERATOR (/api/avatar)
// =========================================================================
app.get('/api/avatar', async (req, res) => {
    const playerName = (req.query.name || 'Player').trim();
    const imgId = lookupPlayerFaceId(playerName, req.query.imgId);
    const safeSlug = normalizePlayerKey(playerName).replace(/\s+/g, '_') || 'default';

    const customFile = path.join(AVATAR_DIR, `${safeSlug}.png`);
    if (fs.existsSync(customFile)) {
        return res.sendFile(customFile);
    }

    if (imgId && imgId !== 174146) {
        const cachedToon = path.join(AVATAR_DIR, `toon_${imgId}.png`);
        if (fs.existsSync(cachedToon)) {
            return res.sendFile(cachedToon);
        }

        try {
            const cbUrl = `https://static.cricbuzz.com/a/img/v1/152x152/i1/c${imgId}/player.jpg`;
            const imgRes = await axios.get(cbUrl, {
                responseType: 'arraybuffer',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                    'Referer': 'https://www.cricbuzz.com/'
                },
                timeout: 4500
            });
            const realBuf = Buffer.from(imgRes.data);

            if (sharp) {
                const base = sharp(realBuf).resize(240, 240, { fit: 'cover' });

                const toonLayer = await base
                    .clone()
                    .median(5)
                    .modulate({ saturation: 1.55, brightness: 1.06 })
                    .linear(1.25, -18)
                    .png()
                    .toBuffer();

                const realSoft = await base
                    .clone()
                    .ensureAlpha(0.32)
                    .png()
                    .toBuffer();

                const blended = await sharp(toonLayer)
                    .composite([{ input: realSoft, blend: 'over' }])
                    .png()
                    .toBuffer();

                fs.writeFileSync(cachedToon, blended);
                res.setHeader('Content-Type', 'image/png');
                return res.send(blended);
            }

            fs.writeFileSync(cachedToon, realBuf);
            res.setHeader('Content-Type', 'image/jpeg');
            return res.send(realBuf);
        } catch (e) {}
    }

    const initials = playerName
        .split(' ')
        .filter(Boolean)
        .slice(0, 2)
        .map(w => w[0].toUpperCase())
        .join('') || 'CR';

    const svgAvatar = `
      <svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200">
        <defs>
          <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#1e3a8a"/>
            <stop offset="100%" stop-color="#0f172a"/>
          </linearGradient>
        </defs>
        <rect width="200" height="200" fill="url(#bg)"/>
        <circle cx="100" cy="74" r="34" fill="#facc15" opacity="0.9"/>
        <path d="M40 190 C40 135, 160 135, 160 190" fill="#38bdf8" opacity="0.85"/>
        <text x="100" y="86" text-anchor="middle" font-family="Arial, sans-serif" font-size="30" font-weight="900" fill="#0f172a">${initials}</text>
      </svg>
    `.trim();
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(svgAvatar);
});

// =========================================================================
// FAST & ERROR-FREE HUMAN NEURAL TTS ENDPOINT (Optimized Hindi Pronunciation)
// =========================================================================
let edgeTtsBlocked = false;
let lastEdgeCheckTime = 0;

async function isBingSpeechReachable() {
    const now = Date.now();
    if (edgeTtsBlocked && (now - lastEdgeCheckTime) < 60000) return false;
    try {
        await dns.lookup('speech.platform.bing.com');
        edgeTtsBlocked = false;
        return true;
    } catch (e) {
        edgeTtsBlocked = true;
        lastEdgeCheckTime = now;
        return false;
    }
}

function normalizeHindiSpeech(text) {
    return text
        .replace(/\bboundary\b/gi, 'बाउंड्री')
        .replace(/\bsix\b/gi, 'सिक्स')
        .replace(/\bfour\b/gi, 'फोर')
        .replace(/\bwicket\b/gi, 'विकेट')
        .replace(/\bout\b/gi, 'आउट')
        .replace(/\bover\b/gi, 'ओवर')
        .replace(/\bballs\b/gi, 'गेंदों')
        .replace(/\bball\b/gi, 'गेंद')
        .replace(/\bruns\b/gi, 'रन')
        .replace(/\brun\b/gi, 'रन')
        .replace(/\bstrike rate\b/gi, 'स्ट्राइक रेट')
        .replace(/\bcurrent run rate\b/gi, 'करंट रन रेट')
        .replace(/\brequired run rate\b/gi, 'रिक्वायर्ड रन रेट')
        .replace(/\bpartnership\b/gi, 'पार्टनरशिप')
        .replace(/\btarget\b/gi, 'टारगेट')
        .replace(/\beconomy\b/gi, 'इकोनॉमी')
        .replace(/\bwide ball\b/gi, 'वाइड बॉल')
        .replace(/\bno ball\b/gi, 'नो बॉल')
        .replace(/\bdot ball\b/gi, 'डॉट बॉल')
        .replace(/\bcrease\b/gi, 'क्रीज़')
        .replace(/\bkeeper\b/gi, 'कीपर')
        .replace(/\bbowler\b/gi, 'गेंदबाज़')
        .replace(/\bbatter\b/gi, 'बल्लेबाज़')
        .replace(/\bscore\b/gi, 'स्कोर')
        .replace(/\bpasand aa rahi hai\b/gi, 'पसंद आ रही है')
        .replace(/\bzaroor kar lein\b/gi, 'ज़रूर कर लें')
        .replace(/\s+/g, ' ')
        .trim();
}

app.get('/api/tts', async (req, res) => {
    const rawText = (req.query.text || '').trim();
    const lang = (req.query.lang || 'HI').toUpperCase();
    if (!rawText) return res.status(400).send('No text');

    let cleanSpeechText = rawText
        .replace(/\.{2,}/g, ',')
        .replace(/([।!?])\s*/g, '$1 ')
        .replace(/\s+/g, ' ')
        .trim();

    if (lang === 'HI') {
        cleanSpeechText = normalizeHindiSpeech(cleanSpeechText);
    }

    if (MsEdgeTTS && await isBingSpeechReachable()) {
        try {
            const tts = new MsEdgeTTS();
            const voiceName = lang === 'HI' ? 'hi-IN-MadhurNeural' : 'en-IN-PrabhatNeural';
            await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

            const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cric_tts_'));
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error('EdgeTTS timeout')), 4500)
            );

            const { audioFilePath } = await Promise.race([
                tts.toFile(tempDir, cleanSpeechText),
                timeoutPromise
            ]);

            res.setHeader('Content-Type', 'audio/mpeg');
            return res.sendFile(audioFilePath, () => {
                fs.rm(tempDir, { recursive: true, force: true }, () => {});
            });
        } catch (e) {
            edgeTtsBlocked = true;
            lastEdgeCheckTime = Date.now();
        }
    }

    try {
        const tl = lang === 'HI' ? 'hi' : 'en';
        const chunks = cleanSpeechText.match(/.{1,180}(?:\s|$)/g) || [cleanSpeechText.slice(0, 180)];
        const audioBuffers = [];

        for (const chunk of chunks.slice(0, 2)) {
            const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${tl}&q=${encodeURIComponent(chunk.trim())}`;
            const response = await axios.get(ttsUrl, {
                responseType: 'arraybuffer',
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
                timeout: 4500
            });
            audioBuffers.push(Buffer.from(response.data));
        }

        res.setHeader('Content-Type', 'audio/mpeg');
        res.send(Buffer.concat(audioBuffers));
    } catch (err) {
        res.status(500).send('TTS failed');
    }
});

// Get Single Match Score (?id=match1)
app.get('/api/score', (req, res) => {
    const slotId = (req.query.id || 'match1').trim();
    const state = matchesMap[slotId] || matchesMap.match1;
    res.json(state);
});

// Get All Active Matches for Admin Panel
app.get('/api/matches', (req, res) => {
    res.json({ matches: Object.values(matchesMap) });
});

// Add or Update a Match Slot
app.post('/api/set-url', async (req, res) => {
    const { slotId, newUrl } = req.body;
    if (!newUrl || !newUrl.includes('cricbuzz.com')) {
        return res.status(400).json({ success: false, message: 'Valid Cricbuzz URL paste karein!' });
    }

    const targetSlot = (slotId || `match${Object.keys(matchesMap).length + 1}`).trim();
    const prevControls = matchesMap[targetSlot]?.controls || { voiceOn: true, lang: 'HI', testAudioSeq: 0, testShotSeq: 0 };

    matchesMap[targetSlot] = createDefaultMatchState(targetSlot, newUrl.trim());
    matchesMap[targetSlot].controls = prevControls;

    await fetchMatchForSlot(targetSlot);
    res.json({ success: true, message: `Match loaded on ${targetSlot}!`, data: matchesMap[targetSlot] });
});

// Remove a Match Slot
app.delete('/api/match/:slotId', (req, res) => {
    const slotId = req.params.slotId;
    if (slotId === 'match1') {
        return res.status(400).json({ success: false, message: 'Primary Match 1 delete nahi kar sakte, iska link update karein.' });
    }
    delete matchesMap[slotId];
    res.json({ success: true });
});

// Remote Controls from Admin Panel -> Overlay
app.post('/api/control', (req, res) => {
    const { slotId, action, value } = req.body;
    const targetSlot = (slotId || 'match1').trim();
    const state = matchesMap[targetSlot];
    if (!state) return res.status(404).json({ success: false, message: 'Match slot not found' });

    if (action === 'TOGGLE_VOICE') {
        state.controls.voiceOn = typeof value === 'boolean' ? value : !state.controls.voiceOn;
    } else if (action === 'SET_LANG') {
        state.controls.lang = value === 'EN' ? 'EN' : 'HI';
    } else if (action === 'TEST_AUDIO') {
        state.controls.testAudioSeq += 1;
    } else if (action === 'TEST_SHOT') {
        state.controls.testShotSeq += 1;
    }

    res.json({ success: true, controls: state.controls });
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'overlay.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`📺 OBS Overlay (Match 1): http://localhost:${PORT}/?id=match1`);
    console.log(`🎛️  Admin Control Panel:   http://localhost:${PORT}/admin`);
    startPollingLoop();
});
