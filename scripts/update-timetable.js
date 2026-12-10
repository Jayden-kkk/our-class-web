/**
 * 양영중학교 1학년 6반 주간 시간표 자동 추출 스크립트 (Zero-Dependency)
 * - 컴시간알리미(comci.net:4082/st)의 인라인 스크립트를 격리된 Node VM에서 직접 실행하여
 *   난독화, 동적 함수명/변수명, POST 요청, 세션 토큰(X-Hour-Token), AES-256-CBC/XOR 암호화 변경에
 *   자동 대응하고 루트 경로의 timetable-data.json 파일로 저장합니다.
 */

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const vm = require("vm");
const fs = require("fs");
const path = require("path");

const eucKrDecoder = new TextDecoder("euc-kr");

function formatDate(date) {
    const yy = String(date.getFullYear()).slice(-2);
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${yy}-${mm}-${dd}`;
}

function getKSTDate() {
    const now = new Date();
    const utc = now.getTime() + now.getTimezoneOffset() * 60000;
    return new Date(utc + 9 * 60 * 60000);
}

function getCurrentWeekRange() {
    const kstNow = getKSTDate();
    const dayOfWeek = kstNow.getDay();
    let distanceToMonday = 1 - dayOfWeek;
    if (dayOfWeek === 0) distanceToMonday = 1;
    else if (dayOfWeek === 6) distanceToMonday = 2;

    const monday = new Date(kstNow);
    monday.setDate(kstNow.getDate() + distanceToMonday);

    const friday = new Date(monday);
    friday.setDate(monday.getDate() + 4);

    return `${formatDate(monday)} ~ ${formatDate(friday)}`;
}

function httpRequest(url, options = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const mod = parsed.protocol === "https:" ? https : http;
        const method = (options.method || "GET").toUpperCase();
        const bodyBuf = options.body != null ? Buffer.from(String(options.body), "utf8") : null;

        const headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept": "*/*",
            "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
            ...(options.headers || {})
        };
        if (bodyBuf && method !== "GET" && method !== "HEAD") {
            headers["Content-Length"] = bodyBuf.length;
        }

        const req = mod.request(
            parsed,
            { method, headers, timeout: options.timeoutMs || 8000 },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks)
                    })
                );
            }
        );
        req.on("timeout", () => {
            req.destroy();
            reject(new Error(`Timeout (${options.timeoutMs || 8000}ms) fetching ${url}`));
        });
        req.on("error", reject);
        if (bodyBuf && method !== "GET" && method !== "HEAD") {
            req.write(bodyBuf);
        }
        req.end();
    });
}

function createCryptoJSShim() {
    function makeWordArray(buf) {
        return {
            buf,
            sigBytes: buf.length,
            toString(enc) {
                return (enc || CryptoJS.enc.Hex).stringify(this);
            }
        };
    }
    function toBuf(val) {
        if (val && Buffer.isBuffer(val.buf)) return val.buf;
        if (Buffer.isBuffer(val)) return val;
        return Buffer.from(String(val), "utf8");
    }
    const CryptoJS = {
        enc: {
            Base64: {
                parse: (str) => makeWordArray(Buffer.from(String(str), "base64")),
                stringify: (wa) => toBuf(wa).toString("base64")
            },
            Hex: {
                parse: (str) => makeWordArray(Buffer.from(String(str), "hex")),
                stringify: (wa) => toBuf(wa).toString("hex")
            },
            Utf8: {
                parse: (str) => makeWordArray(Buffer.from(String(str), "utf8")),
                stringify: (wa) => toBuf(wa).toString("utf8")
            },
            Latin1: {
                parse: (str) => makeWordArray(Buffer.from(String(str), "latin1")),
                stringify: (wa) => toBuf(wa).toString("latin1")
            }
        },
        mode: { CBC: "CBC" },
        pad: { Pkcs7: "Pkcs7" },
        SHA256: (msg) => makeWordArray(crypto.createHash("sha256").update(toBuf(msg)).digest()),
        HmacSHA256: (msg, key) => makeWordArray(crypto.createHmac("sha256", toBuf(key)).update(toBuf(msg)).digest()),
        AES: {
            decrypt: (cipherParams, key, cfg = {}) => {
                const keyBuf = toBuf(key);
                const ivBuf = toBuf(cfg.iv);
                const ctBuf = toBuf(cipherParams.ciphertext || cipherParams);
                const algo = keyBuf.length === 16 ? "aes-128-cbc" : keyBuf.length === 24 ? "aes-192-cbc" : "aes-256-cbc";
                const decipher = crypto.createDecipheriv(algo, keyBuf, ivBuf);
                const out = Buffer.concat([decipher.update(ctBuf), decipher.final()]);
                return makeWordArray(out);
            }
        }
    };
    return CryptoJS;
}

function decodeHtmlEntities(str) {
    return str
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .trim();
}

function parseTableHtml(tableHtml, grade, classNum) {
    const weekdayString = ["일", "월", "화", "수", "목", "금", "토"];
    const schedule = [];
    const trMatches = [...tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];

    trMatches.forEach((trMatch, timeIdx) => {
        const currentTime = timeIdx - 2;
        if (timeIdx <= 1) return;

        const tdMatches = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)];
        tdMatches.forEach((tdMatch, weekDayIdx) => {
            const currentWeekDay = weekDayIdx - 1;
            if (weekDayIdx === 0 || weekDayIdx === 6) return;

            if (!schedule[currentWeekDay]) {
                schedule[currentWeekDay] = [];
            }

            const inner = tdMatch[1].trim();
            const parts = inner
                .split(/<br\s*\/?>/i)
                .map((p) => decodeHtmlEntities(p.replace(/<[^>]+>/g, "")));
            const subject = parts[0] || "";
            const teacher = parts[1] || "";

            schedule[currentWeekDay][currentTime] = {
                grade,
                class: classNum,
                weekday: currentWeekDay,
                weekdayString: weekdayString[weekDayIdx],
                classTime: currentTime + 1,
                teacher,
                subject
            };
        });
    });

    return schedule;
}

function parseNalOptions(nalHtml) {
    const opts = [];
    const regex = /<option\s+value=['"]?(\d+)['"]?([^>]*)>([^<]+)<\/option>/gi;
    let m;
    while ((m = regex.exec(nalHtml || ""))) {
        opts.push({
            value: m[1],
            selected: /\bselected\b/i.test(m[2]),
            label: m[3].trim()
        });
    }
    return opts;
}

function toMonFriRange(label) {
    const m = String(label || "").match(/(\d{2})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const monday = new Date(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (isNaN(monday.getTime())) return null;
    const friday = new Date(monday);
    friday.setDate(monday.getDate() + 4);
    return `${formatDate(monday)} ~ ${formatDate(friday)}`;
}

async function fetchYangYoungTimetable(grade = 1, classNum = 6) {
    const schoolKeyword = "양영중";
    const fallbackSchoolCode = 10589;
    const fallbackSchoolName = "양영중학교";

    let stUrl = "http://comci.net:4082/st";
    try {
        const hostRes = await httpRequest("http://xn--s39aj90b0nb2xw6xh.kr", { timeoutMs: 4000 });
        const hostBody = hostRes.body.toString("utf8");
        const frameMatch = hostBody.replace(/'/g, "\"").match(/<frame [^>]*src="([^"]+)"/i);
        if (frameMatch && frameMatch[1]) {
            stUrl = frameMatch[1];
        }
    } catch (_) {}

    const parsedStUrl = new URL(stUrl);
    const baseUrl = parsedStUrl.origin;

    const stRes = await httpRequest(stUrl, { timeoutMs: 8000 });
    if (stRes.status !== 200) {
        throw new Error(`컴시간 메인 페이지 응답 오류 (HTTP ${stRes.status})`);
    }
    const setCookies = stRes.headers["set-cookie"] || [];
    const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
    const rawHtml = eucKrDecoder.decode(stRes.body);

    const inlineScripts = [...rawHtml.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)]
        .filter((m) => !/\bsrc\s*=/i.test(m[1]))
        .map((m) => m[2].trim())
        .filter(Boolean);

    if (inlineScripts.length === 0) {
        throw new Error("컴시간 인라인 스크립트를 찾을 수 없습니다.");
    }

    const domHtml = {};
    const domText = {};
    const domValues = {
        sc: schoolKeyword,
        ba: `${grade}-${classNum}`,
        nal: "1",
        yo: "1"
    };
    const pendingAjax = [];
    const alerts = [];

    const $ = function (selector) {
        const key = typeof selector === "string" ? selector.replace(/^#/, "") : "";
        return {
            ajaxError: () => {},
            hide: () => {},
            show: () => {},
            empty: () => ({
                append: (html) => {
                    domHtml[key] = String(html || "");
                }
            }),
            text: (txt) => {
                domText[key] = String(txt || "");
            }
        };
    };

    $.ajax = function (opts) {
        const p = (async () => {
            const targetUrlObj = new URL(opts.url, stUrl);
            if (targetUrlObj.origin !== baseUrl) {
                throw new Error("허용되지 않은 외부 오리진 요청 차단");
            }
            const method = (opts.method || opts.type || "GET").toUpperCase();
            const reqHeaders = {
                "Referer": stUrl,
                "Origin": baseUrl,
                ...(cookieHeader ? { "Cookie": cookieHeader } : {}),
                ...(opts.contentType ? { "Content-Type": opts.contentType } : {}),
                ...(opts.headers || {})
            };

            let finalUrl = targetUrlObj.toString();
            let body = undefined;
            if (method === "GET" && opts.data) {
                finalUrl += (finalUrl.includes("?") ? "&" : "?") + opts.data;
            } else if (opts.data != null) {
                body = opts.data;
            }

            const res = await httpRequest(finalUrl, { method, headers: reqHeaders, body, timeoutMs: 8000 });
            const text = res.body.toString("utf8");
            if (res.status >= 200 && res.status < 300) {
                if (typeof opts.success === "function") {
                    opts.success(text);
                }
            } else {
                throw new Error(`컴시간 API 응답 오류 (HTTP ${res.status})`);
            }
        })();
        pendingAjax.push(p);
        return p;
    };

    const storage = {
        sc: String(fallbackSchoolCode),
        scnm: fallbackSchoolName,
        ba: `${grade}-${classNum}`,
        hour: "{}",
        r: "1",
        r2: "0"
    };

    const sandbox = {
        CryptoJS: createCryptoJSShim(),
        $: $,
        jQuery: $,
        localStorage: storage,
        document: {
            getElementById: (id) => ({
                get value() { return domValues[id] || ""; },
                set value(v) { domValues[id] = String(v); }
            })
        },
        alert: (msg) => alerts.push(String(msg)),
        confirm: () => false,
        setTimeout: () => 0,
        clearTimeout: () => {},
        atob: (b64) => Buffer.from(String(b64), "base64").toString("binary"),
        btoa: (bin) => Buffer.from(String(bin), "binary").toString("base64"),
        TextDecoder,
        Uint8Array,
        URL,
        encodeURIComponent,
        decodeURIComponent,
        isNaN,
        parseInt,
        parseFloat
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;

    const ctx = vm.createContext(sandbox);

    async function drainAjax() {
        while (pendingAjax.length > 0) {
            const batch = pendingAjax.splice(0, pendingAjax.length);
            await Promise.all(batch);
        }
    }

    for (const code of inlineScripts) {
        vm.runInContext(code, ctx, { timeout: 5000 });
    }
    await drainAjax();

    if (!domHtml["hour"] || !/<table/i.test(domHtml["hour"])) {
        if (typeof ctx.sc2_search === "function") {
            domValues["sc"] = schoolKeyword;
            vm.runInContext("sc2_search();", ctx, { timeout: 3000 });
            await drainAjax();
            const searchHtml = domHtml["학교명단검색"] || "";
            const matchSchool = searchHtml.match(/sc_disp\((\d+)\)[^>]*>([^<]*양영중[^<]*)</i);
            if (matchSchool && typeof ctx.sc_disp === "function") {
                storage.ba = `${grade}-${classNum}`;
                vm.runInContext(`sc_disp(${Number(matchSchool[1])});`, ctx, { timeout: 3000 });
                await drainAjax();
            }
        }
    }

    const targetWeekRange = getCurrentWeekRange();
    const targetMonday = targetWeekRange.split(" ~ ")[0];
    let nalOpts = parseNalOptions(domHtml["nal"]);
    const matchingOpt = nalOpts.find((o) => o.label.startsWith(targetMonday));
    if (matchingOpt && !matchingOpt.selected && typeof ctx.nal_change === "function") {
        domValues["nal"] = matchingOpt.value;
        vm.runInContext("nal_change();", ctx, { timeout: 3000 });
        await drainAjax();
        nalOpts = parseNalOptions(domHtml["nal"]);
    }

    const tableHtml = domHtml["hour"] || "";
    if (!/<table/i.test(tableHtml)) {
        throw new Error(`시간표 테이블 렌더링 실패${alerts.length ? ` (${alerts.join(", ")})` : ""}`);
    }

    const selectedOpt = nalOpts.find((o) => o.selected) || nalOpts[0];
    const resolvedWeekRange = (selectedOpt && toMonFriRange(selectedOpt.label)) || targetWeekRange;
    const schedule = parseTableHtml(tableHtml, grade, classNum);

    return {
        success: true,
        schoolName: storage.scnm || fallbackSchoolName,
        grade,
        classNum,
        currentWeekRange: resolvedWeekRange,
        updatedAt: new Date().toISOString(),
        schedule
    };
}

if (require.main === module) {
    fetchYangYoungTimetable(1, 6)
        .then((payload) => {
            const outPath = path.resolve(__dirname, "..", "timetable-data.json");
            fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
            console.log(`✅ timetable-data.json 업데이트 완료 (${payload.currentWeekRange})`);
        })
        .catch((err) => {
            console.error("❌ 시간표 업데이트 실패:", err);
            process.exit(1);
        });
}

module.exports = { fetchYangYoungTimetable };
